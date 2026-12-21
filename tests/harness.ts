/**
 * Shared test harness: real Cordis Context, real Session/ToolRuntime/
 * CommandRuntime services, a fake Loader face, and a minimal fake Agent.
 * The `/mcp` command is exercised through the REAL commands service, so the
 * command/run + command/done lifecycle events land in a real session log.
 *
 * @module dsh-mcp-workbench/test/harness
 */

import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore, { SessionId, type Session } from '@deepseek-ai/dsh-session'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, executeToolBatch } from '@deepseek-ai/dsh-tools/pipeline'
import type { McpLoaderRow } from '../src/aggregate.ts'
import type { McpPanelService } from '../src/service.ts'

// Never let plugin lifecycle tests read or mutate the user's real DSH_HOME.
const testDshHome = mkdtempSync(join(tmpdir(), 'dsh-mcp-workbench-tests-'))
process.env.DSH_HOME = testDshHome
afterAll(async () => {
  // Activation-time writes are lazy; on Windows an in-flight rename can keep
  // the temp directory busy briefly, so give it a moment and retry.
  await new Promise(resolve => setTimeout(resolve, 25))
  await rm(testDshHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})

/** Fake loader entry: the stable Entry face the service reads. */
export interface FakeEntry {
  /** Loader-composed id (may carry an enclosing group prefix such as `include:`). */
  readonly id: string
  disabled: boolean
  readonly fiber: { readonly state: number; dispose: () => void } | undefined
  /** Restart hook the console's reconnect calls after disposing the fiber. */
  init: () => Promise<void>
  readonly options: {
    readonly id: string
    readonly name: string
    config?: unknown
  }
}

/** Build one fake mcp-client loader row. */
export function mcpRow(entryId: string, config: unknown, state = 2, disabled = false): FakeEntry {
  return {
    id: entryId,
    disabled,
    fiber: state === -1 ? undefined : { state, dispose: () => undefined },
    init: async () => undefined,
    options: { id: entryId, name: '@deepseek-ai/dsh-mcp-client', config },
  }
}

/** Build one fake row nested under an enclosing group (group-prefixed `id`). */
export function nestedMcpRow(groupId: string, entryId: string, config: unknown, state = 2, disabled = false): FakeEntry {
  return {
    id: `${groupId}:${entryId}`,
    disabled,
    fiber: state === -1 ? undefined : { state, dispose: () => undefined },
    init: async () => undefined,
    options: { id: entryId, name: '@deepseek-ai/dsh-mcp-client', config },
  }
}

/**
 * A structurally complete fake agent: real session, real context; every
 * driver-shaped member is a no-op (the commands service only reads
 * `agent.session` and uses the agent as a scope key).
 *
 * @param session - the agent's session.
 * @returns the fake agent.
 */
export function makeAgent(session: Session): Agent {
  const fake = {
    id: session.id,
    options: {},
    session,
    inbox: {},
    status: 'idle',
    ctx: new Context(),
    cancel: () => undefined,
    whenIdle: async () => undefined,
    runMaintenance: async (task: (signal: AbortSignal) => Promise<unknown>) => task(new AbortController().signal),
    send: () => undefined,
    followup: () => undefined,
    steer: () => undefined,
    inject: () => undefined,
  }
  return fake as unknown as Agent
}

/** Everything a mounted harness hands back to a test. */
export interface Harness {
  readonly ctx: Context
  readonly session: Session
  readonly agent: Agent
  readonly service: McpPanelService
  /**
   * The LIVE fake-loader row array: the loader face iterates it on every
   * read, so a test can mutate it to simulate the web profile's live patch
   * reload (e.g. the loader re-applying a written override).
   */
  readonly loaderEntries: FakeEntry[]
}

/**
 * Minimal tool executor backed by the REAL shared pipeline.
 *
 * Since the 0.2.2 line `tools.execute()` delegates to a registered executor
 * instead of running tools inline; without one it throws
 * `ToolExecutorUnavailableError`. Production gets its executor from the bundle
 * (`dsh-tool-*`); the harness supplies one that reuses the shipped pipeline, so
 * a trial call still runs the tool body, its policy, and its post-execute hook
 * exactly as it does in a real composition.
 *
 * @param ctx - the context the pipeline runs in (reads tools, approvals, ...).
 * @returns the executor face.
 */
function pipelineExecutor(ctx: Context): import('@deepseek-ai/dsh-tools').ToolExecutor {
  const pipeline = new ToolExecutionPipeline(ctx)
  return {
    describe: (tools: readonly unknown[]) => ({ schemas: tools, knownNames: [] }) as never,
    execute: (input: import('@deepseek-ai/dsh-tools').ToolBatchInput) =>
      executeToolBatch(input, pipeline, () => 1),
  } as never
}

/**
 * Mount real session/tools/commands services, a fake loader, and this plugin.
 *
 * @param entries - fake loader entries (mcp-client rows and others).
 * @param config - raw plugin config.
 * @returns the mounted harness.
 */
export async function mountHarness(
  entries: FakeEntry[] = [],
  config: Record<string, unknown> = {},
  jobs?: unknown,
  setup?: (ctx: Context) => void,
): Promise<Harness> {
  const ctx = new Context()
  ctx.provide('mcpClientHost', {
    validate: (config: Record<string, unknown>) => config,
    mount: () => ({
      ready: Promise.resolve({ current: () => ({ state: 'connected', toolCount: 0 }), onChange: () => () => undefined }),
      dispose: async () => undefined,
    }),
    probe: async () => ({ ok: true, toolNames: [], durationMs: 1 }),
  } as never)
  await ctx.plugin(SessionStore)
  const session = ctx.sessions.create(SessionId('harness-session'))
  ctx.provide('systemPrompt', { tools: () => () => undefined, section: () => () => undefined } as never)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandRuntime)
  ctx.tools.setExecutor(pipelineExecutor(ctx))
  if (jobs !== undefined) ctx.provide('jobs', jobs as never)
  ctx.provide('loader', {
    entries: function* (): IterableIterator<FakeEntry> {
      for (const entry of entries) yield entry
    },
  } as never)
  setup?.(ctx)
  const plugin = await import('../src/index.ts')
  await ctx.plugin(plugin as unknown as import('@deepseek-ai/cordis').Plugin, config)
  const service = ctx.get('mcpWorkbench') as McpPanelService
  return { ctx, session, agent: makeAgent(session), service, loaderEntries: entries }
}

/** Run one slash command through the real commands service. */
export function runCommand(harness: Harness, line: string) {
  // rc8 execute(agent, line, images, signal): plain invocations carry no images.
  return harness.ctx.commands.execute(harness.agent, line, [], new AbortController().signal)
}

/** Re-exported for specs that assemble loader rows directly. */
export type { McpLoaderRow }

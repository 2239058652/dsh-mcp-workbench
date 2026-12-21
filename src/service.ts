/**
 * The console's host service: assembles the MCP snapshot and serves it under
 * the `mcpWorkbench` Typert Remote namespace (`mcpWorkbench/status`), plus the three
 * console actions — `previewPatch` (render a CRUD operation),
 * `writePatch` (approval-gated append to the profile patch layer, with
 * automatic backup), and `callTool` (a tool trial through the OFFICIAL
 * `ctx.tools.execute` pipeline) — and the panel probe action.
 *
 * Data sources:
 * - `ctx.loader` — mcp-client rows (raw config, effective disabled, fiber phase).
 * - the tool registry snapshot (via DSH 0.2.x `schemas()` or newer `getAll()`) / `ctx.tools.execute()` — registered `mcp__*` tools
 *   and the official execution pipeline (permission + approval + guards).
 * - the shipped upstream `mcp/status` seam — observed via {@link observe}.
 * - `ctx.jobs` — unowned `mcp-probe` background jobs (panel-only results),
 *   retired from the registry the moment they settle: an unowned job is
 *   visible to EVERY session's job list, so settled probes would accumulate
 *   in a process-lifetime list the panel's own cap cannot bound.
 * - `ctx.approval` / `ctx.agents` — feature-detected approval routing.
 * - the plugin-owned activation-time store — first active timestamps, recorded
 *   lazily when a live, model-visible tool is first observed (the only write
 *   `status()` can trigger; configuration and the registry stay untouched).
 *
 * Connection status is reported honestly: without upstream observations the
 * view reads `unknown` with `statusSource: 'derived'`; the panel never infers
 * a connection state from tool-registry presence.
 *
 * Writes are APPEND-ONLY and never touch any file before the approval gate
 * passes; every write first copies the current patch layer to a timestamped
 * backup (see `src/write.ts`).
 *
 * @module dsh-mcp-workbench/service
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/cordis-plugin-loader'
// Type-only: activates the `ctx.jobs` Context merge.
import type {} from '@deepseek-ai/dsh-jobs'
// Type-only: activates the `ctx.agents` Context merge (feature-detected at runtime).
import type {} from '@deepseek-ai/dsh-agent'
// Type-only: activates the `mcp-probe` JobKindMap extension.
import type {} from './probe.ts'
import {
  aggregateSnapshot,
  configViewOf,
  MCP_CLIENT_MODULE,
  serverNameOf,
  type McpLoaderRow,
} from './aggregate.ts'
import { groupMcpTools, toolSchemasOf } from './grouping.ts'
import { hiddenToolNames, toggleHidden } from './disable.ts'
import { NAME_PATTERN } from './config.ts'
import type { ToolVisibilityResult } from './wire.ts'
import {
  patchMarker,
  renderPatchFragment,
  renderConfigOverride,
  TOOL_FILTER_MARKER,
  resolvePatchOp,
  validateServerConfig,
  mergeServerConfig,
  type McpPatchResolution,
  type ResolvedPatchOp,} from './patch.ts'
import { appendPatchFragment, replaceOwnedBlock } from './write.ts'
import { createTrialCaller, validateTrialRequest, RESOURCE_TOOL_NAMES, RESOURCE_TOOL_SET, type McpAgentRegistryFace, type McpTrialRequest } from './trial.ts'
import { probeJob, probeJobLabel, PROBE_KIND, PROBE_LABEL_PREFIX, startProbeJob, type ProbeTarget } from './probe.ts'
import { redactLiteralValues, sanitizeError, sanitizeText } from './sanitize.ts'
import { exportMcpConfigs, parseMcpConfigsImport } from './config-io.ts'
import type { ManagedMcpRuntime } from './managed-runtime.ts'
import { assertNoUrlCredentials, cleanupManagedSecrets, protectManagedSecrets } from './managed-secrets.ts'
import { managedServersPath } from './managed-store.ts'
import {
  buildToolBaseline,
  countBaselineTools,
  diffToolChanges,
  saveToolBaseline,
  toolBaselinePath,
  type ToolBaseline,
} from './tool-baseline.ts'
import {
  emptyToolActivations,
  recordActiveTools,
  saveToolActivations,
  toolActivationsPath,
  type ToolActivations,
} from './tool-activations.ts'
import { isToolListCurrent } from './tool-authority.ts'
import type { McpServerStatus, McpStatusPhase } from './upstream.ts'
import type {
  McpCatalogEntryView,
  McpConnectionTestResult,
  McpFiberPhase,
  McpPanelSnapshot,
  McpProbeView,
  McpTrialResultWire,
  PatchPreview,
  PatchWriteResult,
  ProbeStarted,
  ReloadResult,
  ToolBaselineAck,
} from './wire.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** MCP management console snapshot + actions service (this package). */
    mcpWorkbench: McpPanelService
  }
}

/**
 * Runtime mirror of the Cordis `FiberState` const enum (numeric cross-package
 * const enums have no runtime import), projected to the wire phases.
 */
const FIBER_PHASE: Record<number, McpFiberPhase> = {
  0: 'pending',
  1: 'loading',
  2: 'active',
  3: 'failed',
  4: null,
  5: 'unloading',
}

/** The profile patch-layer filename the console writes (append-only). */
const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/**
 * Supervisor phases this panel understands. Upstream payloads are
 * unvalidated runtime data (any plugin can emit `mcp/status`): a payload
 * whose required fields do not match the wire codec would otherwise be
 * stored verbatim and later REJECT the whole `mcpWorkbench/status` snapshot on
 * the strict Typert codec, taking down the panel over one bad event.
 */
const KNOWN_PHASES: ReadonlySet<string> = new Set(['connecting', 'connected', 'waiting', 'exhausted', 'disposed'])

/** Background-job statuses the panel displays; anything else reads `unknown`. */
const KNOWN_JOB_STATUSES: ReadonlySet<string> = new Set(['running', 'stopping', 'completed', 'killed', 'failed'])

/**
 * Structural face of the approval seam (`@deepseek-ai/dsh-user-approval`),
 * feature-detected so the panel never hard-depends on the approval package.
 * The real service's `request` throws when no turn is open; the panel checks
 * turn state before asking and never lets an approval failure fall through
 * to an ungated write.
 */
interface ApprovalSeamFace {
  request(req: {
    agent: unknown
    toolName: string
    reason?: string
    signal?: AbortSignal
  }): Promise<unknown>
}

/** The one approval outcome that authorizes a write. */
const ALLOWED_ONCE = 'allowed-once'

/** Service-level runtime settings; the plugin passes its resolved config in. */
export interface McpPanelServiceConfig {
  /** Per-probe timeout in milliseconds. */
  probeTimeoutMs: number
  /** Cap on probe records shown in the panel. */
  maxProbes: number
  /** Suggested panel refresh interval in ms (0 = on demand). */
  refreshIntervalMs: number
  /** Whether the passive probe loop runs. */
  passiveProbeEnabled: boolean
  /** Passive probe interval in milliseconds. */
  passiveProbeIntervalMs: number
  /** Whether the tool trial console is enabled. */
  trialEnabled: boolean
  /** Panel-side deadline for one trial tool call. */
  trialTimeoutMs: number
  /** Cap on the trial result payload in chars. */
  trialMaxResultChars: number
  /** Whether profile-patch writes are allowed at all. */
  writeEnabled: boolean
  /** Whether each write is verified against the loader's re-applied state before success. */
  writeVerifyEnabled: boolean
  /** Polling budget for write verification in ms. */
  writeVerifyTimeoutMs: number
  /** Number of patch backups retained per write. */
  backupCount: number
  /** Merged recommended MCP server directory (built-in + user overlay). */
  catalog: readonly McpCatalogEntryView[]
  /** Tools hidden from the model, keyed by server name. */
  disabledTools: Readonly<Record<string, readonly string[]>>
  /** Reconcile the model-visible tool mask on existing agent scopes. */
  updateToolMask?: (hidden: readonly string[]) => void
  /** MCP instances owned by this plugin (optional in unit-level construction). */
  managedRuntime?: ManagedMcpRuntime
  /** Absolute path to the plugin-owned server file. */
  managedFile?: string
  /** Absolute path to the plugin-owned tool baseline file. */
  toolBaselineFile?: string
  /** Tool baseline loaded by the plugin entry at mount. */
  toolBaseline?: ToolBaseline | null
  /** Absolute path to the plugin-owned activation-time file. */
  toolActivationsFile?: string
  /** Activation times loaded by the plugin entry at mount. */
  toolActivations?: ToolActivations
}

/** Defaults for direct (non-Loader) service construction. */
const DEFAULT_SERVICE_CONFIG: McpPanelServiceConfig = {
  probeTimeoutMs: 10_000,
  maxProbes: 10,
  refreshIntervalMs: 0,
  passiveProbeEnabled: false,
  passiveProbeIntervalMs: 60_000,
  trialEnabled: true,
  trialTimeoutMs: 120_000,
  trialMaxResultChars: 60_000,
  writeEnabled: true,
  writeVerifyEnabled: true,
  writeVerifyTimeoutMs: 3_000,
  backupCount: 5,
  catalog: [],
  disabledTools: {},
  managedFile: managedServersPath(),
  toolBaselineFile: toolBaselinePath(),
  toolBaseline: null,
  toolActivationsFile: toolActivationsPath(),
  toolActivations: emptyToolActivations(),
}

/**
 * Whether the agent is running a turn right now (approval precondition).
 *
 * The previous implementation scanned the session event log for
 * `turn/start`/`turn/end` through the deprecated synchronous event-snapshot
 * read, which the 0.1.6 line prohibits for new calls; `agent.status` publishes
 * the same fact without touching the log API. The condition stays
 * conservative: the caller additionally requires the approval seam to be
 * present, so a host without that seam never silently becomes "no approval
 * needed" — it falls back to the explicit UI confirmation path instead.
 */
function isAgentRunning(agent: unknown): boolean {
  try {
    return (agent as { status?: unknown } | null)?.status === 'running'
  } catch {
    // A hostile agent shape must never crash the gate — treat as not running.
    return false
  }
}

/** Map the official client status face into the console's existing vocabulary. */
function projectManagedStatus(serverName: string, value: unknown): McpServerStatus | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const status = value as Record<string, unknown>
  const state = status['state']
  const attempt = typeof status['attempt'] === 'number' ? status['attempt'] : 0
  const error = typeof status['lastError'] === 'string' ? status['lastError']
    : typeof status['error'] === 'string' ? status['error'] : undefined
  const connectedAt = typeof status['connectedAt'] === 'number' ? status['connectedAt'] : undefined
  let phase: McpStatusPhase
  if (state === 'connected') phase = 'connected'
  else if (state === 'connecting') phase = 'connecting'
  else if (state === 'reconnecting' || state === 'waiting-credentials' || state === 'waiting-authorization') phase = 'waiting'
  else if (state === 'failed' || status['phase'] === 'failed') phase = 'exhausted'
  else if (state === 'closed') phase = 'disposed'
  else return undefined
  return {
    serverName,
    phase,
    attempt,
    maxAttempts: typeof status['maxAttempts'] === 'number' ? status['maxAttempts'] : 0,
    ...(typeof status['nextRetryAtMs'] === 'number' ? { delayMs: Math.max(0, status['nextRetryAtMs'] - Date.now()) } : {}),
    ...(error === undefined ? {} : { error }),
    toolCount: typeof status['toolCount'] === 'number' ? status['toolCount'] : 0,
    ...(connectedAt === undefined ? {} : { connectedAt }),
  }
}

/** Find credential refs in persisted metadata and MCP config templates. */
function credentialRefsInValue(value: unknown, output: Set<string>): void {
  if (typeof value === 'string') {
    for (const match of value.matchAll(/\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/gu)) output.add(match[1]!)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) credentialRefsInValue(item, output)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const nested of Object.values(value)) credentialRefsInValue(nested, output)
  }
}

/** Literal env/header values from an editor draft, for diagnostic redaction. */
function draftSecretValues(draft: Record<string, unknown>): string[] {
  const values: string[] = []
  for (const field of ['env', 'headers'] as const) {
    const map = draft[field]
    if (typeof map !== 'object' || map === null || Array.isArray(map)) continue
    for (const value of Object.values(map as Record<string, unknown>)) {
      if (typeof value === 'string' && value !== '') values.push(value)
    }
  }
  return values
}

/** Credential refs still referenced by another managed or profile MCP row. */
function credentialRefsStillUsed(
  ctx: Context,
  runtime: ManagedMcpRuntime,
  skipManagedId?: string,
): Set<string> {
  const refs = new Set<string>()
  for (const record of runtime.list()) {
    if (record.id === skipManagedId) continue
    for (const value of Object.values(record.credentials)) {
      for (const ref of value.split(',')) if (ref !== '') refs.add(ref)
    }
    credentialRefsInValue(record.config, refs)
  }
  for (const entry of ctx.loader.entries()) {
    if (entry.options.name !== MCP_CLIENT_MODULE) continue
    credentialRefsInValue(entry.options.config, refs)
  }
  return refs
}

/** MCP management console service, exported over the `mcpWorkbench` Remote namespace. */
export class McpPanelService extends TypertRemoteService {
  static inject = ['loader', 'tools']

  /**
   * Tools hidden from the model. Seeded from config at mount and kept current
   * by {@link setToolHidden}: the loader hot-reloads the patch layer, but this
   * instance keeps serving requests in the meantime, so a write that only
   * touched the file would leave the panel (and the next click's baseline)
   * reading the pre-write value.
   */
  private hiddenTools: Readonly<Record<string, readonly string[]>>
  private readonly updateToolMask: ((hidden: readonly string[]) => void) | undefined
  private readonly statuses = new Map<string, McpServerStatus>()
  /** Cumulative reconnect attempts observed per server namespace. */
  private readonly reconnects = new Map<string, number>()
  /**
   * Highest `attempt` already counted per server, so re-observing the same
   * payload (HMR remount, event + query seed of one transition) never double
   * counts a reconnect.
   */
  private readonly countedAttempts = new Map<string, number>()
  /** Epoch ms of the latest upstream event receipt per server namespace. */
  private readonly observedAt = new Map<string, number>()
  /**
   * This process's latest probe verdict per server namespace, written by EVERY
   * probe (panel action, `/mcp … probe`, tool, and the passive loop) and
   * cleared for a row that gets restarted. Process memory only — which is what
   * the panel's open-once probe keys on.
   */
  private readonly probeStates = new Map<string, { state: 'reachable' | 'unreachable'; checkedAt: number }>()
  /**
   * Last observed managed-connection liveness per server, used to retire a
   * probe verdict when the row recovers from a non-connected phase.
   */
  private readonly managedConnected = new Map<string, boolean>()
  /**
   * The panel's own probe log, newest last.
   *
   * Probe jobs are UNOWNED, so the registry lists them for every session; they
   * are retired from it the moment they settle (see `startProbe`). The log is
   * what the panel reads instead, which is also the only place a settled
   * probe's outcome survives: it is capped at `maxProbes` and lives in memory
   * for this process, exactly like the job registry itself.
   */
  private readonly probeLog: McpProbeView[] = []
  /** Last confirmed tool list; null until a baseline is recorded. */
  private toolBaseline: ToolBaseline | null
  /** First activation time per active tool; loaded at mount and persisted lazily. */
  private toolActivations: ToolActivations
  /** Serialize baseline writes so two confirmations cannot race. */
  private baselineQueue: Promise<void> = Promise.resolve()
  /** Serialize activation-time writes so an older snapshot cannot overwrite a newer map. */
  private activationsQueue: Promise<void> = Promise.resolve()
  /** True while the in-memory activation map has not been persisted yet. */
  private activationsDirty = false
  /** One activation writer at a time; it rewrites the latest map on new entries. */
  private activationWriteInFlight = false
  /** Coalesce tool-registry change notifications into one activation sweep. */
  private activationSweepQueued = false
  /** Serialize managed configuration and lifecycle changes so namespace preflight cannot race. */
  private managedMutationQueue: Promise<void> = Promise.resolve()

/** The trial caller with this instance's own callId sequence. */
private readonly trialCaller = createTrialCaller()
  /** Passive-probe loop guard: one sweep at a time. */
  private passiveRunning = false

  /**
   * @param ctx - context carrying the loader and tool registry.
   * @param config - resolved runtime settings; defaults apply for direct construction.
   */
  constructor(ctx: Context, private readonly config: McpPanelServiceConfig = DEFAULT_SERVICE_CONFIG) {
    super(ctx, 'mcpWorkbench')
    this.hiddenTools = config.disabledTools
    this.updateToolMask = config.updateToolMask
    this.toolBaseline = config.toolBaseline ?? null
    this.toolActivations = config.toolActivations ?? emptyToolActivations()
    // Tools arrive asynchronously after the bridge connects. Recording on
    // registry changes captures the real first-active moment even while the
    // panel is closed; `status()` remains the fallback for already-registered
    // tools (e.g. after a hot reload).
    ctx.on('tools/change', () => { this.scheduleActivationSweep() })
    if (config.passiveProbeEnabled) {
      const timer = setInterval(() => { void this.runPassiveProbes() }, config.passiveProbeIntervalMs)
      // An armed probe timer must never hold the process open on its own.
      timer.unref?.()
      ctx.effect(() => () => { clearInterval(timer) }, 'dsh-mcp-workbench: passive probe loop')
    }
  }

  /**
   * Record one upstream `mcp/status` payload (event or query-seed). Payloads
   * are validated before storage — they are unvalidated runtime data and a
   * malformed one must never poison the strict wire codec downstream. A
   * `connecting` payload with a strictly increasing attempt counts one
   * reconnect; re-observing the same payload never double counts.
   *
   * @param payload - post-transition status facts.
   */
  observe(payload: McpServerStatus): void {
    if (typeof payload !== 'object' || payload === null) return
    const { serverName, phase, attempt, maxAttempts, toolCount } = payload
    if (typeof serverName !== 'string' || serverName === '') return
    if (typeof phase !== 'string' || !KNOWN_PHASES.has(phase)) return
    if (!Number.isFinite(attempt) || !Number.isFinite(maxAttempts) || !Number.isFinite(toolCount)) return
    // Normalize into the exact shape the wire codec accepts; optional fields
    // drop when they are not codec-shaped instead of rejecting the snapshot.
    const clean: McpServerStatus = {
      serverName,
      phase: phase as McpStatusPhase,
      attempt: Math.floor(attempt),
      maxAttempts: Math.floor(maxAttempts),
      toolCount: Math.floor(toolCount),
      ...(Number.isFinite(payload.delayMs) ? { delayMs: Math.floor(payload.delayMs as number) } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
      ...(Number.isFinite(payload.connectedAt) ? { connectedAt: Math.floor(payload.connectedAt as number) } : {}),
      // Proposed upstream diagnostics extension: kept only when shaped.
      ...(Number.isFinite(payload.exitCode) ? { exitCode: Math.floor(payload.exitCode as number) } : {}),
      ...(typeof payload.stderrTail === 'string' ? { stderrTail: payload.stderrTail } : {}),
    }
    this.statuses.set(serverName, clean)
    this.observedAt.set(serverName, Date.now())
    // A fresh upstream `connected` is newer evidence than any failed probe
    // from the previous outage: retire that verdict so the row can compare
    // tools again and the panel stops showing a stale red dot.
    if (clean.phase === 'connected') {
      this.clearProbeVerdict(serverName)
      this.scheduleActivationSweep()
    }
    if (clean.phase === 'connecting' && clean.attempt > 0) {
      const counted = this.countedAttempts.get(serverName) ?? 0
      if (clean.attempt > counted) {
        this.countedAttempts.set(serverName, clean.attempt)
        this.reconnects.set(serverName, (this.reconnects.get(serverName) ?? 0) + 1)
      }
    } else if (clean.phase === 'connected' || clean.phase === 'disposed') {
      // A recovery or teardown resets the counter so the next outage counts
      // from attempt 1 again. `waiting`/`exhausted` keep it: those phases
      // carry the ongoing outage's attempt and must not re-arm counting.
      this.countedAttempts.set(serverName, 0)
    }
  }

  /**
   * Assemble the current snapshot. Never touches configuration or mutates the
   * tool registry; it may append first activation times to the plugin-owned
   * activation store and retire stale probe verdicts when a managed row
   * transitions to connected. Exported on the wire by the `mcpWorkbench/status`
   * invocation descriptor in `./wire.ts` (registered through the package's
   * `./typert` manifest) — no method decorator, so the built bundle stays
   * plain ESM.
   *
   * @returns the wire snapshot (validated by the strict Typert codec on both faces).
   */
  status(): McpPanelSnapshot {
    const rows: McpLoaderRow[] = []
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== MCP_CLIENT_MODULE) continue
      rows.push({
        // options.id is the user-written patch id (entry.id prefixes enclosing
        // group ids such as `include:`), so patch suggestions match on reload.
        entryId: entry.options.id,
        disabled: entry.disabled,
        fiberPhase: entry.fiber === undefined ? null : FIBER_PHASE[entry.fiber.state] ?? null,
        config: entry.options.config,
      })
    }
    const managedStatuses = new Map(this.statuses)
    const managedReconnects = new Map(this.reconnects)
    const managedObservedAt = new Map(this.observedAt)
    for (const record of this.config.managedRuntime?.list() ?? []) {
      const serverName = serverNameOf(record.config, record.id)
      const current = this.config.managedRuntime?.status(record.id)
      const projected = projectManagedStatus(serverName, current)
      const mountFailed = typeof current === 'object' && current !== null
        && (current as Record<string, unknown>)['phase'] === 'failed'
      const connected = projected?.phase === 'connected'
      if (connected && this.managedConnected.get(serverName) !== true) this.clearProbeVerdict(serverName)
      this.managedConnected.set(serverName, connected)
      if (projected !== undefined) {
        managedStatuses.set(serverName, projected)
        managedObservedAt.set(serverName, Date.now())
        managedReconnects.set(serverName, projected.phase === 'connecting' || projected.phase === 'waiting'
          ? Math.max(0, projected.attempt)
          : 0)
      }
      rows.push({
        entryId: `managed:${record.id}`,
        disabled: record.enabled === false,
        fiberPhase: mountFailed ? 'failed'
          : projected?.phase === 'connected' ? 'active' : projected?.phase === 'connecting' ? 'loading' : 'active',
        config: record.config,
      })
    }
    const schemas = toolSchemasOf(this.ctx.tools)
    const configuredNames = rows.map(row => serverNameOf(row.config, `entry:${row.entryId}`))
    const groups = groupMcpTools(schemas, configuredNames)
    // Mark the tools this plugin hides from the model. The mask itself is
    // applied per agent scope (see ./disable.ts); the flag is purely display,
    // so the panel can still list and trial a hidden tool.
    const hiddenNames = new Set(hiddenToolNames(this.hiddenTools))
    const markedGroups = groups.map(group => ({
      ...group,
      tools: group.tools.map(tool => ({ ...tool, hidden: hiddenNames.has(tool.name) })),
    }))
    // Resources are bridged by the SHIPPED `@deepseek-ai/dsh-mcp-resources`
    // service (mounted by the base bundle): the official client registers each
    // connection's provider, and the package owns the three shared tools. The
    // console feature-detects the service AND the registered tools; Prompts
    // remain deferred upstream, so their capability stays false.
    const schemaList = Array.from(schemas)
    const registeredResourceTools = schemaList
      .filter(schema => RESOURCE_TOOL_SET.has(schema.name))
      .map(schema => schema.name)
    const resourcesAvailable = this.ctx.get('mcpResources') !== undefined
      && RESOURCE_TOOL_NAMES.every(name => registeredResourceTools.includes(name))
    const snapshot = aggregateSnapshot({
      rows,
      groups: markedGroups,
      facts: {
        statuses: managedStatuses,
        reconnects: managedReconnects,
        observedAt: managedObservedAt,
        probeStates: this.probeStates,
      },
      probes: this.probeViews(),
      patchFile: this.config.managedFile ?? this.patchFile(),
      refreshIntervalMs: this.config.refreshIntervalMs,
      capabilities: {
        resources: { available: resourcesAvailable },
        prompts: { available: false },
      },
      trial: {
        enabled: this.config.trialEnabled,
        timeoutMs: this.config.trialTimeoutMs,
        maxResultChars: this.config.trialMaxResultChars,
      },
      // The editor writes only the plugin-owned managed store; the legacy
      // profile-patch kill switch must not disable managed CRUD.
      writeEnabled: this.config.managedRuntime !== undefined,
      catalog: this.config.catalog,
    })
    const recorded = recordActiveTools(
      this.toolActivations,
      snapshot.servers
        .filter(server => isToolListCurrent(server))
        .flatMap(server => server.tools
          .filter(tool => !tool.hidden)
          .map(tool => ({ serverName: server.serverName, name: tool.name }))),
      Date.now(),
    )
    if (recorded.changed) {
      this.toolActivations = recorded.activations
      this.persistToolActivations()
    } else if (this.activationsDirty) {
      // A previous write failed or was cut short; retry with the current map.
      this.persistToolActivations()
    }
    return {
      ...snapshot,
      toolChanges: diffToolChanges(snapshot.servers, this.toolBaseline),
      toolActivations: this.toolActivations.activations,
    }
  }

  /** Persist activation times best-effort; a failed write keeps the in-memory map. */
  private persistToolActivations(): void {
    this.activationsDirty = true
    if (this.activationWriteInFlight) return
    this.activationWriteInFlight = true
    const path = this.config.toolActivationsFile ?? toolActivationsPath()
    const run = this.activationsQueue.then(async () => {
      for (;;) {
        const snapshot = this.toolActivations
        await saveToolActivations(path, snapshot)
        if (this.toolActivations === snapshot) {
          this.activationsDirty = false
          this.activationWriteInFlight = false
          return
        }
      }
    })
    this.activationsQueue = run.then(() => undefined, () => undefined)
    void run.catch(error => {
      this.ctx.logger.warn('dsh-mcp-workbench: tool activation times could not be saved; will retry on the next snapshot: %s', error instanceof Error ? error.message : String(error))
    }).finally(() => { this.activationWriteInFlight = false })
  }

  /** Wait for queued activation-time writes to settle (tests and teardown). */
  async flushToolActivations(): Promise<void> {
    await this.activationsQueue
    // The writer's catch/finally chain clears the in-flight flag a microtask
    // after the queue promise settles; let it finish before returning.
    while (this.activationWriteInFlight) {
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  }

  /** Queue one coalesced activation sweep; a tool batch emits many changes. */
  private scheduleActivationSweep(): void {
    if (this.activationSweepQueued) return
    this.activationSweepQueued = true
    queueMicrotask(() => {
      this.activationSweepQueued = false
      try {
        this.status()
      } catch {
        // The registry or context can be torn down between the event and the
        // microtask; there is nothing left to record then.
      }
    })
  }

  /**
   * Capture tools that were already registered before this service mounted,
   * called by the plugin entry AFTER the upstream `mcp/status` seed has been
   * applied so stale tools on a down row are not recorded as active.
   */
  primeActivations(): void {
    this.scheduleActivationSweep()
  }

  /**
   * Confirm the current tool list as the new change-detection baseline.
   * Writes are serialized; authoritative rows replace their saved list while
   * disabled or unreachable rows keep their last-known tools.
   */
  async markToolsRead(): Promise<ToolBaselineAck> {
    const run = this.baselineQueue.then(async () => {
      const snapshot = this.status()
      const next = buildToolBaseline(snapshot.servers, this.toolBaseline, Date.now())
      await saveToolBaseline(this.config.toolBaselineFile ?? toolBaselinePath(), next)
      this.toolBaseline = next
      return { confirmedAt: next.confirmedAt, toolCount: countBaselineTools(next) }
    })
    this.baselineQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Probe the editor's current draft through the official MCP host without
   * saving or mounting it. Edit mode merges kept env/headers (including
   * stored credential references) exactly like {@link saveManaged}; add mode
   * uses the form values directly. Invalid input throws; probe/network
   * failures return `{ ok: false, error }` so the editor can show them inline.
   */
  async testConnection(serverJson: string, existingId?: string): Promise<McpConnectionTestResult> {
    const runtime = this.config.managedRuntime
    if (runtime === undefined) throw new Error('Managed MCP runtime is unavailable')
    let input: unknown
    try { input = JSON.parse(serverJson) } catch { throw new Error('Server config must be valid JSON') }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Server config must be an object')
    const validated = validateServerConfig(input)
    if (!validated.ok) throw new Error(validated.issues.map(issue => issue.text).join('; '))
    const managed = existingId === undefined ? undefined : runtime.list().find(record => record.id === existingId)
    if (existingId !== undefined && managed === undefined) throw new Error(`Managed server not found: ${existingId}`)
    if (managed?.credentialCleanupPending === true) {
      throw new Error('This MCP server has credential cleanup pending; retry deleting it before editing')
    }
    let draft: Record<string, unknown>
    if (managed !== undefined) {
      draft = mergeServerConfig(managed.config, validated.config, configViewOf(managed.config, existingId ?? 'server'))
    } else {
      const candidate = { ...validated.config } as Record<string, unknown>
      delete candidate['keepEnv']
      delete candidate['keepHeaders']
      const reconnect = {
        ...(candidate['reconnectEnabled'] === false ? { enabled: false } : {}),
        ...(typeof candidate['reconnectMaxAttempts'] === 'number' ? { maxAttempts: candidate['reconnectMaxAttempts'] } : {}),
      }
      delete candidate['reconnectEnabled']
      delete candidate['reconnectMaxAttempts']
      if (Object.keys(reconnect).length > 0) candidate['reconnect'] = reconnect
      draft = candidate
    }
    // The save path rejects URL credentials; testing must not bypass that
    // policy (and must not echo a password from a failed fetch).
    if (typeof draft['url'] === 'string') assertNoUrlCredentials(draft['url'])
    const secretValues = draftSecretValues(draft)
    // Redact exact draft literals BEFORE the pattern sanitizer: sanitizeText
    // rewrites e.g. `Authorization: ApiKey SECRET` to `Authorization: ***
    // SECRET`, after which the full literal no longer matches.
    const safeError = (message: string): string => sanitizeError(redactLiteralValues(message, secretValues))
    const startedAt = Date.now()
    try {
      const result = await runtime.probeConfig(draft, this.config.probeTimeoutMs)
      const payload = typeof result === 'object' && result !== null ? result as Record<string, unknown> : {}
      const probeOk = payload['ok'] === true
      const cleanupError = typeof payload['cleanupError'] === 'string' && payload['cleanupError'] !== ''
        ? payload['cleanupError']
        : null
      const closeConfirmed = payload['closeConfirmed'] !== false
      const ok = probeOk && closeConfirmed && cleanupError === null
      const toolNames = Array.isArray(payload['toolNames']) ? payload['toolNames'] : null
      const reportedCount = typeof payload['toolCount'] === 'number' && Number.isFinite(payload['toolCount'])
        ? Math.max(0, Math.floor(payload['toolCount']))
        : null
      const truncated = ok && payload['truncated'] === true
      const duration = typeof payload['durationMs'] === 'number' && Number.isFinite(payload['durationMs'])
        ? Math.max(0, Math.round(payload['durationMs']))
        : Date.now() - startedAt
      const rawError = probeOk
        ? (cleanupError ?? (closeConfirmed ? null : 'MCP connection cleanup was not confirmed'))
        : (payload['message'] ?? payload['error'] ?? 'connection test failed')
      return {
        ok,
        durationMs: duration,
        toolCount: toolNames !== null ? toolNames.length : reportedCount,
        truncated,
        error: ok ? null : safeError(typeof rawError === 'string' && rawError !== '' ? rawError : 'connection test failed'),
      }
    } catch (error) {
      return {
        ok: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCount: null,
        truncated: false,
        error: safeError(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  /**
   * Start a one-shot connectivity probe of one configured MCP server
   * (streamable-http or stdio) as an UNOWNED background job — panel-only,
   * like the `mcp_probe` tool, but callable from the settings tab. Exported
   * on the wire by the `mcpWorkbench/probe` invocation descriptor.
   *
   * @param serverName - configured namespace.
   * @returns the started job id and where the result lands.
   */
  async probe(serverName: string): Promise<ProbeStarted> {
    const managed = this.config.managedRuntime?.list().find(record => serverNameOf(record.config, record.id) === serverName)
    if (managed !== undefined) {
      const jobs = this.ctx.get('jobs')
      if (jobs === undefined) throw new Error('dsh-mcp-workbench: ctx.jobs is not composed — the panel probe action needs a background-job registry')
      const jobId = startProbeJob(jobs, { kind: 'host', probe: async signal => {
        const result = await this.config.managedRuntime?.probe(managed.id, this.config.probeTimeoutMs, signal) as Record<string, unknown> | undefined
        const payload = typeof result === 'object' && result !== null ? result : {}
        const success = payload['ok'] === true
        const detail = success
          ? `connected${typeof payload['durationMs'] === 'number' ? ` in ${payload['durationMs']}ms` : ''}${Array.isArray(payload['toolNames']) ? `; ${payload['toolNames'].length} tools` : ''}`
          : String(payload['message'] ?? 'probe failed')
        return { status: success ? 'completed' : 'failed', detail: sanitizeText(detail) }
      } }, this.config.probeTimeoutMs, probeJobLabel(serverName), (jobId, settlement) => {
        const now = Date.now()
        const view: McpProbeView = { id: jobId, serverName, status: settlement.status, startedAt: now, finishedAt: now, detail: settlement.detail }
        this.probeLog.push(view)
        this.trimProbeLog()
        this.probeStates.set(serverName, { state: settlement.status === 'completed' ? 'reachable' : 'unreachable', checkedAt: now })
        if (settlement.status === 'completed') this.scheduleActivationSweep()
      })
      return { jobId, note: 'Probe results are shown in the MCP settings panel.' }
    }
    const target = this.probeSpec(serverName)
    if (target === undefined) {
      throw new Error(`dsh-mcp-workbench: "${serverName}" is not a configured MCP server (streamable-http or stdio)`)
    }
    return this.startProbe(serverName, target)
  }

  /**
   * Start one probe job for a server whose spec the caller already resolved,
   * and file it in the panel's own probe log.
   *
   * The job is retired from the registry as soon as it settles: an unowned job
   * is listed for EVERY session, so leaving settled probes registered would
   * grow every conversation's background-job header for the life of the
   * process — and the registry never drops an unowned record on its own.
   * A timeout here is the panel's to bracket, so nothing long-lived is lost.
   *
   * @param serverName - configured namespace (also the log's row label).
   * @param target - resolved probe spec, already validated by the caller.
   * @returns the started job id and where the result lands.
   */
  startProbe(serverName: string, target: ProbeTarget): ProbeStarted {
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined) {
      throw new Error('dsh-mcp-workbench: ctx.jobs is not composed — the panel probe action needs a background-job registry')
    }
    const startedAt = Date.now()
    const jobId = startProbeJob(jobs, target, this.config.probeTimeoutMs, probeJobLabel(serverName), (id, settlement) => {
      const settled: McpProbeView = {
        id,
        serverName,
        status: settlement.status,
        startedAt,
        finishedAt: Date.now(),
        detail: settlement.detail === '' ? null : sanitizeText(settlement.detail),
      }
      const index = this.probeLog.findIndex(view => view.id === id)
      if (index === -1) this.probeLog.push(settled)
      else this.probeLog[index] = settled
      this.trimProbeLog()
      // Every probe — panel action, `/mcp … probe`, or the tool — is also the
      // row's liveness fact for THIS process. That is what lets the panel open
      // without re-probing a row it already knows: the memory lives exactly as
      // long as the Host process, so a restart (new ports, new network) reads
      // as `null` again and the next open probes once.
      this.probeStates.set(serverName, {
        state: settlement.status === 'completed' ? 'reachable' : 'unreachable',
        checkedAt: settled.finishedAt ?? startedAt,
      })
      if (settlement.status === 'completed') this.scheduleActivationSweep()
    })
    // A producer can settle before `start` even returns (a rejected fetch), in
    // which case the settle callback already wrote the finished record; only
    // file the placeholder when it did not.
    if (!this.probeLog.some(view => view.id === jobId)) {
      this.probeLog.push({
        id: jobId,
        serverName,
        status: 'running',
        startedAt,
        finishedAt: null,
        detail: null,
      })
      this.trimProbeLog()
    }
    return {
      jobId,
      note: 'Probe results are panel-only: left sidebar → MCP.',
    }
  }

  /**
   * Render one CRUD operation as its append-only patch fragment WITHOUT
   * touching any file. Exported by `mcpWorkbench/previewPatch`; the editor uses
   * it for the copy-to-clipboard path and the confirm review.
   *
   * @param opJson - JSON of the operation (add / edit / disable / enable).
   * @returns the fragment, the target file, and the operation count.
   */
  previewPatch(opJson: string): PatchPreview {
    const resolution = this.resolveOp(opJson)
    if (!resolution.ok) throw this.issueError(resolution)
    return {
      fragment: renderPatchFragment(resolution.op),
      file: this.patchFile(),
      ops: 1,
    }
  }

  /**
   * Persist one tool's model visibility and apply it to live agents.
   *
   * Writes the plugin's OWN config row (the mcp-client row has no such field):
   * reads the profile patch layer, drops unrelated appended blocks by locating
   * this plugin's row, and appends an id-targeted override carrying the whole
   * `disabledTools` map. The append-only dialect replaces the entire config, so
   * every other key of this plugin's row is restated.
   *
   * @param serverName - configured MCP namespace.
   * @param toolName - bare tool name (no `mcp__` prefix).
   * @param hidden - true to hide from the model, false to show it again.
   * @returns the applied change with a human note.
   */
  async setToolHidden(serverName: string, toolName: string, hidden: boolean): Promise<ToolVisibilityResult> {
    if (!this.config.writeEnabled) {
      throw new Error('dsh-mcp-workbench: config writes are disabled (config.writeEnabled: false) — edit the file by hand')
    }
    if (!NAME_PATTERN.test(serverName) || !NAME_PATTERN.test(toolName)) {
      throw new Error(`dsh-mcp-workbench: "${serverName}"/"${toolName}" is not a valid server/tool name pair`)
    }
    const file = this.patchFile()
    if (file === null) {
      throw new Error('dsh-mcp-workbench: the profile patch path is unknown (no ctx.baseUrl) — cannot write')
    }
    // Baseline is the in-memory value, which setToolHidden keeps current: the
    // loader picks the write up asynchronously, and computing from the mounted
    // config would re-append the same block on every click and drop earlier
    // toggles in between.
    const next = toggleHidden(this.hiddenTools, serverName, toolName, hidden)
    if (sameHiddenMap(next, this.hiddenTools)) {
      return {
        serverName,
        toolName,
        hidden,
        note: `"${toolName}" is already ${hidden ? 'hidden' : 'visible'} — nothing to write.`,
      }
    }
    const row = this.pluginRow()
    if (row === null) {
      throw new Error('dsh-mcp-workbench: this plugin\'s own loader row was not found — cannot persist the tool filter')
    }
    const fragment = renderConfigOverride(row.entryId, { ...row.config, disabledTools: next })
    // Replace this plugin's own previous filter block rather than appending:
    // the filter is state, not an event, so appending per click grew the file
    // without bound. Only blocks carrying our marker are removed.
    await replaceOwnedBlock(file, TOOL_FILTER_MARKER, fragment, this.config.backupCount)
    // Adopt the new map before returning: `status()` and the next click both
    // read it, so the panel reflects the write without waiting for a reload.
    this.syncDisabledTools(next)
    const total = Object.values(next).reduce((sum, names) => sum + names.length, 0)
    return {
      serverName,
      toolName,
      hidden,
      note: hidden
        ? `"${toolName}" is now hidden from the model (${total} tool(s) hidden in total). Applies to this session immediately; the config override is appended to the profile patch layer.`
        : `"${toolName}" is visible to the model again (${total} tool(s) still hidden).`,
    }
  }

  /**
   * Adopt a persisted `disabledTools` map without remounting the plugin. Also
   * called when the Loader commits a volatile config update, so the panel
   * state, live-agent restrictions, and activation sweep share one path.
   */
  syncDisabledTools(hidden: Readonly<Record<string, readonly string[]>>): void {
    this.hiddenTools = hidden
    // Live agents first: a model call admitted after this point already reads
    // the narrowed schema set. New agents pick it up in disable.ts.
    this.updateToolMask?.(hiddenToolNames(hidden))
    // Unhiding a tool makes it active (and possibly records its first
    // activation time) even before the panel asks for a fresh snapshot.
    this.scheduleActivationSweep()
  }

  /** Save a plugin-owned MCP server; the official DSH client mounts it. */
  async saveManaged(serverJson: string, existingId?: string): Promise<{ id: string; serverName: string }> {
    return this.withManagedMutation(async () => {
    const runtime = this.config.managedRuntime
    if (runtime === undefined) throw new Error('Managed MCP runtime is unavailable')
    let input: unknown
    try { input = JSON.parse(serverJson) } catch { throw new Error('Server config must be valid JSON') }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Server config must be an object')
    const validated = validateServerConfig(input)
    if (!validated.ok) throw new Error(validated.issues.map(issue => issue.text).join('; '))
    const candidate = { ...validated.config } as Record<string, unknown>
    delete candidate['keepEnv']
    delete candidate['keepHeaders']
    const reconnect = {
      ...(candidate['reconnectEnabled'] === false ? { enabled: false } : {}),
      ...(typeof candidate['reconnectMaxAttempts'] === 'number' ? { maxAttempts: candidate['reconnectMaxAttempts'] } : {}),
    }
    delete candidate['reconnectEnabled']
    delete candidate['reconnectMaxAttempts']
    if (Object.keys(reconnect).length > 0) candidate['reconnect'] = reconnect
    const managed = runtime.list().find(record => record.id === existingId)
    if (existingId !== undefined && managed === undefined) throw new Error(`Managed server not found: ${existingId}`)
    if (managed?.credentialCleanupPending === true) {
      throw new Error('This MCP server has credential cleanup pending; retry deleting it before editing')
    }
    const raw = managed?.config
    const safeConfig = raw === undefined ? candidate
      : mergeServerConfig(raw, validated.config, configViewOf(raw, existingId ?? 'server'))
    const id = existingId ?? validated.config.serverName
    const host = this.ctx.get('mcpClientHost') as { validate(input: Record<string, unknown>, path: readonly string[]): unknown } | undefined
    if (host === undefined) throw new Error('Official MCP host is unavailable')
    host.validate(safeConfig, ['mcp-workbench', id])
    const previousOwned = managed?.ownedCredentials ?? []
    const protectedRecord = await protectManagedSecrets(this.ctx, id, safeConfig, previousOwned)
    try {
      if (existingId === undefined) await runtime.add(protectedRecord)
      else await runtime.edit(existingId, protectedRecord)
    } catch (error) {
      const newlyCreated = protectedRecord.ownedCredentials?.filter(ref => !previousOwned.includes(ref)) ?? []
      const stillUsed = credentialRefsStillUsed(this.ctx, runtime)
      try { await cleanupManagedSecrets(this.ctx, newlyCreated.filter(ref => !stillUsed.has(ref))) }
      catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Managed MCP save failed and newly-created credentials could not be rolled back')
      }
      throw error
    }
    if (managed !== undefined) {
      const referenced = new Set(Object.values(protectedRecord.credentials).flatMap(value => value.split(',')).filter(Boolean))
      for (const ref of credentialRefsStillUsed(this.ctx, runtime)) referenced.add(ref)
      const noLongerReferenced = previousOwned.filter(ref => !referenced.has(ref))
      try {
        await cleanupManagedSecrets(this.ctx, noLongerReferenced)
        await runtime.forgetOwnedCredentials(id, noLongerReferenced)
      }
      catch (error) {
        // The live config and durable row were already committed. Keep every
        // owned ref in metadata so a later edit or deletion can retry cleanup.
        this.ctx.logger.warn('dsh-mcp-workbench: edited server %s but could not clean every superseded MCP credential: %s', id, error instanceof Error ? error.message : String(error))
      }
    }
    return { id, serverName: validated.config.serverName }
    })
  }

  /** Permanently remove one plugin-owned row and its live DSH connection. */
  async removeManaged(id: string): Promise<boolean> {
    return this.withManagedMutation(async () => {
    const runtime = this.config.managedRuntime
    if (runtime === undefined) throw new Error('Managed MCP runtime is unavailable')
    const record = runtime.list().find(item => item.id === id)
    if (record === undefined) throw new Error(`Managed MCP server not found: ${id}`)
    const serverName = serverNameOf(record.config, record.id)
    // Disconnect before removing credentials so an active MCP transport never
    // observes its own credentials disappearing during an in-flight call.
    await runtime.setEnabled(id, false)
    // Persist a retry marker before the first unset. If cleanup or the final
    // store removal fails, startup and later UI actions keep this row disabled.
    await runtime.edit(id, { ...record, enabled: false, credentialCleanupPending: true })
    try {
      const stillUsed = credentialRefsStillUsed(this.ctx, runtime, id)
      await cleanupManagedSecrets(this.ctx, (record.ownedCredentials ?? []).filter(ref => !stillUsed.has(ref)))
    } catch (error) {
      throw new Error(`Credential cleanup failed; the server is disconnected and retained so deletion can be retried: ${error instanceof Error ? error.message : String(error)}`)
    }
    await runtime.remove(id)
    // The row is gone from runtime.list(), so no later status transition can
    // clear its tracking state; drop stale probe facts and liveness here.
    this.managedConnected.delete(serverName)
    this.clearProbeVerdict(serverName)
    return true
    })
  }

  /** Persistently enable or disable one plugin-owned MCP server. */
  async setManagedEnabled(id: string, enabled: boolean): Promise<boolean> {
    return this.withManagedMutation(async () => {
      const runtime = this.config.managedRuntime
      if (runtime === undefined) throw new Error('Managed MCP runtime is unavailable')
      if (enabled && runtime.list().find(record => record.id === id)?.credentialCleanupPending === true) {
        throw new Error('This MCP server has credential cleanup pending; retry deleting it before enabling')
      }
      await runtime.setEnabled(id, enabled)
      return enabled
    })
  }

  private async withManagedMutation<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void
    const previous = this.managedMutationQueue
    this.managedMutationQueue = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  /** This plugin's own loader row (entry id + config), or null. */
  private pluginRow(): { entryId: string; config: Record<string, unknown> } | null {
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== PLUGIN_MODULE) continue
      const config = entry.options.config
      return {
        entryId: entry.options.id,
        config: typeof config === 'object' && config !== null ? config as Record<string, unknown> : {},
      }
    }
    return null
  }


  /**
   * Append one CRUD operation to the profile patch layer, approval-gated.
   * Order: validate → resolve against loader facts → render → APPROVE →
   * backup → append. The approval gate:
   *
   * - when the harness approval service exists AND the caller's session has
   *   a live agent with an open turn, the write asks through
   *   `ctx.approval.request` — only `allowed-once` proceeds (rejection,
   *   cancellation, unavailability, and audit failures all fail closed);
   * - otherwise (settings-page writes happen outside turns) the explicit
   *   interactive confirmation is the approval channel, and the write
   *   proceeds only when the client's `confirmed` flag is true;
   * - `writeEnabled: false` rejects every write up front (kill switch).
   *
   * @param opJson - JSON of the operation.
   * @param confirmed - whether the human reviewed and confirmed in the UI.
   * @param sessionId - optional current session for approval routing.
   * @returns the applied write with audit facts.
   */
  async writePatch(opJson: string, confirmed: boolean, sessionId: string | undefined): Promise<PatchWriteResult> {
    if (!this.config.writeEnabled) {
      throw new Error('dsh-mcp-workbench: profile writes are disabled (config.writeEnabled: false) — flip the kill switch or edit the file by hand')
    }
    const file = this.patchFile()
    if (file === null) {
      throw new Error('dsh-mcp-workbench: the profile patch path is unknown (no ctx.baseUrl) — cannot write')
    }
    const resolution = this.resolveOp(opJson)
    if (!resolution.ok) throw this.issueError(resolution)
    const fragment = renderPatchFragment(resolution.op)

    const approval = this.ctx.get('approval') as ApprovalSeamFace | undefined
    const agents = this.ctx.get('agents') as McpAgentRegistryFace | undefined
    const agent = sessionId === undefined || sessionId === '' ? undefined : agents?.get(sessionId)
    let approvalPath: PatchWriteResult['approvalPath'] | null = null
    if (approval !== undefined && agent !== undefined && isAgentRunning(agent)) {
      const outcome = await approval.request({
        agent,
        toolName: 'mcp-workbench/writePatch',
        reason: `append a dsh-mcp-workbench operation (${resolution.op.kind}) to the profile patch layer`,
      })
      if (outcome === ALLOWED_ONCE) {
        approvalPath = 'harness-approval'
      } else if (outcome === 'rejected') {
        throw new Error('dsh-mcp-workbench: the profile write was rejected')
      } else if (outcome === 'cancelled') {
        throw new Error('dsh-mcp-workbench: approval for the profile write was cancelled')
      } else {
        throw new Error('dsh-mcp-workbench: no approval channel is available for the profile write')
      }
    }
    if (approvalPath === null) {
      if (confirmed !== true) {
        throw new Error('dsh-mcp-workbench: the profile write needs confirmation — review the fragment and confirm in the console')
      }
      approvalPath = 'interactive-confirmation'
    }

    // A state operation (edit / disable / enable) restates ONE row, so only
    // its last block counts: replace this plugin's own previous block of the
    // same kind for the same row instead of appending. `add` stays a genuine
    // append — an insert creates a row, and two adds are two different rows.
    const marker = patchMarker(resolution.op)
    const { backupPath, bytes, replaced } = marker === null
      ? { ...await appendPatchFragment(file, fragment, this.config.backupCount), replaced: 0 }
      : await replaceOwnedBlock(file, marker, fragment, this.config.backupCount)
    // Issue #27 hardening: the loader dialect previously skipped the emitted
    // `- set:` fragments silently. The web profile hot-reloads patch edits, so
    // verify the loader actually re-applied the operation before reporting
    // success; a skipped patch (wrong dialect, a row living in a layer this
    // file cannot target, or a name mismatch) reads as a failure with the
    // backup kept.
    if (this.config.writeVerifyEnabled) {
      await this.verifyWrite(resolution.op)
    }
    return {
      file,
      backupPath,
      approvalPath,
      bytes,
      ops: 1,
      note: replaced === 0
        ? 'The web surface hot-reloads cordis.patch.yml edits; other surfaces restart.'
        : `The web surface hot-reloads cordis.patch.yml edits; ${replaced} earlier block(s) of the same operation were replaced.`,
    }
  }

  /**
   * Run one `mcp__*` tool through the OFFICIAL pipeline
   * (`ctx.tools.execute`): pre-execute permission policy, approval asks,
   * guards, the tool body, and post-execute all apply exactly as for model
   * calls. Exported by `mcpWorkbench/callTool`; results are panel-only and never
   * enter model context.
   *
   * @param requestJson - JSON of `{ serverName, toolName, argsJson }`.
   * @param sessionId - optional current session for approval routing.
   * @returns the capped trial result.
   */
  async callTool(requestJson: string, sessionId: string | undefined): Promise<McpTrialResultWire> {
    if (!this.config.trialEnabled) {
      throw new Error('dsh-mcp-workbench: the tool trial console is disabled (config.trialEnabled: false)')
    }
    let request: unknown
    try {
      request = JSON.parse(requestJson)
    } catch {
      throw new Error('dsh-mcp-workbench: requestJson is not valid JSON')
    }
    const problem = validateTrialRequest(request)
    if (problem !== null) throw new Error(`dsh-mcp-workbench: ${problem}`)
    return this.trialCaller.runTrialCall(
      this.ctx.tools,
      agentsOf(this.ctx),
      sessionId,
      request as McpTrialRequest,
      { timeoutMs: this.config.trialTimeoutMs, maxResultChars: this.config.trialMaxResultChars },
    )
  }

  /**
   * Export every configured MCP server as a versioned JSON document (backup or
   * share). A row whose config carries a `!!js` expression (not plain JSON)
   * exports as `{ config: null, reason }` — the expression is never evaluated.
   * @returns the pretty-printed JSON export.
   */
  exportConfigs(): string {
    const servers: Array<{ entryId: string; config: unknown }> = []
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== MCP_CLIENT_MODULE) continue
      servers.push({ entryId: entry.options.id, config: entry.options.config })
    }
    return exportMcpConfigs(servers)
  }

  /**
   * Parse an MCP config export into per-server append-only `add` patch
   * fragments WITHOUT touching any file. The client reviews the fragments and
   * confirms a write through the existing `writePatch` gate.
   * @param json - the export JSON text (untrusted).
   * @returns `{ entryId, fragment }` per imported server, in document order.
   */
  importPreview(json: string): Array<{ entryId: string; fragment: string }> {
    const rows = parseMcpConfigsImport(json)
    return rows.map(({ entryId, config }) => {
      const resolution = this.resolveOp(JSON.stringify({ kind: 'add', config }))
      if (!resolution.ok) throw this.issueError(resolution)
      return { entryId, fragment: renderPatchFragment(resolution.op) }
    })
  }

  /** Resolve one wire op against the live loader facts. */
  private resolveOp(opJson: string): McpPatchResolution {
    let op: unknown
    try {
      op = JSON.parse(opJson)
    } catch {
      throw new Error('dsh-mcp-workbench: opJson is not valid JSON')
    }
    const rawFor = new Map<string, unknown>()
    const viewFor = new Map<string, ReturnType<typeof configViewOf>>()
    const existingIds = new Set<string>()
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== MCP_CLIENT_MODULE) continue
      const entryId = entry.options.id
      rawFor.set(entryId, entry.options.config)
      viewFor.set(entryId, configViewOf(entry.options.config, `entry:${entryId}`))
      existingIds.add(entryId)
    }
    return resolvePatchOp(op, rawFor, viewFor, existingIds)
  }

  /** Render validation issues as one actionable error. */
  private issueError(resolution: Extract<McpPatchResolution, { ok: false }>): Error {
    return new Error(`dsh-mcp-workbench: invalid patch operation — ${resolution.issues.map(issue => issue.text).join(' ')}`)
  }

  /**
   * Restart one mcp-client row in place: dispose its fiber (the bridge tears
   * the transport down) and start it again (a fresh handshake + tool sync).
   * No config file is written — this is a runtime restart of the row that is
   * already configured, which is the only reconnect this console performs.
   *
   * @param serverName - the row's configured namespace.
   * @returns the restarted row's identity and a note for the dialog.
   */
  async reload(serverName: string): Promise<ReloadResult> {
    const wanted = serverName.trim()
    if (wanted === '') throw new Error('dsh-mcp-workbench: reload requires a serverName')
    const managed = this.config.managedRuntime?.list().find(record => serverNameOf(record.config, record.id) === wanted)
    if (managed !== undefined) {
      await this.config.managedRuntime?.reload(managed.id)
      this.managedConnected.delete(wanted)
      this.clearProbeVerdict(wanted)
      return { serverName: wanted, entryId: `managed:${managed.id}`, note: 'The managed connection was restarted through the official DSH MCP host.' }
    }
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== MCP_CLIENT_MODULE) continue
      const config = entry.options.config as { serverName?: unknown } | undefined
      const name = typeof config?.serverName === 'string' ? config.serverName : entry.options.id
      if (name !== wanted) continue
      if (entry.disabled) {
        throw new Error(`dsh-mcp-workbench: "${wanted}" is disabled — enable the row before reconnecting`)
      }
      entry.fiber?.dispose()
      await entry.init()
      // The row just re-handshook: every probe fact this process holds about it
      // describes the connection that was torn down. Dropping both keeps a
      // restarted-but-healthy row from wearing the old red dot, and lets the
      // panel probe it again instead of trusting a stale verdict.
      this.clearProbeVerdict(wanted)
      return {
        serverName: wanted,
        entryId: entry.options.id,
        note: 'The row was restarted; its tools re-sync after the new handshake.',
      }
    }
    throw new Error(`dsh-mcp-workbench: no mcp-client row for "${wanted}" (a leftover namespace has nothing to restart)`)
  }

  /** The loader row for one entry id, or undefined when absent or foreign. */
  private entryOf(entryId: string): { disabled: boolean; config: unknown } | undefined {
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.id !== entryId || entry.options.name !== MCP_CLIENT_MODULE) continue
      return { disabled: entry.disabled, config: entry.options.config }
    }
    return undefined
  }

  /**
   * Drop this process's probe verdict and probe-log rows for one server.
   * Called whenever a new connection makes the old verdict describe a
   * previous transport (restart or upstream recovery).
   */
  private clearProbeVerdict(serverName: string): void {
    this.probeStates.delete(serverName)
    // In place: `probeLog` is a readonly binding, and a filtered copy would
    // also break the running-placeholder bookkeeping.
    for (let index = this.probeLog.length - 1; index >= 0; index -= 1) {
      if (this.probeLog[index]?.serverName === serverName) this.probeLog.splice(index, 1)
    }
  }

  /**
   * Verify that the loader actually re-applied an appended patch operation.
   * The web profile hot-reloads `cordis.patch.yml` edits, so a valid override
   * becomes observable on the live entry within the budget; anything else
   * (a skipped patch, a row inserted by a later-composed layer such as
   * `$DSH_HOME/cordis.patch.yml`, or a name mismatch) leaves the loader
   * unchanged and must not read as success.
   *
   * @param op - the operation that was appended.
   * @param budgetMs - polling budget; the loop checks every 250 ms.
   */
  private async verifyWrite(op: ResolvedPatchOp, budgetMs = this.config.writeVerifyTimeoutMs): Promise<void> {
    const deadline = Date.now() + budgetMs
    for (;;) {
      if (this.writeVerified(op)) return
      if (Date.now() >= deadline) {
        throw new Error(
          `dsh-mcp-workbench: the fragment was appended (backup kept), but the loader did not apply it within ${budgetMs}ms — `
          + 'the row may live in a layer a profile patch cannot reach (e.g. inserted by $DSH_HOME/cordis.patch.yml), '
          + 'or the patch was skipped; inspect with dsh --profile web --dump-config',
        )
      }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  /** Whether the loader currently reflects the intent of one applied op. */
  private writeVerified(op: ResolvedPatchOp): boolean {
    const entry = this.entryOf(op.entryId)
    switch (op.kind) {
      case 'add': return entry !== undefined
      case 'disable': return entry?.disabled === true
      case 'enable': return entry !== undefined && entry.disabled === false
      case 'edit': {
        if (entry === undefined) return false
        const current = entry.config as Record<string, unknown> | undefined
        for (const [key, value] of Object.entries(op.rowConfig)) {
          if (current === undefined || JSON.stringify(current[key]) !== JSON.stringify(value)) return false
        }
        return true
      }
    }
  }

  /** One passive-probe sweep over every configured MCP server (both transports). */
  private async runPassiveProbes(): Promise<void> {
    if (this.passiveRunning) return
    this.passiveRunning = true
    try {
      for (const entry of this.ctx.loader.entries()) {
        if (entry.options.name !== MCP_CLIENT_MODULE) continue
        const serverName = serverNameOf(entry.options.config, `entry:${entry.options.id}`)
        const target = this.probeSpec(serverName)
        if (target === undefined) continue
        const outcome = await probeJob(target, this.config.probeTimeoutMs).done
        this.probeStates.set(serverName, { state: outcome.status === 'completed' ? 'reachable' : 'unreachable', checkedAt: Date.now() })
        if (outcome.status === 'completed') this.scheduleActivationSweep()
      }
    } finally {
      this.passiveRunning = false
    }
  }

  /**
   * Resolve one configured server's probe spec. Credentials stay inside the
   * returned value and are used for the probe only — they never reach a
   * snapshot, a log, or a display. Streamable-http rows yield their raw
   * endpoint + configured headers; stdio rows yield the launch spec
   * (`command`/`args`, explicit `env` merged after the scrub, optional
   * `cwd`) that the probe spawns.
   *
   * @param serverName - configured namespace.
   * @returns the transport-tagged probe spec, or `undefined` when the server
   *   is not a configured MCP row of either transport.
   */
  probeSpec(serverName: string): ProbeTarget | undefined {
    for (const entry of this.ctx.loader.entries()) {
      if (entry.options.name !== MCP_CLIENT_MODULE) continue
      const config = entry.options.config
      // `entry.options.id` — not `entry.id` — keeps the namespace fallback
      // identical to the snapshot's (`entry:<options.id>`); `entry.id` carries
      // enclosing group prefixes (e.g. `include:`), which would silently break
      // probe targeting for rows nested in groups.
      if (serverNameOf(config, `entry:${entry.options.id}`) !== serverName) continue
      if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
      const row = config as Record<string, unknown>
      if (row['transport'] === 'streamable-http') {
        const url = row['url']
        if (typeof url !== 'string' || url === '') return undefined
        const headersValue = row['headers']
        const headers: Record<string, string> = {}
        if (typeof headersValue === 'object' && headersValue !== null && !Array.isArray(headersValue)) {
          for (const [name, value] of Object.entries(headersValue as Record<string, unknown>)) {
            if (typeof value === 'string') headers[name] = value
          }
        }
        return { kind: 'http', url, headers }
      }
      if (row['transport'] === 'stdio') {
        const command = row['command']
        if (typeof command !== 'string' || command === '') return undefined
        const argsValue = row['args']
        const args: string[] = []
        if (Array.isArray(argsValue)) {
          for (const value of argsValue) {
            if (typeof value !== 'string') return undefined
            args.push(value)
          }
        } else if (argsValue !== undefined) return undefined
        const envValue = row['env']
        const env: Record<string, string> = {}
        if (typeof envValue === 'object' && envValue !== null && !Array.isArray(envValue)) {
          for (const [name, value] of Object.entries(envValue as Record<string, unknown>)) {
            if (typeof value !== 'string') return undefined
            env[name] = value
          }
        } else if (envValue !== undefined) return undefined
        const cwd = row['cwd']
        if (cwd !== undefined && (typeof cwd !== 'string' || cwd === '')) return undefined
        return { kind: 'stdio', command, args, env, ...(typeof cwd === 'string' ? { cwd } : {}) }
      }
      return undefined
    }
    return undefined
  }

  /**
   * Resolve one server's raw endpoint for the streamable-http probe path.
   * Credentials stay inside this return value and are used for the request
   * only — they never reach a snapshot, a log, or a display.
   *
   * @param serverName - configured namespace.
   * @returns the raw URL + configured headers, or `undefined` when the server
   *   is not a configured streamable-http row.
   */
  rawEndpoint(serverName: string): { url: string; headers: Record<string, string> } | undefined {
    const spec = this.probeSpec(serverName)
    return spec?.kind === 'http' ? { url: spec.url, headers: { ...spec.headers } } : undefined
  }

  /** Drop the oldest log entries beyond the display cap. */
  private trimProbeLog(): void {
    const excess = this.probeLog.length - this.config.maxProbes
    if (excess > 0) this.probeLog.splice(0, excess)
  }

  /** Unowned `mcp-probe` background jobs still registered, newest first, sanitized for display. */
  private runningProbes(): McpProbeView[] {
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined) return []
    return jobs
      .list()
      .filter(job => job.kind === PROBE_KIND)
      .map(job => ({
        id: job.id,
        serverName: job.label.startsWith(PROBE_LABEL_PREFIX) ? job.label.slice(PROBE_LABEL_PREFIX.length) : job.label,
        // Job registries may grow lifecycle states; anything outside the
        // panel's vocabulary reads `unknown` instead of failing the codec.
        status: KNOWN_JOB_STATUSES.has(job.status) ? job.status as McpProbeView['status'] : 'unknown',
        startedAt: job.startedAt,
        finishedAt: job.finishedAt ?? null,
        detail: job.detail === undefined ? null : sanitizeText(job.detail),
      }))
      .reverse()
  }

  /**
   * The panel's probe rows, newest first.
   *
   * The log is authoritative for anything this process started (its settled
   * records are retired from the job registry, so the registry cannot answer
   * for them), and the registry fills in probes that are still live. The merge
   * is by job id, so a running probe appears once, not twice.
   *
   * @returns at most `maxProbes` rows.
   */
  private probeViews(): McpProbeView[] {
    const seen = new Set<string>()
    const merged: McpProbeView[] = []
    for (const view of [...this.runningProbes(), ...this.probeLog]) {
      if (seen.has(view.id)) continue
      seen.add(view.id)
      merged.push(view)
    }
    // One total order regardless of which source answered: newest first.
    merged.sort((left, right) => right.startedAt - left.startedAt)
    return merged.slice(0, this.config.maxProbes)
  }

  /** Absolute path of the profile patch layer the console writes, or null. */
  private patchFile(): string | null {
    const base = this.ctx.baseUrl
    if (typeof base !== 'string' || base === '') return null
    const dir = base.startsWith('file://') ? fileURLToPath(base) : base
    return join(dir, PROFILE_PATCH_FILENAME)
  }
}

/** This plugin's own loader module name (the row the console edits). */
const PLUGIN_MODULE = 'dsh-mcp-workbench'

/**
 * Structural equality for two `server → tool names` maps (order-insensitive
 * inside a server), so a toggle that changes nothing writes nothing.
 *
 * @param left - one map.
 * @param right - the other map.
 * @returns true when both name exactly the same tools.
 */
function sameHiddenMap(
  left: Readonly<Record<string, readonly string[]>>,
  right: Readonly<Record<string, readonly string[]>>,
): boolean {
  const leftKeys = Object.keys(left).filter(key => (left[key] ?? []).length > 0)
  const rightKeys = Object.keys(right).filter(key => (right[key] ?? []).length > 0)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    const a = new Set(left[key])
    const b = new Set(right[key] ?? [])
    if (a.size !== b.size) return false
    for (const name of a) if (!b.has(name)) return false
  }
  return true
}

/** Read the optional agent registry face from a context. */
function agentsOf(ctx: Context): McpAgentRegistryFace | undefined {
  const agents = ctx.get('agents')
  if (typeof agents !== 'object' || agents === null) return undefined
  return agents as McpAgentRegistryFace
}

export default McpPanelService

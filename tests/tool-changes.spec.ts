/**
 * Integration tests for tool change tracking: baseline confirmation, saved
 * file persistence, and the live-authority rule that prevents disconnected
 * rows from producing false additions or removals.
 *
 * @module dsh-mcp-workbench/test/tool-changes.spec
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mcpRow, mountHarness, type Harness } from './harness.ts'
import { loadToolBaseline, toolBaselinePath } from '../src/tool-baseline.ts'
import { loadToolActivations, toolActivationsPath } from '../src/tool-activations.ts'

const DEMO_CONFIG = {
  serverName: 'demo',
  transport: 'streamable-http',
  url: 'http://localhost:3000/mcp',
}

/** Register one fake MCP tool and return its disposer. */
function registerTool(harness: Harness, name: string, description = ''): () => void {
  return harness.ctx.tools.register({
    name,
    description,
    parameters: {},
    output: { schema: { type: 'null' }, render: () => [] },
    execute: () => Promise.resolve(null),
  })
}

/** Mark the demo server connected via the upstream status seam. */
function connect(harness: Harness): void {
  harness.service.observe({
    serverName: 'demo',
    phase: 'connected',
    attempt: 0,
    maxAttempts: 0,
    toolCount: 0,
  })
}

describe('tool change tracking', () => {
  let testHome = ''

  beforeEach(async () => {
    // One DSH_HOME per test: activation writes are lazy, so a shared home lets
    // a previous test's in-flight write overwrite this test's activation file.
    testHome = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-tool-changes-'))
    process.env.DSH_HOME = testHome
    await rm(toolBaselinePath(), { recursive: true, force: true })
    await rm(toolActivationsPath(), { recursive: true, force: true })
  })

  afterEach(async () => {
    await rm(testHome, { recursive: true, force: true })
  })

  it('records a baseline, then reports additions and removals until marked read', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    const disposeAlpha = registerTool(harness, 'mcp__demo__alpha', 'Alpha')

    expect(harness.service.status().toolChanges).toEqual({
      baselineConfirmedAt: null,
      added: [],
      removed: [],
    })

    const first = await harness.service.markToolsRead()
    expect(first.toolCount).toBe(1)
    expect(first.confirmedAt).toBeGreaterThan(0)
    expect(await loadToolBaseline(toolBaselinePath())).toEqual({
      version: 1,
      confirmedAt: first.confirmedAt,
      servers: { demo: [{ name: 'mcp__demo__alpha', description: 'Alpha' }] },
    })

    registerTool(harness, 'mcp__demo__beta', 'Beta')
    const added = harness.service.status().toolChanges
    expect(added.baselineConfirmedAt).toBe(first.confirmedAt)
    expect(added.added).toEqual([{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }])
    expect(added.removed).toEqual([])

    disposeAlpha()
    const changed = harness.service.status().toolChanges
    expect(changed.added).toEqual([{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }])
    expect(changed.removed).toEqual([{ serverName: 'demo', name: 'mcp__demo__alpha', description: 'Alpha' }])

    const second = await harness.service.markToolsRead()
    expect(harness.service.status().toolChanges).toEqual({
      baselineConfirmedAt: second.confirmedAt,
      added: [],
      removed: [],
    })
    expect(await loadToolBaseline(toolBaselinePath())).toEqual({
      version: 1,
      confirmedAt: second.confirmedAt,
      servers: { demo: [{ name: 'mcp__demo__beta', description: 'Beta' }] },
    })
  })

  it('persists the baseline across a remount and does not report reconnect-stable tools as new', async () => {
    const first = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(first)
    registerTool(first, 'mcp__demo__alpha', 'Alpha')
    const confirmed = await first.service.markToolsRead()

    const second = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(second)
    registerTool(second, 'mcp__demo__alpha', 'Alpha')
    expect(second.service.status().toolChanges).toEqual({
      baselineConfirmedAt: confirmed.confirmedAt,
      added: [],
      removed: [],
    })

    registerTool(second, 'mcp__demo__beta', 'Beta')
    expect(second.service.status().toolChanges.added).toEqual([
      { serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' },
    ])
  })

  it('does not report changes while a server is unreachable, then compares again once connected', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    const disposeAlpha = registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    await harness.service.markToolsRead()

    harness.service.observe({
      serverName: 'demo',
      phase: 'exhausted',
      attempt: 1,
      maxAttempts: 1,
      toolCount: 2,
    })
    registerTool(harness, 'mcp__demo__beta', 'Beta')
    disposeAlpha()
    expect(harness.service.status().toolChanges).toMatchObject({ added: [], removed: [] })

    connect(harness)
    expect(harness.service.status().toolChanges).toMatchObject({
      added: [{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }],
      removed: [{ serverName: 'demo', name: 'mcp__demo__alpha', description: 'Alpha' }],
    })
  })

  it('does not treat an empty registry during a connected sync gap as a removal', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    const disposeAlpha = registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    await harness.service.markToolsRead()

    disposeAlpha()
    expect(harness.service.status().toolChanges).toMatchObject({ added: [], removed: [] })

    registerTool(harness, 'mcp__demo__beta', 'Beta')
    expect(harness.service.status().toolChanges).toMatchObject({
      added: [{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }],
      removed: [{ serverName: 'demo', name: 'mcp__demo__alpha', description: 'Alpha' }],
    })
  })

  it('does not absorb tools registered while unreachable when marking the list as read', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    await harness.service.markToolsRead()

    harness.service.observe({
      serverName: 'demo',
      phase: 'exhausted',
      attempt: 1,
      maxAttempts: 1,
      toolCount: 2,
    })
    registerTool(harness, 'mcp__demo__beta', 'Beta')
    await harness.service.markToolsRead()
    expect(await loadToolBaseline(toolBaselinePath())).toMatchObject({
      servers: { demo: [{ name: 'mcp__demo__alpha', description: 'Alpha' }] },
    })

    connect(harness)
    expect(harness.service.status().toolChanges).toMatchObject({
      added: [{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }],
      removed: [],
    })
  })

  it('keeps the in-memory baseline when the file cannot be written and recovers on retry', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    await mkdir(toolBaselinePath(), { recursive: true })
    try {
      await expect(harness.service.markToolsRead()).rejects.toThrow()
      expect(harness.service.status().toolChanges.baselineConfirmedAt).toBeNull()
      await rm(toolBaselinePath(), { recursive: true, force: true })
      const ack = await harness.service.markToolsRead()
      expect(ack.toolCount).toBe(1)
      expect(harness.service.status().toolChanges.baselineConfirmedAt).toBe(ack.confirmedAt)
    } finally {
      await rm(toolBaselinePath(), { recursive: true, force: true })
    }
  })

  it('starts fresh when the saved baseline is unreadable', async () => {
    await mkdir(dirname(toolBaselinePath()), { recursive: true })
    await writeFile(toolBaselinePath(), '{')
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    expect(harness.service.status().toolChanges).toEqual({
      baselineConfirmedAt: null,
      added: [],
      removed: [],
    })
    await expect(harness.service.markToolsRead()).resolves.toMatchObject({ toolCount: 1 })
  })

  it('records first activation times only for active tools and persists them', async () => {
    const harness = await mountHarness(
      [mcpRow('mcp-demo', DEMO_CONFIG)],
      { disabledTools: { demo: ['beta'] } },
    )
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    registerTool(harness, 'mcp__demo__beta', 'Beta')

    const first = harness.service.status()
    const alphaActivatedAt = first.toolActivations.demo?.['mcp__demo__alpha']
    expect(alphaActivatedAt).toEqual(expect.any(Number))
    expect(first.toolActivations.demo?.['mcp__demo__beta']).toBeUndefined()

    await new Promise(resolve => setTimeout(resolve, 5))
    const second = harness.service.status()
    expect(second.toolActivations.demo?.['mcp__demo__alpha']).toBe(alphaActivatedAt)

    registerTool(harness, 'mcp__demo__gamma', 'Gamma')
    const third = harness.service.status()
    expect(third.toolActivations.demo?.['mcp__demo__gamma']).toEqual(expect.any(Number))
    expect(third.toolActivations.demo?.['mcp__demo__gamma']).toBeGreaterThanOrEqual(alphaActivatedAt as number)

    // The lazy write settles asynchronously; wait for it, then verify the file.
    for (let tick = 0; tick < 100; tick += 1) {
      const saved = await loadToolActivations(toolActivationsPath())
      if (saved.activations.demo?.['mcp__demo__gamma'] !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const saved = await loadToolActivations(toolActivationsPath())
    expect(saved.activations.demo?.['mcp__demo__alpha']).toBe(alphaActivatedAt)
    expect(saved.activations.demo?.['mcp__demo__gamma']).toEqual(expect.any(Number))
  })

  it('keeps an activation time after the tool is removed', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    const disposeBeta = registerTool(harness, 'mcp__demo__beta', 'Beta')
    const activatedAt = harness.service.status().toolActivations.demo?.['mcp__demo__beta']
    expect(activatedAt).toEqual(expect.any(Number))
    await harness.service.markToolsRead()

    disposeBeta()
    const after = harness.service.status()
    expect(after.toolChanges.removed).toEqual([
      { serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' },
    ])
    expect(after.toolActivations.demo?.['mcp__demo__beta']).toBe(activatedAt)
  })

  it('loads saved activation times after a remount', async () => {
    const first = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(first)
    registerTool(first, 'mcp__demo__alpha', 'Alpha')
    const activatedAt = first.service.status().toolActivations.demo?.['mcp__demo__alpha']
    expect(activatedAt).toEqual(expect.any(Number))
    for (let tick = 0; tick < 100; tick += 1) {
      const saved = await loadToolActivations(toolActivationsPath())
      if (saved.activations.demo?.['mcp__demo__alpha'] !== undefined) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const second = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(second)
    registerTool(second, 'mcp__demo__alpha', 'Alpha')
    expect(second.service.status().toolActivations.demo?.['mcp__demo__alpha']).toBe(activatedAt)
  })

  it('records activation on a registry change even before status is requested', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    let saved = await loadToolActivations(toolActivationsPath())
    for (let tick = 0; tick < 100 && saved.activations.demo?.['mcp__demo__alpha'] === undefined; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      saved = await loadToolActivations(toolActivationsPath())
    }
    expect(saved.activations.demo?.['mcp__demo__alpha']).toEqual(expect.any(Number))
  })

  it('records activation when an upstream row recovers to connected', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    harness.service.observe({
      serverName: 'demo',
      phase: 'waiting',
      attempt: 1,
      maxAttempts: 3,
      toolCount: 1,
    })
    registerTool(harness, 'mcp__demo__alpha', 'Alpha')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect((await loadToolActivations(toolActivationsPath())).activations.demo?.['mcp__demo__alpha'])
      .toBeUndefined()

    harness.service.observe({
      serverName: 'demo',
      phase: 'connected',
      attempt: 0,
      maxAttempts: 3,
      toolCount: 1,
    })
    let saved = await loadToolActivations(toolActivationsPath())
    for (let tick = 0; tick < 100 && saved.activations.demo?.['mcp__demo__alpha'] === undefined; tick += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
      saved = await loadToolActivations(toolActivationsPath())
    }
    expect(saved.activations.demo?.['mcp__demo__alpha']).toEqual(expect.any(Number))
  })

  it('does not record pre-registered stale tools when the upstream seed reports the row down', async () => {
    const harness = await mountHarness(
      [mcpRow('mcp-demo', DEMO_CONFIG)],
      {},
      undefined,
      (ctx) => {
        ctx.tools.register({
          name: 'mcp__demo__alpha',
          description: 'Alpha',
          parameters: {},
          output: { schema: { type: 'null' }, render: () => [] },
          execute: () => Promise.resolve(null),
        })
        ctx.provide('mcpStatus', {
          list: () => [{
            serverName: 'demo',
            phase: 'exhausted',
            attempt: 1,
            maxAttempts: 3,
            toolCount: 1,
          }],
        } as never)
      },
    )
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(harness.service.status().servers[0]?.phase).toBe('exhausted')
    expect((await loadToolActivations(toolActivationsPath())).activations.demo?.['mcp__demo__alpha'])
      .toBeUndefined()
  })

  it('retries activation persistence after a failed write', async () => {
    const harness = await mountHarness([mcpRow('mcp-demo', DEMO_CONFIG)])
    connect(harness)
    await mkdir(toolActivationsPath(), { recursive: true })
    try {
      registerTool(harness, 'mcp__demo__alpha', 'Alpha')
      const activatedAt = harness.service.status().toolActivations.demo?.['mcp__demo__alpha']
      expect(activatedAt).toEqual(expect.any(Number))
      await new Promise(resolve => setTimeout(resolve, 25))
      await rm(toolActivationsPath(), { recursive: true, force: true })
      harness.service.status()
      let saved = await loadToolActivations(toolActivationsPath())
      for (let tick = 0; tick < 100 && saved.activations.demo?.['mcp__demo__alpha'] === undefined; tick += 1) {
        await new Promise(resolve => setTimeout(resolve, 10))
        saved = await loadToolActivations(toolActivationsPath())
      }
      expect(saved.activations.demo?.['mcp__demo__alpha']).toBe(activatedAt)
    } finally {
      await rm(toolActivationsPath(), { recursive: true, force: true })
    }
  })
})

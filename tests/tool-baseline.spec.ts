/**
 * Tool baseline tests: authority rules, additions/removals, baseline updates,
 * and the atomic JSON store below DSH_HOME.
 *
 * @module dsh-mcp-workbench/test/tool-baseline.spec
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  buildToolBaseline,
  countBaselineTools,
  diffToolChanges,
  isToolListCurrent,
  loadToolBaseline,
  parseToolBaseline,
  saveToolBaseline,
  toolBaselinePath,
  type ToolBaseline,
} from '../src/tool-baseline.ts'
import type { McpServerView, McpToolView } from '../src/wire.ts'

function server(overrides: Partial<McpServerView> = {}): McpServerView {
  return {
    serverName: 'demo',
    entryId: 'mcp-demo',
    transport: 'streamable-http',
    target: 'http://localhost:3000/mcp',
    enabled: true,
    fiberPhase: 'active',
    configuredNote: null,
    toolCount: 0,
    tools: [],
    phase: 'connected',
    attempt: 0,
    maxAttempts: 0,
    delayMs: null,
    reconnectCount: 0,
    lastError: null,
    connectedAt: null,
    observedAt: null,
    probeState: null,
    probeCheckedAt: null,
    statusSource: 'upstream-event',
    config: null,
    diagnostics: [],
    exitCode: null,
    stderrTail: null,
    ...overrides,
  }
}

function tool(name: string, description = ''): McpToolView {
  return { name, description, hidden: false }
}

function baseline(servers: ToolBaseline['servers'], confirmedAt = 100): ToolBaseline {
  return { version: 1, confirmedAt, servers }
}

describe('toolBaselinePath', () => {
  it('places the baseline below the configured DSH home', () => {
    expect(toolBaselinePath('/tmp/dsh-home')).toBe(join('/tmp/dsh-home', 'mcp-workbench', 'tool-baseline.json'))
  })
})

describe('isToolListCurrent', () => {
  const registered = tool('mcp__demo__t')

  it('trusts live connected or unobserved rows with tools and no failed probe', () => {
    expect(isToolListCurrent(server({ phase: 'connected', tools: [registered] }))).toBe(true)
    expect(isToolListCurrent(server({ phase: 'unknown', probeState: 'reachable', tools: [registered] }))).toBe(true)
    expect(isToolListCurrent(server({ phase: 'unknown', tools: [registered] }))).toBe(true)
    expect(isToolListCurrent(server({ phase: 'connected', probeState: 'reachable', tools: [registered] }))).toBe(true)
  })

  it('rejects a failed probe even when the upstream phase says connected', () => {
    expect(isToolListCurrent(server({ phase: 'connected', probeState: 'unreachable', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'unknown', probeState: 'unreachable', tools: [registered] }))).toBe(false)
  })

  it('rejects rows that are disabled, not active, not live, or have no registered tools', () => {
    expect(isToolListCurrent(server({ enabled: false, tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ fiberPhase: 'failed', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ fiberPhase: 'loading', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'connecting', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'waiting', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'exhausted', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'disposed', tools: [registered] }))).toBe(false)
    // A reachable probe must not override a known non-connected upstream phase.
    expect(isToolListCurrent(server({ phase: 'waiting', probeState: 'reachable', tools: [registered] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'exhausted', probeState: 'reachable', tools: [registered] }))).toBe(false)
    // An empty registry is never authoritative: it may be a restart/sync gap.
    expect(isToolListCurrent(server({ phase: 'connected', tools: [] }))).toBe(false)
    expect(isToolListCurrent(server({ phase: 'unknown', probeState: 'reachable', tools: [] }))).toBe(false)
  })
})

describe('diffToolChanges', () => {
  it('reports no changes until a baseline exists', () => {
    const current = server({ tools: [tool('mcp__demo__a', 'A')] })
    expect(diffToolChanges([current], null)).toEqual({ baselineConfirmedAt: null, added: [], removed: [] })
  })

  it('reports additions and removals against the saved baseline', () => {
    const saved = baseline({
      demo: [
        { name: 'mcp__demo__a', description: 'old A' },
        { name: 'mcp__demo__b', description: 'B' },
      ],
    }, 1234)
    const current = server({
      tools: [tool('mcp__demo__b', 'B'), tool('mcp__demo__c', 'C')],
    })
    expect(diffToolChanges([current], saved)).toEqual({
      baselineConfirmedAt: 1234,
      added: [{ serverName: 'demo', name: 'mcp__demo__c', description: 'C' }],
      removed: [{ serverName: 'demo', name: 'mcp__demo__a', description: 'old A' }],
    })
  })

  it('treats every tool of a newly configured server as added', () => {
    const saved = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const fresh = server({ serverName: 'fresh', tools: [tool('mcp__fresh__x', 'X')] })
    expect(diffToolChanges([fresh], saved).added).toEqual([
      { serverName: 'fresh', name: 'mcp__fresh__x', description: 'X' },
    ])
  })

  it('ignores removals for unreachable or disabled rows and rows absent from the snapshot', () => {
    const saved = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }], gone: [{ name: 'mcp__gone__t', description: 'T' }] })
    const unreachable = server({ phase: 'waiting', tools: [] })
    expect(diffToolChanges([unreachable], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
    const disabled = server({ enabled: false, tools: [] })
    expect(diffToolChanges([disabled], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
    // `gone` is no longer in the snapshot: its tools are not reported as removals.
    const live = server({ tools: [tool('mcp__demo__a', 'A')] })
    expect(diffToolChanges([live], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
  })

  it('does not treat an empty registry during a restart or sync gap as a real removal', () => {
    const saved = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const connectedEmpty = server({ phase: 'connected', tools: [] })
    expect(diffToolChanges([connectedEmpty], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
    const probeEmpty = server({ phase: 'unknown', probeState: 'reachable', tools: [] })
    expect(diffToolChanges([probeEmpty], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
    const loading = server({ fiberPhase: 'loading', tools: [] })
    expect(diffToolChanges([loading], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
  })

  it('ignores a reachable probe while upstream reports a non-connected phase', () => {
    const saved = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const waiting = server({ phase: 'waiting', probeState: 'reachable', tools: [tool('mcp__demo__b', 'B')] })
    expect(diffToolChanges([waiting], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
    const exhausted = server({ phase: 'exhausted', probeState: 'reachable', tools: [] })
    expect(diffToolChanges([exhausted], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
  })

  it('ignores changes while a failed probe blocks an otherwise connected row', () => {
    const saved = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const failedProbe = server({
      phase: 'connected',
      probeState: 'unreachable',
      tools: [tool('mcp__demo__b', 'B')],
    })
    expect(diffToolChanges([failedProbe], saved)).toEqual({ baselineConfirmedAt: 100, added: [], removed: [] })
  })

  it('sorts changes by server and tool name', () => {
    const saved = baseline({ zeta: [], alpha: [] })
    const servers = [
      server({ serverName: 'zeta', tools: [tool('mcp__zeta__b'), tool('mcp__zeta__a')] }),
      server({ serverName: 'alpha', tools: [tool('mcp__alpha__z')] }),
    ]
    expect(diffToolChanges(servers, saved).added.map(change => change.name)).toEqual([
      'mcp__alpha__z',
      'mcp__zeta__a',
      'mcp__zeta__b',
    ])
  })
})

describe('buildToolBaseline', () => {
  it('records authoritative tools on the first baseline and omits empty or not-yet-authoritative rows', () => {
    const servers = [
      server({ serverName: 'demo', tools: [tool('mcp__demo__b', 'B'), tool('mcp__demo__a', 'A')] }),
      server({ serverName: 'empty', tools: [] }),
      server({ serverName: 'down', phase: 'exhausted', tools: [tool('mcp__down__x', 'X')] }),
      server({ serverName: 'disabled', enabled: false, tools: [tool('mcp__disabled__y', 'Y')] }),
    ]
    const next = buildToolBaseline(servers, null, 500)
    expect(next).toEqual({
      version: 1,
      confirmedAt: 500,
      servers: {
        demo: [
          { name: 'mcp__demo__a', description: 'A' },
          { name: 'mcp__demo__b', description: 'B' },
        ],
      },
    })
  })

  it('replaces authoritative rows and drops tools that disappeared', () => {
    const previous = baseline({
      demo: [
        { name: 'mcp__demo__a', description: 'A' },
        { name: 'mcp__demo__b', description: 'B' },
      ],
    })
    const next = buildToolBaseline(
      [server({ tools: [tool('mcp__demo__b', 'B2'), tool('mcp__demo__c', 'C')] })],
      previous,
      600,
    )
    expect(next.servers.demo).toEqual([
      { name: 'mcp__demo__b', description: 'B2' },
      { name: 'mcp__demo__c', description: 'C' },
    ])
    expect(next.confirmedAt).toBe(600)
  })

  it('keeps the previous entry unchanged for a row that is not authoritative right now', () => {
    const previous = baseline({
      demo: [
        { name: 'mcp__demo__a', description: 'A' },
        { name: 'mcp__demo__b', description: 'B' },
      ],
    })
    // Unreachable: neither the stale `c` registration nor the absent `a` may
    // rewrite what the user last confirmed on a live connection.
    const next = buildToolBaseline(
      [server({ phase: 'waiting', tools: [tool('mcp__demo__b', 'B2'), tool('mcp__demo__c', 'C')] })],
      previous,
      700,
    )
    expect(next.servers.demo).toEqual([
      { name: 'mcp__demo__a', description: 'A' },
      { name: 'mcp__demo__b', description: 'B' },
    ])
  })

  it('keeps the previous list when a connected row reports no tools (conservative removal rule)', () => {
    const previous = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const next = buildToolBaseline([server({ phase: 'connected', tools: [] })], previous, 750)
    expect(next.servers.demo).toEqual([{ name: 'mcp__demo__a', description: 'A' }])
  })

  it('keeps the previous list when a failed probe blocks an otherwise connected row', () => {
    const previous = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] })
    const next = buildToolBaseline(
      [server({ phase: 'connected', probeState: 'unreachable', tools: [tool('mcp__demo__b', 'B')] })],
      previous,
      760,
    )
    expect(next.servers.demo).toEqual([{ name: 'mcp__demo__a', description: 'A' }])
  })

  it('drops rows that are no longer configured and counts the captured tools', () => {
    const previous = baseline({
      demo: [{ name: 'mcp__demo__a', description: 'A' }],
      removedServer: [{ name: 'mcp__removedServer__t', description: 'T' }],
    })
    const next = buildToolBaseline([server({ tools: [tool('mcp__demo__a', 'A')] })], previous, 800)
    expect(Object.keys(next.servers)).toEqual(['demo'])
    expect(countBaselineTools(next)).toBe(1)
  })

  it('keeps a legal __proto__ server name as ordinary baseline data', () => {
    const before = server({
      serverName: '__proto__',
      tools: [tool('mcp____proto____x', 'X'), tool('mcp____proto____y', 'Y')],
    })
    const built = buildToolBaseline([before], null, 100)
    expect(built.servers['__proto__']).toEqual([
      { name: 'mcp____proto____x', description: 'X' },
      { name: 'mcp____proto____y', description: 'Y' },
    ])
    const parsed = parseToolBaseline(JSON.parse(JSON.stringify(built)))
    const after = diffToolChanges(
      [server({ serverName: '__proto__', tools: [tool('mcp____proto____y', 'Y')] })],
      parsed,
    )
    expect(after.removed).toEqual([{ serverName: '__proto__', name: 'mcp____proto____x', description: 'X' }])
    expect((Object.prototype as Record<string, unknown>)['mcp____proto____x']).toBeUndefined()
  })
})

describe('tool baseline store', () => {
  it('returns null when the file does not exist, and round-trips a saved baseline', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-baseline-'))
    const file = join(dir, 'tool-baseline.json')
    try {
      await expect(loadToolBaseline(file)).resolves.toBeNull()
      const value = baseline({ demo: [{ name: 'mcp__demo__a', description: 'A' }] }, 42)
      await saveToolBaseline(file, value)
      await expect(loadToolBaseline(file)).resolves.toEqual(value)
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(value)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects malformed JSON and malformed shapes instead of silently resetting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-baseline-'))
    const file = join(dir, 'tool-baseline.json')
    try {
      await writeFile(file, '{')
      await expect(loadToolBaseline(file)).rejects.toThrow('invalid JSON')
      await writeFile(file, JSON.stringify({ version: 1, confirmedAt: 1, servers: { demo: [{ name: '', description: 'x' }] } }))
      await expect(loadToolBaseline(file)).rejects.toThrow('invalid tool entry')
      expect(() => parseToolBaseline({ version: 2, confirmedAt: 1, servers: {} })).toThrow('unsupported shape')
      expect(() => parseToolBaseline({
        version: 1,
        confirmedAt: 1,
        servers: { demo: [{ name: 'mcp__demo__a', description: '' }, { name: 'mcp__demo__a', description: '' }] },
      })).toThrow('duplicate tool')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

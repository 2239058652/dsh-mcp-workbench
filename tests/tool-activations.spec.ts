/**
 * Activation-time store tests: first-activation semantics, persistence, and
 * malformed-file rejection.
 *
 * @module dsh-mcp-workbench/test/tool-activations.spec
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  activationOf,
  emptyToolActivations,
  loadToolActivations,
  parseToolActivations,
  recordActiveTools,
  saveToolActivations,
  toolActivationsPath,
} from '../src/tool-activations.ts'

describe('toolActivationsPath', () => {
  it('places the record below the configured DSH home', () => {
    expect(toolActivationsPath('/tmp/dsh-home'))
      .toBe(join('/tmp/dsh-home', 'mcp-workbench', 'tool-activations.json'))
  })
})

describe('recordActiveTools', () => {
  it('records a first activation time and never rewrites it later', () => {
    const first = recordActiveTools(emptyToolActivations(), [
      { serverName: 'demo', name: 'mcp__demo__a' },
    ], 1000)
    expect(first.changed).toBe(true)
    expect(activationOf(first.activations, 'demo', 'mcp__demo__a')).toBe(1000)

    const again = recordActiveTools(first.activations, [
      { serverName: 'demo', name: 'mcp__demo__a' },
      { serverName: 'demo', name: 'mcp__demo__b' },
    ], 2000)
    expect(again.changed).toBe(true)
    expect(activationOf(again.activations, 'demo', 'mcp__demo__a')).toBe(1000)
    expect(activationOf(again.activations, 'demo', 'mcp__demo__b')).toBe(2000)

    const unchanged = recordActiveTools(again.activations, [
      { serverName: 'demo', name: 'mcp__demo__a' },
      { serverName: 'demo', name: 'mcp__demo__b' },
    ], 3000)
    expect(unchanged.changed).toBe(false)
    expect(unchanged.activations).toBe(again.activations)
  })

  it('keeps timestamps for tools that are no longer active', () => {
    const recorded = recordActiveTools(emptyToolActivations(), [
      { serverName: 'demo', name: 'mcp__demo__a' },
    ], 1000).activations
    const next = recordActiveTools(recorded, [], 2000)
    expect(next.changed).toBe(false)
    expect(activationOf(next.activations, 'demo', 'mcp__demo__a')).toBe(1000)
  })

  it('keeps a legal __proto__ server name as an ordinary key', () => {
    const recorded = recordActiveTools(emptyToolActivations(), [
      { serverName: '__proto__', name: 'mcp____proto____x' },
    ], 123)
    expect(recorded.changed).toBe(true)
    expect(activationOf(recorded.activations, '__proto__', 'mcp____proto____x')).toBe(123)
    expect((Object.prototype as Record<string, unknown>)['mcp____proto____x']).toBeUndefined()
    const parsed = parseToolActivations(JSON.parse(JSON.stringify(recorded.activations)))
    expect(activationOf(parsed, '__proto__', 'mcp____proto____x')).toBe(123)
    expect((Object.prototype as Record<string, unknown>)['mcp____proto____x']).toBeUndefined()
  })
})

describe('activation store', () => {
  it('returns an empty record when missing and round-trips a saved record', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-activations-'))
    const file = join(dir, 'tool-activations.json')
    try {
      await expect(loadToolActivations(file)).resolves.toEqual(emptyToolActivations())
      const value = {
        version: 1 as const,
        activations: { demo: { mcp__demo__a: 1000, mcp__demo__b: 2000 } },
      }
      await saveToolActivations(file, value)
      await expect(loadToolActivations(file)).resolves.toEqual(value)
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(value)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects malformed JSON and malformed shapes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-activations-'))
    const file = join(dir, 'tool-activations.json')
    try {
      await writeFile(file, '{')
      await expect(loadToolActivations(file)).rejects.toThrow('invalid JSON')
      expect(() => parseToolActivations({ version: 2, activations: {} })).toThrow('unsupported shape')
      expect(() => parseToolActivations({ version: 1, activations: { demo: { tool: -1 } } }))
        .toThrow('invalid activation time')
      expect(() => parseToolActivations({ version: 1, activations: { demo: { tool: 1.5 } } }))
        .toThrow('invalid activation time')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

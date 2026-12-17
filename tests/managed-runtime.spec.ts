import { mkdtemp, readdir, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { ManagedMcpRuntime } from '../src/managed-runtime.ts'
import { ManagedServerStore } from '../src/managed-store.ts'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-runtime-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    try { for (const name of await readdir(dir)) await unlink(join(dir, name)); await rmdir(dir) } catch { /* cleanup */ }
  }
})

function harness() {
  const active = new Map<string, number>()
  const host = {
    validate: (value: Record<string, unknown>) => ({ ...value, expandTemplates: true }),
    mount: (config: Record<string, unknown>) => {
      const name = String(config['serverName'])
      active.set(name, (active.get(name) ?? 0) + 1)
      return {
        ready: config['command'] === 'bad'
          ? Promise.reject(new Error('mount failed'))
          : Promise.resolve({ current: () => ({ state: 'connected', toolCount: 0 }), onChange: () => () => {} }),
        dispose: async () => { active.set(name, Math.max(0, (active.get(name) ?? 1) - 1)) },
      }
    },
    probe: async () => ({ ok: true, toolNames: [], durationMs: 1 }),
  }
  const ctx = { get: (key: string) => key === 'mcpClientHost' ? host : undefined } as unknown as Context
  return { ctx, active }
}

describe('ManagedMcpRuntime', () => {
  it('mounts through official host and truly removes a row and its instance', async () => {
    const { ctx, active } = harness()
    const runtime = new ManagedMcpRuntime(ctx, new ManagedServerStore(join(await tempDir(), 'servers.json')))
    await runtime.start()
    await runtime.add({ id: 'alpha', config: { serverName: 'alpha', transport: 'stdio', command: 'node' }, credentials: {} })
    expect(active.get('alpha')).toBe(1)
    await runtime.remove('alpha')
    expect(active.get('alpha')).toBe(0)
    expect(runtime.list()).toEqual([])
  })

  it('serializes concurrent additions and rejects duplicate server namespaces', async () => {
    const { ctx, active } = harness()
    const runtime = new ManagedMcpRuntime(ctx, new ManagedServerStore(join(await tempDir(), 'servers.json')))
    await runtime.start()
    const row = (id: string) => ({ id, config: { serverName: 'same', transport: 'stdio', command: 'node' }, credentials: {} })
    const results = await Promise.allSettled([runtime.add(row('one')), runtime.add(row('two'))])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(active.get('same')).toBe(1)
    await runtime.dispose()
  })

  it('persists enable/disable and does not mount disabled records at startup', async () => {
    const { ctx, active } = harness()
    const store = new ManagedServerStore(join(await tempDir(), 'servers.json'))
    const runtime = new ManagedMcpRuntime(ctx, store)
    await runtime.start()
    const row = { id: 'alpha', config: { serverName: 'alpha', transport: 'stdio', command: 'node' }, credentials: {} }
    await runtime.add(row)
    await runtime.setEnabled('alpha', false)
    expect(active.get('alpha')).toBe(0)
    expect(runtime.list()[0]?.enabled).toBe(false)
    expect(runtime.status('alpha')).toEqual({ state: 'disabled' })
    await runtime.setEnabled('alpha', true)
    expect(active.get('alpha')).toBe(1)
    expect(runtime.list()[0]?.enabled).toBe(true)
    await runtime.dispose()

    await store.replace('alpha', { ...row, enabled: false })
    const restarted = new ManagedMcpRuntime(ctx, store)
    await restarted.start()
    expect(active.get('alpha')).toBe(0)
    expect(restarted.status('alpha')).toEqual({ state: 'disabled' })
    await restarted.dispose()
  })

  it('keeps the previous row after an edit mount fails and restores its instance', async () => {
    const { ctx, active } = harness()
    const store = new ManagedServerStore(join(await tempDir(), 'servers.json'))
    const runtime = new ManagedMcpRuntime(ctx, store)
    await runtime.start()
    const initial = { id: 'alpha', config: { serverName: 'alpha', transport: 'stdio', command: 'node' }, credentials: {} }
    await runtime.add(initial)
    await expect(runtime.edit('alpha', { ...initial, config: { ...initial.config, command: 'bad' } })).rejects.toThrow()
    expect((await store.list())[0]?.config).toEqual(initial.config)
    expect(active.get('alpha')).toBe(1)
  })
})

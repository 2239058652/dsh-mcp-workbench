import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { ManagedServerStore, managedServersPath } from '../src/managed-store.ts'
import { managedCredentialRef } from '../src/managed-secrets.ts'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mcp-workbench-managed-'))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    try {
      for (const name of await readdir(dir)) await unlink(join(dir, name))
      await rmdir(dir)
    } catch {
      // Best-effort cleanup only.
    }
  }
})

describe('ManagedServerStore', () => {
  it('stores rows independently, replaces and really removes them', async () => {
    const file = join(await tempDir(), 'servers.json')
    const store = new ManagedServerStore(file)
    const first = { id: 'alpha', config: { serverName: 'alpha' }, credentials: { Authorization: 'MCPWB_ALPHA_AUTH' } }
    await store.insert(first)
    expect(await store.list()).toEqual([first])
    await store.replace('alpha', { ...first, config: { serverName: 'alpha', url: 'https://example.test/mcp' } })
    expect((await store.list())[0]?.config['url']).toBe('https://example.test/mcp')
    expect(await store.remove('alpha')).toEqual({ ...first, config: { serverName: 'alpha', url: 'https://example.test/mcp' } })
    expect(await store.list()).toEqual([])
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, servers: [] })
  })

  it('does not overwrite a malformed store', async () => {
    const file = join(await tempDir(), 'servers.json')
    await writeFile(file, '{broken', 'utf8')
    const store = new ManagedServerStore(file)
    await expect(store.insert({ id: 'alpha', config: {}, credentials: {} })).rejects.toThrow('invalid JSON')
    expect(await readFile(file, 'utf8')).toBe('{broken')
  })

  it('rejects duplicate ids and missing removals', async () => {
    const store = new ManagedServerStore(join(await tempDir(), 'servers.json'))
    const row = { id: 'alpha', config: {}, credentials: {} }
    await store.insert(row)
    await expect(store.insert(row)).rejects.toThrow('already exists')
    await expect(store.remove('missing')).rejects.toThrow('not found')
    expect(await store.list()).toEqual([row])
  })

  it('uses a plugin-owned DSH_HOME subdirectory', () => {
    expect(managedServersPath('C:/dsh-home')).toBe(join('C:/dsh-home', 'mcp-workbench', 'servers.json'))
  })

  it('persists owned CredentialRefs and a pending cleanup marker without changing legacy records', async () => {
    const store = new ManagedServerStore(join(await tempDir(), 'servers.json'))
    const owned = managedCredentialRef()
    const row = {
      id: 'alpha', config: {}, credentials: { 'env:TOKEN': owned },
      enabled: false, ownedCredentials: [owned], credentialCleanupPending: true,
    }
    await store.insert(row)
    expect(await store.list()).toEqual([row])
  })

  it('can create valid DSH credential identifiers independently of hyphenated server names', () => {
    expect(managedCredentialRef()).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/u)
  })
})

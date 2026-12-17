import { describe, expect, it } from 'vitest'
import { cleanupManagedSecrets, protectManagedSecrets } from '../src/managed-secrets.ts'

function context(credentials: { set: (ref: unknown, value: string) => Promise<void>; unset: (ref: unknown) => Promise<void> }) {
  return { get: (key: string) => key === 'credentials' ? credentials : undefined }
}

describe('managed MCP credential ownership', () => {
  it('records only newly generated CredentialRefs as owned', async () => {
    const set: Array<{ ref: unknown; value: string }> = []
    const credentials = {
      set: async (key: unknown, value: string) => { set.push({ ref: key, value }) },
      unset: async () => {},
    }
    const record = await protectManagedSecrets(context(credentials), 'alpha', {
      serverName: 'alpha',
      env: { API_KEY: 'secret-value' },
      headers: { Authorization: '${credential:SHARED_AUTH}' },
    })
    expect(set).toHaveLength(1)
    expect(record.ownedCredentials).toEqual([set[0]!.ref])
    expect(String(set[0]!.ref)).toMatch(/^MCP_WORKBENCH_[A-F0-9]{32}$/u)
    expect(record.config).not.toMatchObject({ env: { API_KEY: 'secret-value' } })
    expect(record.credentials).toMatchObject({ 'headers:Authorization': 'SHARED_AUTH' })
  })

  it('retains ownership only for existing owned refs still present in the config', async () => {
    const record = await protectManagedSecrets(context({ set: async () => {}, unset: async () => {} }), 'alpha', {
      serverName: 'alpha',
      env: { API_KEY: '${credential:MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA}' },
      headers: { Authorization: '${credential:SHARED_AUTH}' },
    }, ['MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])
    expect(record.ownedCredentials).toEqual(['MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])
    expect(record.credentials).toMatchObject({
      'env:API_KEY': 'MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'headers:Authorization': 'SHARED_AUTH',
    })
  })

  it('rolls back previously generated refs when protecting a later secret fails', async () => {
    const setRefs: string[] = []
    const unsetRefs: string[] = []
    const credentials = {
      set: async (key: unknown) => {
        setRefs.push(String(key))
        if (setRefs.length === 2) throw new Error('store write failed')
      },
      unset: async (key: unknown) => { unsetRefs.push(String(key)) },
    }
    await expect(protectManagedSecrets(context(credentials), 'alpha', {
      serverName: 'alpha', env: { FIRST: 'one', SECOND: 'two' },
    })).rejects.toThrow('store write failed')
    expect(unsetRefs).toEqual(setRefs)
  })

  it('unsets only explicitly-owned valid Workbench refs', async () => {
    const unsetRefs: string[] = []
    await cleanupManagedSecrets(context({
      set: async () => {},
      unset: async key => { unsetRefs.push(String(key)) },
    }), [
      'MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      'SHARED_AUTH',
      'MCP_WORKBENCH_not-a-generated-id',
      'MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    ])
    expect(unsetRefs).toEqual(['MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])
  })

  it('surfaces cleanup failures so the caller can retain retry state', async () => {
    await expect(cleanupManagedSecrets(context({
      set: async () => {},
      unset: async () => { throw new Error('credential store unavailable') },
    }), ['MCP_WORKBENCH_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'])).rejects.toThrow(/could not be removed/u)
  })
})

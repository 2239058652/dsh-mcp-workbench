/**
 * Draft connection tests: an editor draft is probed through the official MCP
 * host without saving/mounting it, with kept secrets merged for edit mode and
 * all diagnostic text sanitized.
 *
 * @module dsh-mcp-workbench/test/test-connection.spec
 */

import { describe, expect, it } from 'vitest'
import { mountHarness } from './harness.ts'

const HTTP_CONFIG = {
  serverName: 'demo',
  transport: 'streamable-http',
  url: 'http://localhost:3000/mcp',
}

/** Mount a harness whose official host probe is a controllable spy. */
async function mountWithProbe(initialProbe: (config: unknown) => Promise<unknown>) {
  const probeCalls: unknown[] = []
  let probeImpl = initialProbe
  const harness = await mountHarness([], {}, undefined, (ctx) => {
    const host = (ctx as { get(key: string): unknown }).get('mcpClientHost') as { probe: unknown }
    host.probe = (config: unknown) => {
      probeCalls.push(config)
      return probeImpl(config)
    }
  })
  return {
    harness,
    probeCalls,
    setProbe: (next: (config: unknown) => Promise<unknown>) => { probeImpl = next },
  }
}

describe('McpPanelService.testConnection', () => {
  it('probes an add-mode draft with the entered values and never stores it', async () => {
    const { harness, probeCalls } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: ['alpha', 'beta'],
      truncated: true,
      durationMs: 7,
      closeConfirmed: true,
    }))
    const result = await harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      headers: { Authorization: 'Bearer draft-secret' },
    }))
    expect(result).toEqual({ ok: true, durationMs: 7, toolCount: 2, truncated: true, error: null })
    expect(probeCalls).toHaveLength(1)
    expect(probeCalls[0]).toMatchObject({
      serverName: 'demo',
      transport: 'streamable-http',
      url: HTTP_CONFIG.url,
      headers: { Authorization: 'Bearer draft-secret' },
      expandTemplates: true,
    })
    expect(harness.service.status().servers).toEqual([])
  })

  it('returns a sanitized failure for probe failures and thrown errors', async () => {
    const { harness, setProbe } = await mountWithProbe(async () => ({
      ok: false,
      stage: 'connect',
      message: 'HTTP 401 token=SECRET-VALUE',
      durationMs: 3,
      closeConfirmed: true,
    }))
    const failed = await harness.service.testConnection(JSON.stringify(HTTP_CONFIG))
    expect(failed).toMatchObject({ ok: false, durationMs: 3, toolCount: null, truncated: false })
    expect(failed.error).toContain('401')
    expect(failed.error).not.toContain('SECRET-VALUE')

    setProbe(async () => {
      throw new Error('probe exploded token=SECRET-VALUE')
    })
    const thrown = await harness.service.testConnection(JSON.stringify(HTTP_CONFIG))
    expect(thrown).toMatchObject({ ok: false, toolCount: null, truncated: false })
    expect(thrown.error).not.toContain('SECRET-VALUE')
  })

  it('redacts custom header and env literals echoed by the server', async () => {
    const { harness, setProbe } = await mountWithProbe(async () => ({
      ok: false,
      stage: 'connect',
      message: 'HTTP 401 {"userToken":"SECRET-TOKEN-123"} bad\\nvalue',
      durationMs: 2,
      closeConfirmed: true,
    }))
    const result = await harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      headers: { userToken: 'SECRET-TOKEN-123' },
    }))
    expect(result.error).not.toContain('SECRET-TOKEN-123')
    expect(result.error).toContain('***')

    setProbe(async () => {
      throw new Error('Headers.append: "bad\\nvalue" is an invalid header value')
    })
    const invalidHeader = await harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      headers: { 'X-Bad': 'bad\nvalue' },
    }))
    expect(invalidHeader.error).not.toContain('bad\\nvalue')

    // Non-Basic/Bearer schemes and multi-token header values must not leave
    // behind the tail that the pattern sanitizer does not recognize.
    setProbe(async () => ({
      ok: false,
      stage: 'connect',
      message: 'HTTP 401 Authorization: ApiKey SECRET123, X-Auth: Digest response="DIGEST-SECRET", X-Api-Key: SECRET-PART-ONE SECRET-PART-TWO',
      durationMs: 2,
      closeConfirmed: true,
    }))
    const schemes = await harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      headers: {
        Authorization: 'ApiKey SECRET123',
        'X-Auth': 'Digest response="DIGEST-SECRET"',
        'X-Api-Key': 'SECRET-PART-ONE SECRET-PART-TWO',
      },
    }))
    expect(schemes.error).not.toContain('SECRET123')
    expect(schemes.error).not.toContain('DIGEST-SECRET')
    expect(schemes.error).not.toContain('SECRET-PART-ONE')
    expect(schemes.error).not.toContain('SECRET-PART-TWO')
  })

  it('rejects URL credentials before probing, matching the save policy', async () => {
    const { harness, probeCalls } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: [],
      durationMs: 1,
      closeConfirmed: true,
    }))
    await expect(harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      url: 'http://alice:SUPERSECRET@127.0.0.1:1/mcp',
    }))).rejects.toThrow('Credentials in URL')
    await expect(harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      url: 'http://localhost:3000/mcp?token=SECRET',
    }))).rejects.toThrow('Credentials in URL')
    expect(probeCalls).toHaveLength(0)
  })

  it('normalizes a stdio draft for probing', async () => {
    const { harness, probeCalls } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: ['echo'],
      durationMs: 6,
      closeConfirmed: true,
    }))
    const result = await harness.service.testConnection(JSON.stringify({
      serverName: 'cli',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      cwd: '/tmp/work',
      env: { TOKEN: 'literal-value' },
      reconnectEnabled: false,
      reconnectMaxAttempts: 2,
    }))
    expect(result).toMatchObject({ ok: true, toolCount: 1 })
    expect(probeCalls[0]).toMatchObject({
      serverName: 'cli',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      cwd: '/tmp/work',
      env: { TOKEN: 'literal-value' },
      reconnect: { enabled: false, maxAttempts: 2 },
      expandTemplates: true,
    })
  })

  it('treats an unconfirmed cleanup as a failure', async () => {
    const { harness } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: ['alpha'],
      durationMs: 4,
      closeConfirmed: false,
    }))
    const result = await harness.service.testConnection(JSON.stringify(HTTP_CONFIG))
    expect(result.ok).toBe(false)
    expect(result.error).toContain('cleanup')
  })

  it('merges kept stored secrets in edit mode without creating new credentials', async () => {
    const { harness, probeCalls } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: ['alpha'],
      durationMs: 5,
      closeConfirmed: true,
    }))
    const values = new Map<string, string>()
    harness.ctx.provide('credentials', {
      set: async (key: unknown, value: string) => { values.set(String(key), value) },
      unset: async (key: unknown) => { values.delete(String(key)) },
    } as never)
    const stored = await harness.service.saveManaged(JSON.stringify({
      ...HTTP_CONFIG,
      headers: { userToken: 'secret-token' },
    }))
    const storedRef = values.keys().next().value as string
    expect(storedRef).toMatch(/^MCP_WORKBENCH_/)
    const credentialsBefore = new Map(values)

    const result = await harness.service.testConnection(JSON.stringify({
      ...HTTP_CONFIG,
      headers: {},
      keepHeaders: ['userToken'],
    }), stored.id)
    expect(result.ok).toBe(true)
    expect(probeCalls).toHaveLength(1)
    const probed = probeCalls[0] as { headers: Record<string, string> }
    expect(probed.headers['userToken']).toBe(`\${credential:${storedRef}}`)
    expect(new Map(values)).toEqual(credentialsBefore)
  })

  it('clears edited optional fields instead of resurrecting stored values', async () => {
    const { harness, probeCalls } = await mountWithProbe(async () => ({
      ok: true,
      toolNames: ['echo'],
      durationMs: 3,
      closeConfirmed: true,
    }))
    const values = new Map<string, string>()
    harness.ctx.provide('credentials', {
      set: async (key: unknown, value: string) => { values.set(String(key), value) },
      unset: async (key: unknown) => { values.delete(String(key)) },
    } as never)
    const stored = await harness.service.saveManaged(JSON.stringify({
      serverName: 'cli',
      transport: 'stdio',
      command: 'node',
      args: ['old-arg'],
      cwd: '/tmp/old',
      toolCallTimeoutMs: 5_000,
      failOnStartupError: true,
      reconnectEnabled: false,
      reconnectMaxAttempts: 3,
    }))
    const result = await harness.service.testConnection(JSON.stringify({
      serverName: 'cli',
      transport: 'stdio',
      command: 'node',
    }), stored.id)
    expect(result.ok).toBe(true)
    const probed = probeCalls[0] as Record<string, unknown>
    expect(probed).toMatchObject({ serverName: 'cli', transport: 'stdio', command: 'node', args: [], env: {} })
    expect(probed).not.toHaveProperty('cwd')
    expect(probed).not.toHaveProperty('toolCallTimeoutMs')
    expect(probed).not.toHaveProperty('failOnStartupError')
    expect(probed).not.toHaveProperty('reconnect')
  })

  it('rejects malformed and incomplete drafts loudly', async () => {
    const { harness } = await mountWithProbe(async () => ({ ok: true, toolNames: [], durationMs: 1, closeConfirmed: true }))
    await expect(harness.service.testConnection('{')).rejects.toThrow('valid JSON')
    await expect(harness.service.testConnection(JSON.stringify({
      serverName: 'demo',
      transport: 'streamable-http',
    }))).rejects.toThrow('URL')
    await expect(harness.service.testConnection(JSON.stringify(HTTP_CONFIG), 'missing')).rejects.toThrow('not found')
  })
})

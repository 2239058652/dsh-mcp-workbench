// @vitest-environment jsdom
/**
 * Client registration wiring tests: the browser half mounts the exact Remote
 * contribution the host typert manifest carries, registers the left-sidebar
 * entry plus its `main` panel (same id/key), unwraps RemoteResult envelopes,
 * and installs its scoped stylesheet. Pure registration behavior — no
 * component rendering.
 *
 * @module dsh-mcp-workbench/test/client-registration.spec
 */

import { describe, expect, it, vi } from 'vitest'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { apply, NS, PANEL_ID } from '../src/client/index.ts'
import { MCP_PANEL_REMOTE } from '../src/client/remote.ts'
import { TYPERT } from '../src/typert.host.ts'

/** Fake client root recording every registration the plugin makes. */
function makeCtx(
  remoteStatus: () => Promise<unknown>,
  remoteProbe: (name: string) => Promise<unknown> = async () => ({ ok: true, value: { jobId: 'mcp-probe-1', note: 'x' } }),
  remoteMarkToolsRead: () => Promise<unknown> = async () => ({ ok: true, value: { confirmedAt: 42, toolCount: 3 } }),
  remoteTestConnection: (serverJson: string, existingId?: string) => Promise<unknown> = async () => ({
    ok: true,
    value: { ok: true, durationMs: 5, toolCount: 2, truncated: false, error: null },
  }),
) {
  const registered: Array<{ options: Record<string, unknown>; component: unknown }> = []
  const mounted: unknown[] = []
  const slots = {
    inject: vi.fn((_name: string, register: () => void) => { register() }),
    register: vi.fn((options: Record<string, unknown>, component: unknown) => {
      registered.push({ options, component })
      return () => undefined
    }),
  }
  const ctx = {
    locale: {
      register: vi.fn(() => () => undefined),
      bind: vi.fn(() => (key: string) => key),
    },
    remote: {
      $mount: vi.fn(async (contribution: unknown) => {
        mounted.push(contribution)
        return () => undefined
      }),
      mcpWorkbench: {
        status: remoteStatus,
        markToolsRead: remoteMarkToolsRead,
        testConnection: remoteTestConnection,
        probe: remoteProbe,
      },
    },
    slots,
    inject: vi.fn((_deps: string[], callback: (scope: unknown) => void) => { callback(ctx) }),
    effect: vi.fn((callback: () => unknown) => {
      callback()
      return () => undefined
    }),
    // The client reads the slots registry through this service lookup; the
    // sessions store stays absent here (the call sites degrade to undefined).
    get: vi.fn((name: string) => (name === 'slots' ? slots : undefined)),
  }
  return { ctx: ctx as unknown as ClientContext, registered, mounted }
}

/** The `main` panel registration (it carries the inject face). */
function mainPanel(registered: Array<{ options: Record<string, unknown> }>): Record<string, unknown> {
  const entry = registered.find(row => row['options']['name'] === 'main')
  if (entry === undefined) throw new Error('no main panel registration')
  return entry['options']
}

describe('client apply', () => {
  it('mounts the same descriptor the host typert manifest registers', async () => {
    const { ctx, mounted } = makeCtx(async () => ({ ok: true, value: null }))
    await apply(ctx)
    expect(ctx.remote.$mount).toHaveBeenCalledTimes(1)
    expect(mounted[0]).toBe(MCP_PANEL_REMOTE)
    // The host TYPERT and the client contribution share one canonical
    // descriptor object — the two codecs can never drift.
    expect(MCP_PANEL_REMOTE.descriptors[0]).toBe(TYPERT.invocations[0])
  })

  it('registers the sidebar entry and its main panel under one id', async () => {
    const { ctx, registered } = makeCtx(async () => ({ ok: true, value: null }))
    await apply(ctx)
    expect(ctx.locale.register).toHaveBeenCalledWith(NS, expect.objectContaining({ zh: expect.anything(), en: expect.anything() }))
    expect(registered).toHaveLength(2)
    expect(registered[0]!.options).toMatchObject({
      name: 'sidebar.panellist',
      id: PANEL_ID,
      locale: 'settings.mcpWorkbench',
    })
    expect(typeof registered[0]!.options['label']).toBe('function')
    expect(registered[1]!.options).toMatchObject({ name: 'main', key: PANEL_ID, locale: 'settings.mcpWorkbench' })
    expect(PANEL_ID).toBe('mcp-workbench')
  })

  it('unwraps a successful RemoteResult into the snapshot value', async () => {
    const snapshot = { servers: [], probes: [], observed: false, patchFile: null, refreshIntervalMs: 0 }
    const { ctx, registered } = makeCtx(async () => ({ ok: true, value: snapshot }))
    await apply(ctx)
    const injected = (mainPanel(registered)['inject'] as () => { status: () => Promise<unknown> })()
    await expect(injected.status()).resolves.toBe(snapshot)
  })

  it('surfaces Remote failures as errors without leaking their envelope', async () => {
    const { ctx, registered } = makeCtx(async () => ({
      ok: false,
      error: { code: 'service-unavailable', message: 'host down', details: {} },
    }))
    await apply(ctx)
    const injected = (mainPanel(registered)['inject'] as () => { status: () => Promise<unknown> })()
    await expect(injected.status()).rejects.toThrow('mcpWorkbench.status failed: service-unavailable: host down')
  })

  it('unwraps a successful probe RemoteResult and forwards failures', async () => {
    type ProbeFace = { ok: true; value: { jobId: string; note: string } } | { ok: false; error: { code: string; message: string } }
    const probe = vi.fn(async (_serverName: string): Promise<ProbeFace> => ({ ok: true, value: { jobId: 'mcp-probe-9', note: 'panel-only' } }))
    const { ctx, registered } = makeCtx(async () => ({ ok: true, value: null }), probe)
    await apply(ctx)
    const injected = (mainPanel(registered)['inject'] as () => { probe: (name: string) => Promise<unknown> })()
    await expect(injected.probe('web')).resolves.toEqual({ jobId: 'mcp-probe-9', note: 'panel-only' })
    expect(probe).toHaveBeenCalledWith('web')
    probe.mockResolvedValueOnce({ ok: false, error: { code: 'business', message: 'nope' } })
    await expect(injected.probe('web')).rejects.toThrow('mcpWorkbench.probe failed: business: nope')
  })

  it('unwraps a successful markToolsRead RemoteResult and forwards failures', async () => {
    type AckFace = { ok: true; value: { confirmedAt: number; toolCount: number } } | { ok: false; error: { code: string; message: string } }
    const mark = vi.fn(async (): Promise<AckFace> => ({ ok: true, value: { confirmedAt: 42, toolCount: 3 } }))
    const { ctx, registered } = makeCtx(async () => ({ ok: true, value: null }), undefined, mark)
    await apply(ctx)
    const injected = (mainPanel(registered)['inject'] as () => { markToolsRead: () => Promise<unknown> })()
    await expect(injected.markToolsRead()).resolves.toEqual({ confirmedAt: 42, toolCount: 3 })
    mark.mockResolvedValueOnce({ ok: false, error: { code: 'business', message: 'disk full' } })
    await expect(injected.markToolsRead()).rejects.toThrow('mcpWorkbench.markToolsRead failed: business: disk full')
  })

  it('unwraps a successful testConnection RemoteResult and forwards failures', async () => {
    type ResultFace = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } }
    const testConnection = vi.fn(async (_serverJson: string, _existingId?: string): Promise<ResultFace> => ({
      ok: true,
      value: { ok: true, durationMs: 5, toolCount: 2, truncated: false, error: null },
    }))
    const { ctx, registered } = makeCtx(async () => ({ ok: true, value: null }), undefined, undefined, testConnection)
    await apply(ctx)
    const injected = (mainPanel(registered)['inject'] as () => { testConnection: (json: string, id?: string) => Promise<unknown> })()
    await expect(injected.testConnection('{"draft":1}', 'managed:penpot')).resolves.toEqual({
      ok: true,
      durationMs: 5,
      toolCount: 2,
      truncated: false,
      error: null,
    })
    expect(testConnection).toHaveBeenCalledWith('{"draft":1}', 'managed:penpot')
    testConnection.mockResolvedValueOnce({ ok: false, error: { code: 'business', message: 'probe failed' } })
    await expect(injected.testConnection('{}')).rejects.toThrow('mcpWorkbench.testConnection failed: business: probe failed')
  })

  it('installs the scoped stylesheet once', async () => {
    const { ctx } = makeCtx(async () => ({ ok: true, value: null }))
    await apply(ctx)
    expect(document.querySelector('style[data-dsh-mcp-workbench]')).not.toBeNull()
  })
})

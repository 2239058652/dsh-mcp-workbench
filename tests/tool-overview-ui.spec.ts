// @vitest-environment jsdom
/**
 * UI behavior for the tool overview: first open records a baseline, the modal
 * lists current tools, and added/removed entries show up with their badges.
 *
 * @module dsh-mcp-workbench/test/tool-overview-ui.spec
 */

import { createElement } from 'react'
import { act } from 'react'
// @ts-expect-error -- @types/react-dom is not a devDependency; react-dom itself is.
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpPanelTab, type McpPanelTabInjected, type McpPanelTabProps } from '../src/client/McpPanelTab.tsx'
import { zh } from '../src/client/locales.ts'
import type { McpPanelSnapshot, McpServerView } from '../src/wire.ts'

const dictionary: Record<string, string> = zh

/** Tiny locale binder: same placeholder convention the real locale uses. */
function t(key: keyof typeof zh, params?: Record<string, string>): string {
  let text = dictionary[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replace(`{${name}}`, value)
  }
  return text
}

function server(overrides: Partial<McpServerView> = {}): McpServerView {
  return {
    serverName: 'demo',
    entryId: 'mcp-demo',
    transport: 'stdio',
    target: 'node server.js',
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

function snapshot(overrides: Partial<McpPanelSnapshot> = {}): McpPanelSnapshot {
  return {
    observed: true,
    patchFile: null,
    refreshIntervalMs: 0,
    servers: [],
    toolChanges: { baselineConfirmedAt: null, added: [], removed: [] },
    toolActivations: {},
    probes: [],
    capabilities: { resources: { available: false }, prompts: { available: false } },
    trial: { enabled: true, timeoutMs: 120_000, maxResultChars: 60_000 },
    writeEnabled: true,
    catalog: [],
    ...overrides,
  }
}

let root: Root | null = null
let container: HTMLDivElement | null = null

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(async () => {
  if (root !== null) {
    await act(async () => { root?.unmount() })
    root = null
  }
  container?.remove()
  container = null
  document.body.innerHTML = ''
})

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0))
  })
}

async function renderTab(injected: Partial<McpPanelTabInjected>): Promise<HTMLDivElement> {
  const props = {
    t,
    status: injected.status ?? (async () => snapshot()),
    markToolsRead: injected.markToolsRead ?? (async () => ({ confirmedAt: 1, toolCount: 0 })),
    probe: injected.probe ?? (async () => ({ jobId: 'mcp-probe-1', note: 'panel-only' })),
    previewPatch: injected.previewPatch ?? (async () => ({ fragment: '', file: null, ops: 1 })),
    writePatch: injected.writePatch ?? (async () => {
      throw new Error('unused')
    }),
    callTool: injected.callTool ?? (async () => {
      throw new Error('unused')
    }),
    reloadServer: injected.reloadServer ?? (async serverName => ({ serverName, entryId: '', note: '' })),
    setToolHidden: injected.setToolHidden ?? (async (serverName, toolName, hidden) => ({ serverName, toolName, hidden, note: '' })),
    saveManaged: injected.saveManaged ?? (async () => ({ id: '', serverName: '' })),
    removeManaged: injected.removeManaged ?? (async () => true),
    setManagedEnabled: injected.setManagedEnabled ?? (async () => true),
  } as unknown as McpPanelTabProps
  root = createRoot(container!)
  await act(async () => { root?.render(createElement(McpPanelTab, props)) })
  await flush()
  return container!
}

function buttonByText(view: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(view.querySelectorAll('button')).find(item => item.textContent?.includes(text))
  if (button === undefined) throw new Error(`button not found: ${text}`)
  return button
}

describe('tool overview UI', () => {
  it('records the first baseline automatically when the overview opens', async () => {
    let current = snapshot({
      servers: [server({
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: false }],
      })],
      toolActivations: { demo: { mcp__demo__alpha: 1_700_000_000_000 } },
    })
    const markToolsRead = vi.fn(async () => {
      current = {
        ...current,
        toolChanges: { baselineConfirmedAt: 1_700_000_000_000, added: [], removed: [] },
      }
      return { confirmedAt: 1_700_000_000_000, toolCount: 1 }
    })
    const view = await renderTab({ status: async () => current, markToolsRead })

    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()
    await flush()

    expect(markToolsRead).toHaveBeenCalledTimes(1)
    const dialog = view.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    expect(dialog?.textContent).toContain(zh.currentTools)
    expect(dialog?.textContent).toContain('mcp__demo__alpha')
    expect(dialog?.textContent).toContain(zh.toolActivatedAt.replace('{time}', ''))
    expect(dialog?.textContent).toContain('当前激活 1 个工具')
    expect(dialog?.textContent).toContain('激活工具没有变化')
    expect(buttonByText(dialog as HTMLElement, zh.cancel)).toBeTruthy()
    expect(buttonByText(dialog as HTMLElement, zh.markToolsRead)).toBeTruthy()
  })

  it('shows pending additions/removals and the header counts', async () => {
    const current = snapshot({
      servers: [server({
        toolCount: 2,
        tools: [
          { name: 'mcp__demo__alpha', description: 'Alpha', hidden: true },
          { name: 'mcp__demo__beta', description: 'Beta', hidden: false },
        ],
      })],
      toolChanges: {
        baselineConfirmedAt: 1_700_000_000_000,
        added: [{ serverName: 'demo', name: 'mcp__demo__beta', description: 'Beta' }],
        removed: [{ serverName: 'demo', name: 'mcp__demo__gamma', description: 'Gamma' }],
      },
      toolActivations: {
        demo: {
          mcp__demo__alpha: 1_700_000_000_000,
          mcp__demo__beta: 1_700_000_000_500,
          mcp__demo__gamma: 1_700_000_000_200,
        },
      },
    })
    const view = await renderTab({ status: async () => current })
    const trigger = buttonByText(view, zh.toolOverview)
    expect(trigger.textContent).toContain('+1')
    expect(trigger.textContent).toContain('-1')

    await act(async () => { trigger.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()

    const dialog = view.querySelector('[role="dialog"]')
    expect(dialog).not.toBeNull()
    const text = dialog?.textContent ?? ''
    expect(text).toContain(zh.toolChangesTitle)
    expect(text).toContain(zh.toolAdded)
    expect(text).toContain(zh.toolRemoved)
    expect(text).toContain('mcp__demo__beta')
    expect(text).toContain('mcp__demo__gamma')
    expect(text).not.toContain('mcp__demo__alpha')
    expect(text).toContain('当前激活 1 个工具')
    expect(text).toContain('1 个工具已隐藏')
    expect(text).toContain('新增激活 1 个')
    expect(text).toContain('移除 1 个')
  })

  it('does not show or count a hidden added tool as an active change', async () => {
    const current = snapshot({
      servers: [server({
        toolCount: 2,
        tools: [
          { name: 'mcp__demo__alpha', description: 'Alpha', hidden: false },
          { name: 'mcp__demo__hidden', description: 'Hidden', hidden: true },
        ],
      })],
      toolChanges: {
        baselineConfirmedAt: 1_700_000_000_000,
        added: [{ serverName: 'demo', name: 'mcp__demo__hidden', description: 'Hidden' }],
        removed: [],
      },
      toolActivations: {
        demo: {
          mcp__demo__alpha: 1_700_000_000_500,
          mcp__demo__hidden: 1_700_000_000_400,
        },
      },
    })
    const view = await renderTab({ status: async () => current })
    const trigger = buttonByText(view, zh.toolOverview)
    expect(trigger.textContent).not.toContain('+1')
    expect(trigger.textContent).not.toContain('-1')
    await act(async () => { trigger.click() })
    await flush()
    const text = view.querySelector('[role="dialog"]')?.textContent ?? ''
    expect(text).toContain('mcp__demo__alpha')
    expect(text).not.toContain('mcp__demo__hidden')
    expect(text).not.toContain(zh.toolChangesTitle)
  })

  it('toggles tool visibility from the overview checkbox', async () => {
    let current = snapshot({
      servers: [server({
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: false }],
      })],
      toolActivations: { demo: { mcp__demo__alpha: 1_700_000_000_000 } },
    })
    const setToolHidden = vi.fn(async (serverName: string, toolName: string, hidden: boolean) => {
      current = {
        ...current,
        servers: current.servers.map(row => row.serverName === serverName
          ? { ...row, tools: row.tools.map(tool => tool.name === `mcp__${serverName}__${toolName}` ? { ...tool, hidden } : tool) }
          : row),
      }
      return { serverName, toolName, hidden, note: '' }
    })
    const view = await renderTab({ status: async () => current, setToolHidden })
    await act(async () => { buttonByText(view, zh.toolOverview).click() })
    await flush()
    const checkbox = view.querySelector<HTMLInputElement>('.dmcp-tool-groups .dmcp-tool-toggle input')
    expect(checkbox?.checked).toBe(true)
    await act(async () => { checkbox?.click() })
    await flush()
    expect(setToolHidden).toHaveBeenCalledWith('demo', 'alpha', true)
  })

  it('refreshes activation time after unhiding a tool in the detail dialog', async () => {
    let current = snapshot({
      servers: [server({
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: true }],
      })],
      toolChanges: { baselineConfirmedAt: 1_700_000_000_000, added: [], removed: [] },
      toolActivations: {},
    })
    let statusCalls = 0
    const status = vi.fn(async () => {
      statusCalls += 1
      return current
    })
    const setToolHidden = vi.fn(async (serverName: string, toolName: string, hidden: boolean) => {
      current = {
        ...current,
        servers: current.servers.map(row => row.serverName === serverName
          ? {
              ...row,
              tools: row.tools.map(tool => tool.name === `mcp__${serverName}__${toolName}`
                ? { ...tool, hidden }
                : tool),
            }
          : row),
        toolActivations: { demo: { mcp__demo__alpha: 1_700_000_009_000 } },
      }
      return { serverName, toolName, hidden, note: '' }
    })
    const view = await renderTab({ status, setToolHidden })

    await act(async () => { view.querySelector<HTMLButtonElement>('.dmcp-row-main')?.click() })
    await flush()
    const checkbox = view.querySelector<HTMLInputElement>('.dmcp-tool-toggle input')
    expect(checkbox).not.toBeNull()
    await act(async () => { checkbox?.click() })
    await flush()
    await flush()
    expect(setToolHidden).toHaveBeenCalledWith('demo', 'alpha', false)
    expect(statusCalls).toBeGreaterThanOrEqual(2)

    await act(async () => { view.querySelector<HTMLButtonElement>('.dmcp-iconbtn')?.click() })
    await flush()
    await act(async () => { buttonByText(view, zh.toolOverview).click() })
    await flush()
    const text = view.querySelector('[role="dialog"]')?.textContent ?? ''
    expect(text).toContain('mcp__demo__alpha')
    expect(text).toContain(zh.toolActivatedAt.replace('{time}', ''))
    expect(text).not.toContain(zh.toolActivationUnknown)
  })

  it('waits for the open-path probe before auto-recording a first baseline', async () => {
    let current = snapshot({
      servers: [server({
        transport: 'streamable-http',
        target: 'http://localhost:3000/mcp',
        phase: 'unknown',
        probeState: null,
        entryId: 'mcp-demo',
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: false }],
      })],
      toolActivations: {},
    })
    let resolveProbe!: (value: { jobId: string; note: string }) => void
    const pending = new Promise<{ jobId: string; note: string }>(resolve => { resolveProbe = resolve })
    const probe = vi.fn(async () => pending)
    const markToolsRead = vi.fn(async () => ({ confirmedAt: 1, toolCount: 1 }))
    const view = await renderTab({ status: async () => current, probe, markToolsRead })
    expect(probe).toHaveBeenCalledTimes(1)

    await act(async () => { buttonByText(view, zh.toolOverview).click() })
    await flush()
    expect(markToolsRead).not.toHaveBeenCalled()

    current = {
      ...current,
      servers: current.servers.map(row => row.serverName === 'demo' ? { ...row, probeState: 'reachable' } : row),
      probes: [{ id: 'mcp-probe-1', serverName: 'demo', status: 'completed', startedAt: 1, finishedAt: 2, detail: 'ok' }],
    }
    await act(async () => { resolveProbe({ jobId: 'mcp-probe-1', note: 'panel-only' }) })
    await flush()
    await flush()
    await flush()
    expect(markToolsRead).toHaveBeenCalledTimes(1)
  })

  it('leaves the baseline unset when an enabled server is not ready', async () => {
    const current = snapshot({
      servers: [
        server({
          serverName: 'ready',
          toolCount: 1,
          tools: [{ name: 'mcp__ready__alpha', description: 'Alpha', hidden: false }],
        }),
        server({
          serverName: 'down',
          phase: 'exhausted',
          toolCount: 0,
          tools: [],
        }),
      ],
    })
    const markToolsRead = vi.fn(async () => ({ confirmedAt: 1, toolCount: 1 }))
    const view = await renderTab({ status: async () => current, markToolsRead })

    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()
    await flush()

    expect(markToolsRead).not.toHaveBeenCalled()
    const dialog = view.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain(zh.toolBaselineUnset)
    expect(buttonByText(dialog as HTMLElement, zh.setToolBaseline)).toBeTruthy()
  })

  it('does not auto-record a first baseline while an enabled server still has zero synced tools', async () => {
    const current = snapshot({
      servers: [
        server({
          serverName: 'ready',
          toolCount: 1,
          tools: [{ name: 'mcp__ready__alpha', description: 'Alpha', hidden: false }],
        }),
        server({ serverName: 'empty', phase: 'connected', toolCount: 0, tools: [] }),
      ],
    })
    const markToolsRead = vi.fn(async () => ({ confirmedAt: 1, toolCount: 1 }))
    const view = await renderTab({ status: async () => current, markToolsRead })

    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()
    await flush()

    expect(markToolsRead).not.toHaveBeenCalled()
    const dialog = view.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain(zh.toolBaselineUnset)
    expect(buttonByText(dialog as HTMLElement, zh.setToolBaseline)).toBeTruthy()
  })

  it('shows the baseline write failure and lets the user retry manually', async () => {
    const current = snapshot({
      servers: [server({
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: false }],
      })],
    })
    const markToolsRead = vi.fn(async () => { throw new Error('disk full') })
    const view = await renderTab({ status: async () => current, markToolsRead })

    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()
    await flush()

    expect(markToolsRead).toHaveBeenCalledTimes(1)
    const dialog = view.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain('disk full')
    expect(buttonByText(dialog as HTMLElement, zh.setToolBaseline)).toBeTruthy()
  })

  it('lists only active tools and counts hidden or inactive servers in the footnote', async () => {
    const current = snapshot({
      servers: [
        server({
          serverName: 'off',
          enabled: false,
          toolCount: 1,
          tools: [{ name: 'mcp__off__alpha', description: 'Alpha', hidden: false }],
        }),
        server({
          serverName: 'down',
          phase: 'exhausted',
          probeState: 'unreachable',
          toolCount: 1,
          tools: [{ name: 'mcp__down__beta', description: 'Beta', hidden: false }],
        }),
        server({
          serverName: 'ghost',
          entryId: '',
          enabled: false,
          phase: 'unknown',
          statusSource: 'derived',
          toolCount: 1,
          tools: [{ name: 'mcp__ghost__gamma', description: 'Gamma', hidden: false }],
        }),
        server({
          serverName: 'flap',
          phase: 'waiting',
          probeState: 'reachable',
          toolCount: 1,
          tools: [{ name: 'mcp__flap__delta', description: 'Delta', hidden: false }],
        }),
        server({
          serverName: 'stale',
          phase: 'connected',
          probeState: 'unreachable',
          toolCount: 1,
          tools: [{ name: 'mcp__stale__epsilon', description: 'Epsilon', hidden: false }],
        }),
        server({
          serverName: 'allhidden',
          phase: 'connected',
          toolCount: 1,
          tools: [{ name: 'mcp__allhidden__zeta', description: 'Zeta', hidden: true }],
        }),
        server({
          serverName: 'ready',
          phase: 'connected',
          toolCount: 1,
          tools: [{ name: 'mcp__ready__active', description: 'Active', hidden: false }],
        }),
      ],
      toolChanges: { baselineConfirmedAt: 1_700_000_000_000, added: [], removed: [] },
      toolActivations: { ready: { mcp__ready__active: 1_700_000_001_000 } },
    })
    const view = await renderTab({ status: async () => current })
    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()

    const text = view.querySelector('[role="dialog"]')?.textContent ?? ''
    expect(text).toContain('mcp__ready__active')
    expect(text).toContain(zh.toolActivatedAt.replace('{time}', ''))
    for (const absent of ['mcp__off__alpha', 'mcp__down__beta', 'mcp__ghost__gamma', 'mcp__flap__delta', 'mcp__stale__epsilon', 'mcp__allhidden__zeta']) {
      expect(text).not.toContain(absent)
    }
    expect(text).toContain('1 个工具已隐藏')
    expect(text).toContain('6 台服务器没有激活工具')
  })

  it('filters tools and shows a no-match state', async () => {
    const current = snapshot({
      servers: [server({
        toolCount: 1,
        tools: [{ name: 'mcp__demo__alpha', description: 'Alpha', hidden: false }],
      })],
      toolChanges: { baselineConfirmedAt: 1_700_000_000_000, added: [], removed: [] },
      toolActivations: { demo: { mcp__demo__alpha: 1_700_000_000_000 } },
    })
    const view = await renderTab({ status: async () => current })
    await act(async () => { buttonByText(view, zh.toolOverview).dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()

    const input = view.querySelector<HTMLInputElement>('input[type="search"]')
    expect(input).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(input, 'zzz-no-such-tool')
      input?.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    const text = view.querySelector('[role="dialog"]')?.textContent ?? ''
    expect(text).toContain(zh.toolOverviewNoMatch)
  })
})

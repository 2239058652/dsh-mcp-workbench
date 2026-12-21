// @vitest-environment jsdom
/**
 * ServerEditor "Test connection" UX: probes the current draft without saving,
 * renders success notice or sanitized failure inline.
 *
 * @module dsh-mcp-workbench/test/server-editor-test.spec
 */

import { createElement } from 'react'
import { act } from 'react'
// @ts-expect-error -- @types/react-dom is not a devDependency; react-dom itself is.
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ServerEditor, type ServerEditorProps } from '../src/client/ServerEditor.tsx'
import { Modal } from '../src/client/Modal.tsx'
import { zh } from '../src/client/locales.ts'
import type { McpConnectionTestResult, McpServerConfigView } from '../src/wire.ts'

const dictionary: Record<string, string> = zh

function t(key: keyof typeof zh, params?: Record<string, string>): string {
  let text = dictionary[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) {
    text = text.replace(`{${name}}`, value)
  }
  return text
}

const VIEW: McpServerConfigView = {
  serverName: 'penpot',
  transport: 'streamable-http',
  command: null,
  args: [],
  cwd: null,
  url: 'https://design.penpot.app/mcp/stream',
  envKeys: [],
  headerKeys: ['userToken'],
  toolCallTimeoutMs: null,
  failOnStartupError: null,
  reconnectEnabled: null,
  reconnectMaxAttempts: null,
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
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

async function renderEditor(
  overrides: Partial<ServerEditorProps['actions']> = {},
  onBusyChange?: (busy: boolean) => void,
): Promise<HTMLDivElement> {
  const props = {
    t,
    view: VIEW,
    entryId: 'managed:penpot',
    writeEnabled: true,
    actions: {
      saveManaged: overrides.saveManaged ?? vi.fn(async () => ({ id: 'penpot', serverName: 'penpot' })),
      testConnection: overrides.testConnection ?? vi.fn(async () => ({
        ok: true,
        durationMs: 123,
        toolCount: 5,
        truncated: false,
        error: null,
      })),
    },
    onClose: vi.fn(),
    onWritten: vi.fn(),
    ...(onBusyChange === undefined ? {} : { onBusyChange }),
  } as unknown as ServerEditorProps
  root = createRoot(container!)
  await act(async () => { root?.render(createElement(ServerEditor, props)) })
  return container!
}

function buttonByText(view: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(view.querySelectorAll('button')).find(item => item.textContent?.includes(text))
  if (button === undefined) throw new Error(`button not found: ${text}`)
  return button
}

describe('ServerEditor test connection', () => {
  it('probes the current draft without saving and shows the success summary', async () => {
    const testConnection = vi.fn(async () => ({ ok: true, durationMs: 123, toolCount: 5, truncated: true, error: null }))
    const onBusyChange = vi.fn()
    const view = await renderEditor({ testConnection }, onBusyChange)
    await act(async () => { buttonByText(view, zh.testConnection).click() })
    await flush()

    expect(testConnection).toHaveBeenCalledTimes(1)
    expect(onBusyChange).toHaveBeenNthCalledWith(1, true)
    expect(onBusyChange).toHaveBeenNthCalledWith(2, false)
    const [serverJson, existingId] = testConnection.mock.calls[0] as unknown as [string, string]
    expect(existingId).toBe('managed:penpot')
    expect(JSON.parse(serverJson)).toMatchObject({
      serverName: 'penpot',
      transport: 'streamable-http',
      url: VIEW.url,
      headers: {},
      keepHeaders: ['userToken'],
    })
    expect(view.textContent).toContain('连接成功（123 ms，5+ 个工具）')
  })

  it('renders a failed probe inline and leaves saving untouched', async () => {
    const saveManaged = vi.fn(async () => ({ id: 'penpot', serverName: 'penpot' }))
    const testConnection = vi.fn(async () => ({
      ok: false,
      durationMs: 20,
      toolCount: null,
      truncated: false,
      error: 'HTTP 401 unauthorized',
    }))
    const view = await renderEditor({ testConnection, saveManaged })
    await act(async () => { buttonByText(view, zh.testConnection).click() })
    await flush()

    expect(view.textContent).toContain('连接失败：HTTP 401 unauthorized')
    expect(saveManaged).not.toHaveBeenCalled()
  })

  it('surfaces a thrown RPC failure as a connection error', async () => {
    const testConnection = vi.fn(async () => { throw new Error('host unavailable') })
    const view = await renderEditor({ testConnection })
    await act(async () => { buttonByText(view, zh.testConnection).click() })
    await flush()
    expect(view.textContent).toContain('连接失败：host unavailable')
  })

  it('locks the form and buttons while a test is pending', async () => {
    let resolveTest!: (result: McpConnectionTestResult) => void
    const pending = new Promise<McpConnectionTestResult>(resolve => { resolveTest = resolve })
    const testConnection = vi.fn(async () => pending)
    const view = await renderEditor({ testConnection })
    await act(async () => { buttonByText(view, zh.testConnection).click() })

    expect(buttonByText(view, zh.testingConnection).disabled).toBe(true)
    expect(view.querySelector<HTMLFieldSetElement>('fieldset.dmcp-form')?.disabled).toBe(true)
    await act(async () => { resolveTest({ ok: true, durationMs: 10, toolCount: 0, truncated: false, error: null }) })
    await flush()
    expect(buttonByText(view, zh.testConnection).disabled).toBe(false)
    expect(view.querySelector<HTMLFieldSetElement>('fieldset.dmcp-form')?.disabled).toBe(false)
  })
})

describe('Modal close lock', () => {
  it('blocks X, Esc, and backdrop dismissal while closeDisabled is true', async () => {
    const onClose = vi.fn()
    const renderModal = async (disabled: boolean): Promise<void> => {
      root = createRoot(container!)
      await act(async () => {
        root?.render(createElement(Modal, {
          title: 't',
          closeLabel: 'x',
          onClose,
          closeDisabled: disabled,
          width: 400,
          children: createElement('p', null, 'body'),
        }))
      })
    }
    await renderModal(true)
    const closeButton = container!.querySelector<HTMLButtonElement>('.dmcp-iconbtn')
    expect(closeButton?.disabled).toBe(true)
    await act(async () => {
      closeButton?.click()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      container!.querySelector('.dmcp-backdrop')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => { root?.unmount() })
    root = null
    await renderModal(false)
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

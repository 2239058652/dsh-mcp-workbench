/** Server CRUD editor: form → save-and-apply (or show the fragment to copy). */

import { useState, type ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { McpConnectionTestResult, McpServerConfigView } from '../wire.ts'
import { isAbsoluteHttpUrl, normalizeUrl } from './url.ts'

/** One editable key/value row of env or headers. */
interface MapRow {
  /** Row identity for React keys. */
  readonly id: number
  key: string
  value: string
}

/** Editor callbacks supplied by the tab. */
export interface ServerEditorActions {
  saveManaged: (serverJson: string, existingId?: string) => Promise<{ id: string; serverName: string }>
  /** Probe the current draft without saving it. */
  testConnection: (serverJson: string, existingId?: string) => Promise<McpConnectionTestResult>
}

/** Editor props: an existing row's sanitized view, or null for add mode. */
export interface ServerEditorProps {
  t: PropsLocale<'settings.mcpWorkbench'>['t']
  /** Sanitized config view to edit; null = add mode. */
  view: McpServerConfigView | null
  /** Existing entry id (edit mode only). */
  entryId: string
  /** Whether managed connections are available. */
  writeEnabled: boolean
  actions: ServerEditorActions
  onClose: () => void
  onWritten: () => void
  /** Lets the parent lock modal dismissal while a request is in flight. */
  onBusyChange?: (busy: boolean) => void
}

let rowCounter = 0

/** Render the CRUD editor. */
export function ServerEditor({ t, view, entryId, writeEnabled, actions, onClose, onWritten, onBusyChange }: ServerEditorProps): ReactNode {
  const isEdit = view !== null
  const [serverName, setServerName] = useState(view?.serverName ?? '')
  const [transport, setTransport] = useState<'stdio' | 'streamable-http'>(view?.transport === 'streamable-http' ? 'streamable-http' : 'stdio')
  const [command, setCommand] = useState(view?.command ?? '')
  const [args, setArgs] = useState((view?.args ?? []).join('\n'))
  const [cwd, setCwd] = useState(view?.cwd ?? '')
  const [url, setUrl] = useState(view?.url ?? '')
  const [timeout, setTimeoutText] = useState(view?.toolCallTimeoutMs == null ? '' : String(view.toolCallTimeoutMs))
  const [failFast, setFailFast] = useState(view?.failOnStartupError === true)
  const [reconnectEnabled, setReconnectEnabled] = useState(view === null || view.reconnectEnabled === null ? true : view.reconnectEnabled)
  const [reconnectAttempts, setReconnectAttempts] = useState(view === null || view.reconnectMaxAttempts === null ? '' : String(view.reconnectMaxAttempts))
  const [envRows, setEnvRows] = useState<MapRow[]>(() => initialRows(view?.envKeys ?? []))
  const [headerRows, setHeaderRows] = useState<MapRow[]>(() => initialRows(view?.headerKeys ?? []))
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const rowsToMap = (rows: MapRow[], existingKeys: readonly string[]): { entries: Record<string, string>; keep: string[] } => {
    const entries: Record<string, string> = {}
    const keep: string[] = []
    for (const row of rows) {
      const key = row.key.trim()
      if (key === '') continue
      if (existingKeys.includes(key) && row.value === '') keep.push(key)
      else entries[key] = row.value
    }
    return { entries, keep }
  }

  const buildOp = (): unknown => {
    const existingEnv = view?.envKeys ?? []
    const existingHeaders = view?.headerKeys ?? []
    const env = rowsToMap(envRows, existingEnv)
    const headers = rowsToMap(headerRows, existingHeaders)
    const config: Record<string, unknown> = {
      serverName: serverName.trim(),
      transport,
      ...transport === 'stdio'
        ? {
            command: command.trim(),
            ...args.trim() === '' ? {} : { args: args.split('\n').map(line => line.trim()).filter(line => line !== '') },
            ...cwd.trim() === '' ? {} : { cwd: cwd.trim() },
            env: env.entries,
            ...isEdit ? { keepEnv: env.keep } : {},
          }
        : {
            url: normalizeUrl(url),
            headers: headers.entries,
            ...isEdit ? { keepHeaders: headers.keep } : {},
          },
      ...timeout.trim() === '' ? {} : { toolCallTimeoutMs: Number(timeout) },
      ...failFast ? { failOnStartupError: true } : {},
      ...reconnectEnabled === false ? { reconnectEnabled: false } : {},
      ...reconnectAttempts.trim() === '' ? {} : { reconnectMaxAttempts: Number(reconnectAttempts) },
    }
    return config
  }

  // The one field that decides whether the form is runnable at all.
  const complete = /^[A-Za-z0-9_-]{1,32}$/u.test(serverName.trim())
    && (transport === 'stdio' ? command.trim() !== '' : isAbsoluteHttpUrl(url))

  const reset = (): void => {
    setError(null)
    setNotice(null)
  }

  /** Store in the plugin-owned file and mount through DSH's official host. */
  const doSave = (): void => {
    reset()
    setBusy(true)
    onBusyChange?.(true)
    void Promise.resolve().then(() => actions.saveManaged(JSON.stringify(buildOp()), isEdit ? entryId : undefined)).then(
      () => {
        setBusy(false)
        onBusyChange?.(false)
        setNotice(t('writeDone').replace('{file}', 'mcp-workbench/servers.json'))
        onWritten()
        onClose()
      },
      (failure: unknown) => {
        setBusy(false)
        onBusyChange?.(false)
        setError(t('writeFailed').replace('{message}', messageOf(failure)))
      },
    )
  }

  /** Probe the current form through the official host; nothing is persisted. */
  const doTest = (): void => {
    reset()
    setTesting(true)
    onBusyChange?.(true)
    void Promise.resolve()
      .then(() => actions.testConnection(JSON.stringify(buildOp()), isEdit ? entryId : undefined))
      .then(
        (result) => {
          setTesting(false)
          onBusyChange?.(false)
          if (!result.ok) {
            setError(t('testConnectionFailed').replace('{message}', result.error ?? t('none')))
            return
          }
          const ms = String(result.durationMs)
          setNotice(result.toolCount === null
            ? t('testConnectionSuccessNoTools').replace('{ms}', ms)
            : t('testConnectionSuccess')
              .replace('{ms}', ms)
              .replace('{tools}', t(result.truncated ? 'testConnectionToolsTruncated' : 'testConnectionTools')
                .replace('{count}', String(result.toolCount))))
        },
        (failure: unknown) => {
          setTesting(false)
          onBusyChange?.(false)
          setError(t('testConnectionFailed').replace('{message}', messageOf(failure)))
        },
      )
  }

  return (
    <div className="dmcp-editor" data-mcp-editor={isEdit ? entryId : 'new'}>
      <h4 className="dmcp-heading">{isEdit ? t('editorTitleEdit').replace('{name}', view?.serverName ?? '') : t('editorTitleAdd')}</h4>
      <fieldset className="dmcp-form" disabled={busy || testing}>
        <label className="dmcp-field">
          <span>{t('fieldServerName')}</span>
          <input type="text" value={serverName} onChange={(event) => { setServerName(event.currentTarget.value) }} pattern="[A-Za-z0-9_-]{1,32}" title="Use 1–32 ASCII letters, digits, hyphens, or underscores" />
          {serverName.trim() !== '' && !/^[A-Za-z0-9_-]{1,32}$/u.test(serverName.trim())
            ? <p className="dmcp-error-text">{t('fieldServerNameInvalid')}</p>
            : null}
        </label>
        <label className="dmcp-field">
          <span>{t('fieldTransport')}</span>
          <select value={transport} onChange={(event) => { setTransport(event.currentTarget.value === 'streamable-http' ? 'streamable-http' : 'stdio') }}>
            <option value="stdio">stdio</option>
            <option value="streamable-http">streamable-http</option>
          </select>
        </label>
        {transport === 'stdio' ? (
          <>
            <label className="dmcp-field">
              <span>{t('fieldCommand')}</span>
              <input type="text" value={command} onChange={(event) => { setCommand(event.currentTarget.value) }} />
            </label>
            <label className="dmcp-field">
              <span>{t('fieldArgs')}</span>
              <textarea rows={3} value={args} onChange={(event) => { setArgs(event.currentTarget.value) }} />
            </label>
            <label className="dmcp-field">
              <span>{t('fieldCwd')}</span>
              <input type="text" value={cwd} onChange={(event) => { setCwd(event.currentTarget.value) }} />
            </label>
            <MapEditor label={t('fieldEnv')} rows={envRows} setRows={setEnvRows} t={t} />
          </>
        ) : (
          <>
            <label className="dmcp-field">
              <span>{t('fieldUrl')}</span>
              <input
                type="text"
                value={url}
                onChange={(event) => { setUrl(event.currentTarget.value) }}
                onBlur={() => { setUrl(current => normalizeUrl(current)) }}
              />
              {url.trim() !== '' && !isAbsoluteHttpUrl(url) ? <p className="dmcp-error-text">{t('fieldUrlInvalid')}</p> : null}
            </label>
            <MapEditor label={t('fieldHeaders')} rows={headerRows} setRows={setHeaderRows} t={t} />
          </>
        )}
        <label className="dmcp-field">
          <span>{t('fieldTimeout')}</span>
          <input type="number" min={1} value={timeout} onChange={(event) => { setTimeoutText(event.currentTarget.value) }} />
        </label>
        <label className="dmcp-check">
          <input type="checkbox" checked={failFast} onChange={(event) => { setFailFast(event.currentTarget.checked) }} />
          <span>{t('fieldFailFast')}</span>
        </label>
        <label className="dmcp-check">
          <input type="checkbox" checked={reconnectEnabled} onChange={(event) => { setReconnectEnabled(event.currentTarget.checked) }} />
          <span>{t('fieldReconnectEnabled')}</span>
        </label>
        <label className="dmcp-field">
          <span>{t('fieldReconnectMaxAttempts')}</span>
          <input type="number" min={1} value={reconnectAttempts} onChange={(event) => { setReconnectAttempts(event.currentTarget.value) }} />
        </label>
      </fieldset>

      <div className="dmcp-editor-actions">
        <button
          type="button"
          className="dmcp-action"
          onClick={doTest}
          disabled={busy || testing || !writeEnabled || !complete}
        >
          {testing ? t('testingConnection') : t('testConnection')}
        </button>
        <button
          type="button"
          className="dmcp-action dmcp-primary"
          onClick={doSave}
          disabled={busy || testing || !writeEnabled || !complete}
        >
          {busy ? t('saving') : t('writeToProfile')}
        </button>
        <button type="button" className="dmcp-action" onClick={onClose} disabled={busy || testing}>{t('cancel')}</button>
      </div>

      {!complete ? <p className="dmcp-hint">{t('requiredMissing')}</p> : null}
      {!writeEnabled ? <p className="dmcp-error-text">{t('writeDisabled')}</p> : null}
      {error !== null ? <p className="dmcp-error-text" role="alert">{error}</p> : null}
      {notice !== null ? <p className="dmcp-notice">{notice}</p> : null}

    </div>
  )
}

/** Build the initial row list from existing keys (values left blank = keep). */
function initialRows(keys: readonly string[]): MapRow[] {
  return keys.map(key => ({ id: ++rowCounter, key, value: '' }))
}

/** Key/value row editor with add/remove; blank values on existing keys mean "keep". */
function MapEditor({ label, rows, setRows, t }: {
  label: string
  rows: MapRow[]
  setRows: (updater: (current: MapRow[]) => MapRow[]) => void
  t: PropsLocale<'settings.mcpWorkbench'>['t']
}): ReactNode {
  return (
    <fieldset className="dmcp-map">
      <legend>{label}</legend>
      {rows.length === 0 ? <p className="dmcp-status">{t('none')}</p> : null}
      {rows.map(row => (
        <div className="dmcp-map-row" key={row.id}>
          <input
            type="text"
            className="dmcp-map-key"
            aria-label={t('keyColumn')}
            placeholder={t('keyColumn')}
            value={row.key}
            onChange={(event) => {
              const value = event.currentTarget.value
              setRows(current => current.map(entry => entry.id === row.id ? { ...entry, key: value } : entry))
            }}
          />
          <input
            type="text"
            className="dmcp-map-value"
            aria-label={t('valueColumn')}
            placeholder={t('unchanged')}
            value={row.value}
            onChange={(event) => {
              const value = event.currentTarget.value
              setRows(current => current.map(entry => entry.id === row.id ? { ...entry, value } : entry))
            }}
          />
          <button
            type="button"
            className="dmcp-action"
            aria-label={t('removeRow')}
            onClick={() => { setRows(current => current.filter(entry => entry.id !== row.id)) }}
          >
            {t('removeRow')}
          </button>
        </div>
      ))}
      <button type="button" className="dmcp-action" onClick={() => { setRows(current => [...current, { id: ++rowCounter, key: '', value: '' }]) }}>
        {t('addRow')}
      </button>
    </fieldset>
  )
}

/** Message text of an arbitrary thrown value. */
function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

/** The MCP console page: a server list plus dialogs for detail, trial and CRUD. */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { presentMcpPanel, probeBadge, summarizePanel, type BadgeTone, type PresentedServerRow } from './present.ts'
import { ServerEditor } from './ServerEditor.tsx'
import { Modal } from './Modal.tsx'
import { PanelBoundary } from './PanelBoundary.tsx'
import { restartTargets } from './restart.ts'
import { autoProbeTargets } from './auto-probe.ts'
import { isToolListCurrent } from '../tool-authority.ts'
import type {
  McpConnectionTestResult,
  McpPanelSnapshot,
  McpProbeView,
  McpServerView,
  McpTrialResultWire,
  PatchPreview,
  PatchWriteResult,
  ProbeStarted,
  ReloadResult,
  ToolBaselineAck,
  ToolVisibilityResult,
} from '../wire.ts'

/** Registration-side injected face: the console RPCs (RemoteResult already unwrapped). */
export interface McpPanelTabInjected {
  /** Read the current Host snapshot. */
  status: () => Promise<McpPanelSnapshot>
  /** Confirm the current tool list as the change-detection baseline. */
  markToolsRead: () => Promise<ToolBaselineAck>
  /** Probe an unsaved editor draft through the official MCP host. */
  testConnection: (serverJson: string, existingId?: string) => Promise<McpConnectionTestResult>
  /** Start a one-shot probe of one server (panel-only result). */
  probe: (serverName: string) => Promise<ProbeStarted>
  /** Render one CRUD operation as its patch fragment (no write). */
  previewPatch: (opJson: string) => Promise<PatchPreview>
  /** Approval-gated append of one CRUD operation to the profile patch layer. */
  writePatch: (opJson: string, confirmed: boolean) => Promise<PatchWriteResult>
  /** Trial-call one tool through the official pipeline. */
  callTool: (requestJson: string) => Promise<McpTrialResultWire>
  /** Restart one mcp-client row (dispose + start); no config is written. */
  reloadServer: (serverName: string) => Promise<ReloadResult>
  /** Hide or show one tool to the model (persists this plugin's config). */
  setToolHidden: (serverName: string, toolName: string, hidden: boolean) => Promise<ToolVisibilityResult>
  saveManaged: (serverJson: string, existingId?: string) => Promise<{ id: string; serverName: string }>
  removeManaged: (id: string) => Promise<boolean>
  setManagedEnabled: (id: string, enabled: boolean) => Promise<boolean>
}

/** Full component props assembled by the slot renderer (this is a `main` panel). */
export type McpPanelTabProps =
  PropsLocale<'settings.mcpWorkbench'>
  & InjectFace<McpPanelTabInjected>

type ViewState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'ready'; readonly snapshot: McpPanelSnapshot }

/** Stable per-(server, tool) key for the trial map. */
function trialKey(serverName: string, toolName: string): string {
  return `${serverName}\u0000${toolName}`
}

/** Message text of an arbitrary thrown value. */
function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

/** Localized label for one server badge code. */
function badgeLabel(badge: PresentedServerRow['badge'], t: McpPanelTabProps['t']): string {
  switch (badge) {
    case 'disabled': return t('statusDisabled')
    case 'failed': return t('statusFailed')
    case 'connecting': return t('statusConnecting')
    case 'connected': return t('statusConnected')
    case 'waiting': return t('statusWaiting')
    case 'exhausted': return t('statusExhausted')
    case 'disposed': return t('statusDisposed')
    default: return t('statusUnknown')
  }
}

/** Localized label for one probe badge code. */
function probeLabel(badge: ReturnType<typeof probeBadge>['badge'], t: McpPanelTabProps['t']): string {
  switch (badge) {
    case 'running': return t('probeRunning')
    case 'completed': return t('probeCompleted')
    case 'failed': return t('probeFailed')
    case 'killed': return t('probeKilled')
    case 'stopping': return t('probeStopping')
    default: return t('probeUnknown')
  }
}

/** Local wall-clock range for one probe row; component-layer formatting only. */
function formatProbeTime(view: McpProbeView): string {
  const format = (ms: number): string => new Date(ms).toLocaleTimeString(undefined, { hour12: false })
  const start = format(view.startedAt)
  return view.finishedAt === null ? start : `${start}–${format(view.finishedAt)}`
}

/** Local date/time for activation and baseline timestamps. */
function formatLocalTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/** Render the MCP management console page. */
export function McpPanelTab({ status, markToolsRead, testConnection, probe, reloadServer, setToolHidden, saveManaged, removeManaged, setManagedEnabled, t }: McpPanelTabProps): ReactNode {
  const [request, setRequest] = useState(0)
  const [probeError, setProbeError] = useState<string | null>(null)
  /** Per-tool busy flags while a visibility change is in flight. */
  const [hiddenBusy, setHiddenBusy] = useState<Record<string, boolean>>({})
  /** Last visibility-change failure, shown above the tool list. */
  const [hiddenError, setHiddenError] = useState<string | null>(null)
  const [managedBusy, setManagedBusy] = useState<Record<string, boolean>>({})
  /** Header refresh phase: idle, probing, or restarting the dead rows. */
  const [refreshPhase, setRefreshPhase] = useState<'idle' | 'probing' | 'restarting'>('idle')
  /** Auxiliary dialog: the probe log, tool overview, or capabilities sheet. */
  const [dialog, setDialog] = useState<'probes' | 'about' | 'tools' | null>(null)
  const [toolOverviewQuery, setToolOverviewQuery] = useState('')
  /** Tool baseline confirmation state (auto-recorded on first open, then manual). */
  const [baselineBusy, setBaselineBusy] = useState(false)
  const [baselineError, setBaselineError] = useState<string | null>(null)
  /** One-shot request to auto-record a first baseline for the overview currently opening. */
  const [autoBaseline, setAutoBaseline] = useState(false)
  const [state, setState] = useState<ViewState>({ status: 'loading' })
  const [toolQueries, setToolQueries] = useState<Record<string, string>>({})
  /** Server whose detail dialog is open, by namespace. */
  const [selected, setSelected] = useState<string | null>(null)
  // CRUD editor state: null = closed; { view: null } = add mode.
  const [editor, setEditor] = useState<{ readonly entryId: string; readonly view: McpServerView['config'] } | { readonly entryId: ''; readonly view: null } | null>(null)
  /** True while the editor's save/test request is in flight; locks modal dismissal. */
  const [editorBusy, setEditorBusy] = useState(false)
  // Armed permanent deletion per managed server namespace.
  const [removeArm, setRemoveArm] = useState<string | null>(null)
  const [managedError, setManagedError] = useState<Record<string, string>>({})

  const reload = (): void => {
    setRequest(value => value + 1)
  }

  /**
   * Record the current tool list as the baseline. Shared by the first-open
   * auto-record and the footer button; a successful write is followed by a
   * fresh snapshot so the modal immediately shows the new baseline time.
   */
  const confirmToolBaseline = (): void => {
    if (baselineBusy) return
    setAutoBaseline(false)
    setBaselineBusy(true)
    setBaselineError(null)
    void Promise.resolve().then(() => markToolsRead()).then(
      async () => {
        try {
          const snapshot = await status()
          setState({ status: 'ready', snapshot })
        } catch (failure: unknown) {
          setBaselineError(messageOf(failure))
        }
      },
      (failure: unknown) => { setBaselineError(messageOf(failure)) },
    ).finally(() => { setBaselineBusy(false) })
  }

  useEffect(() => {
    let current = true
    void Promise.resolve().then(() => status()).then(
      (snapshot) => { if (current) setState({ status: 'ready', snapshot }) },
      (error: unknown) => {
        if (current) {
          setState({ status: 'error', message: error instanceof Error ? error.message : String(error) })
        }
      },
    )
    return () => { current = false }
  }, [status, request])

  /**
   * Probe the rows this PROCESS has never probed, once, when the panel opens.
   *
   * The dot's colour comes from a probe (the upstream seam is optional and an
   * HTTP transport has no heartbeat), so without this every row would read
   * grey until the user pressed Refresh. The host remembers each server's
   * latest probe for the life of the process (`probeState` on the snapshot),
   * so re-opening the panel re-probes NOTHING; a Host restart clears that
   * memory and the next open probes once again. The explicit Refresh and the
   * per-row probe button always probe for real and refresh the same memory.
   *
   * This runs PROBES ONLY: a restart is reserved for the explicit Refresh,
   * which keeps an auto-open from bouncing every unreachable row (an IDE that
   * is simply closed, for instance).
   */
  const autoProbed = useRef(false)
  /** True between starting the open path's probes and reading their results back. */
  const autoProbeInFlight = useRef(false)
  useEffect(() => {
    if (autoProbed.current || state.status !== 'ready') return
    autoProbed.current = true
    const targets = autoProbeTargets(state.snapshot.servers)
    if (targets.length === 0) return
    autoProbeInFlight.current = true
    void Promise.allSettled(targets.map(serverName => Promise.resolve().then(() => probe(serverName))))
      .then(() => Promise.resolve().then(() => status()))
      .then(
        (snapshot) => {
          autoProbeInFlight.current = false
          setState({ status: 'ready', snapshot })
        },
        () => {
          autoProbeInFlight.current = false
          // The open path stays quiet, but a fresh snapshot lets a pending
          // first baseline see the probe failure instead of stale tools.
          reload()
        },
      )
  }, [probe, state, status])

  /**
   * The first open of the tool overview establishes the baseline
   * automatically, but only when every enabled server has an authoritative
   * non-empty list: an empty registry can be a sync gap after reconnect (the
   * refresh path itself treats probe-reachable-with-no-tools as broken), and
   * a partial first baseline would later report a recovering server's
   * existing tools as additions. A zero-tool or partially-connected snapshot
   * leaves the baseline unset and the user can set it explicitly.
   */
  useEffect(() => {
    if (dialog !== 'tools' || !autoBaseline || baselineBusy || state.status !== 'ready') return
    if (state.snapshot.toolChanges.baselineConfirmedAt !== null) {
      setAutoBaseline(false)
      return
    }
    // Wait for the open-path probe and any explicit refresh: both can change
    // whether a server's tools are authoritative, and a first baseline taken
    // from a stale snapshot would be wrong.
    if (autoProbeInFlight.current || refreshPhase !== 'idle') return
    if (state.snapshot.probes.some(probeRow => probeRow.status === 'running')) return
    const enabled = state.snapshot.servers.filter(row => row.enabled)
    if (enabled.length === 0 || !enabled.every(row => isToolListCurrent(row))) return
    if (!enabled.some(row => row.tools.length > 0)) return
    confirmToolBaseline()
  }, [autoBaseline, baselineBusy, dialog, refreshPhase, state])

  // Optional polling: the host suggests an interval through the snapshot
  // (0 = on demand only). Errors during polling keep the last good snapshot.
  const intervalMs = state.status === 'ready' ? state.snapshot.refreshIntervalMs : 0
  useEffect(() => {
    if (intervalMs <= 0) return undefined
    const tick = (): void => { if (!document.hidden) reload() }
    const timer = setInterval(tick, intervalMs)
    const onVisible = (): void => { if (!document.hidden) reload() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [intervalMs])

  const model = state.status === 'ready' ? presentMcpPanel(state.snapshot) : undefined
  const summary = model !== undefined ? summarizePanel(model.servers) : null
  /**
   * Newest settled probe per server — the only liveness fact the console has.
   * A tool count stays in the registry after a transport dies, so a row whose
   * latest probe says `unreachable` must not present that count as if it were
   * usable today.
   */
  /**
   * Resolved liveness per server: the newest settled manual probe wins, else
   * the passive probe the host records on the snapshot (`probeState`). A tool
   * count stays in the registry after a transport dies, so a row known to be
   * unreachable must not present that count as usable.
   */
  const probeByServer = new Map<string, McpProbeView>()
  for (const probeRow of model?.probes ?? []) {
    if (probeRow.view.status === 'running' || probeByServer.has(probeRow.view.serverName)) continue
    probeByServer.set(probeRow.view.serverName, probeRow.view)
  }
  const livenessByServer = new Map<string, 'reachable' | 'unreachable'>()
  for (const row of model?.servers ?? []) {
    // Disabled rows are intentionally excluded from reachability totals: a
    // probe made before shutdown is not evidence that a stopped server is up.
    if (!row.view.enabled) continue
    const activeProbe = probeByServer.get(row.view.serverName)
    const candidate = activeProbe !== undefined
      ? (activeProbe.status === 'completed' ? 'reachable' : 'unreachable')
      : row.view.probeState
    if (candidate === null) continue
    // A reachable probe must not mask an upstream non-connected phase or a
    // fiber that is not active yet (restart/transition windows). A failed
    // probe is still useful evidence and is kept.
    const unsettled = row.view.fiberPhase !== 'active'
      || (row.view.phase !== 'connected' && row.view.phase !== 'unknown')
    if (candidate === 'reachable' && unsettled) continue
    livenessByServer.set(row.view.serverName, candidate)
  }
  const unreachableCount = [...livenessByServer.values()].filter(state => state === 'unreachable').length
  const reachableCount = livenessByServer.size - unreachableCount
  // Two summary modes: once liveness is known, it is the headline and the
  // registry count is background; before that the registry count is all we have.
  const summaryText = summary === null ? ''
    : livenessByServer.size > 0
      ? t('summaryProbed')
        .replace('{total}', String(summary.total))
        .replace('{reachable}', String(reachableCount))
        .replace('{unreachable}', String(unreachableCount))
        .replace('{toolTotal}', String(summary.toolTotal))
      : t('summaryTools')
        .replace('{total}', String(summary.total))
        .replace('{withTools}', String(summary.withTools))
        .replace('{toolTotal}', String(summary.toolTotal))
        .replace('{withoutTools}', String(summary.withoutTools))
  const upstreamText = summary === null || (summary.connected === 0 && summary.errored === 0) ? null : t('summaryUpstream')
    .replace('{connected}', String(summary.connected))
    .replace('{errored}', String(summary.errored))
  const probeRunning = model !== undefined && model.probes.some(probeRow => probeRow.view.status === 'running')
  // While a probe runs, poll on a short fixed cadence so the probe row settles
  // even when refreshIntervalMs is 0.
  useEffect(() => {
    if (!probeRunning) return undefined
    const timer = setInterval(() => { if (!document.hidden) reload() }, 1500)
    return () => { clearInterval(timer) }
  }, [probeRunning])

  const retry = (): void => {
    setState({ status: 'loading' })
    reload()
  }

  /** Hide or show one tool: persist the filter, then re-read so the row updates. */
  const doToggleHidden = (serverName: string, toolName: string, hidden: boolean): void => {
    const bareName = toolName.replace(`mcp__${serverName}__`, '')
    const key = trialKey(serverName, toolName)
    setHiddenBusy(current => ({ ...current, [key]: true }))
    setHiddenError(null)
    // Flip the row now: the host keeps serving from the pre-write snapshot until
    // the loader hot-reloads the patch layer, so a plain re-read right after the
    // write would still show the old state and read as "nothing happened".
    const before = state.status === 'ready' ? state.snapshot : null
    if (before !== null) {
      setState({
        status: 'ready',
        snapshot: {
          ...before,
          servers: before.servers.map(row => row.serverName === serverName
            ? { ...row, tools: row.tools.map(tool => tool.name === toolName ? { ...tool, hidden } : tool) }
            : row),
        },
      })
    }
    void Promise.resolve().then(() => setToolHidden(serverName, bareName, hidden)).then(
      () => {
        setHiddenBusy(current => ({ ...current, [key]: false }))
        // Visibility changed: refresh so the overview's activation time and
        // active-change counts reflect the tool that just became active.
        void Promise.resolve().then(() => status()).then(
          (snapshot) => { setState({ status: 'ready', snapshot }) },
          () => { /* the optimistic flip is already shown; the next refresh reconciles */ },
        )
      },
      (failure: unknown) => {
        setHiddenBusy(current => ({ ...current, [key]: false }))
        setHiddenError(messageOf(failure))
        // Roll the optimistic flip back: the write did not land.
        if (before !== null) setState({ status: 'ready', snapshot: before })
      },
    )
  }

  /**
   * Refresh everything: re-read the snapshot, probe every enabled
   * streamable-http row (one HTTP handshake each, harmless), then restart the
   * rows the probe found dead — a restart is the only way the bridge drops the
   * tools a dead transport left registered. stdio rows stay snapshot-only on
   * purpose: probing them would spawn their configured command.
   */
  const refreshAll = (): void => {
    setRefreshPhase('probing')
    setProbeError(null)
    reload()
    const targets = model === undefined ? [] : model.servers.filter(row =>
      row.view.transport === 'streamable-http' && row.view.enabled && row.view.entryId !== '')
    void Promise.allSettled(targets.map(row => Promise.resolve().then(() => probe(row.view.serverName))))
      .then(async (results) => {
        const rejected = results.find(result => result.status === 'rejected')
        if (rejected !== undefined && rejected.status === 'rejected') setProbeError(messageOf(rejected.reason))
        // Read the settled probes back: the probe call itself only returns a job id.
        let snapshot: McpPanelSnapshot | null = null
        try {
          snapshot = await status()
        } catch (failure: unknown) {
          setProbeError(messageOf(failure))
        }
        if (snapshot !== null) setState({ status: 'ready', snapshot })
        const dead = snapshot === null ? [] : restartTargets(snapshot)
        if (dead.length === 0) {
          setRefreshPhase('idle')
          reload()
          return
        }
        setRefreshPhase('restarting')
        for (const serverName of dead) {
          try {
            await reloadServer(serverName)
          } catch (failure: unknown) {
            setProbeError(messageOf(failure))
          }
        }
        // A restarted row re-handshook AFTER the sweep above, and the restart
        // also dropped the probe facts this process held for it — so probe the
        // restarted rows once more, or they would sit out the rest of the
        // process with no liveness fact at all.
        await Promise.allSettled(dead.map(serverName => Promise.resolve().then(() => probe(serverName))))
        try {
          const settled = await status()
          setState({ status: 'ready', snapshot: settled })
        } catch (failure: unknown) {
          setProbeError(messageOf(failure))
        }
        setRefreshPhase('idle')
        reload()
        // A restarted row re-registers its tools only after the new handshake.
        setTimeout(() => { reload() }, 1500)
      })
  }

  const selectedRow = selected === null || model === undefined
    ? undefined
    : model.servers.find(row => row.view.serverName === selected)

  /** The detail dialog is intentionally limited to per-tool visibility. */
  const detailBody = (row: PresentedServerRow): ReactNode => {
    const serverName = row.view.serverName
    const toolQuery = toolQueries[serverName] ?? ''
    const visibleTools = row.view.tools.filter(tool => toolQuery.trim() === ''
      || tool.name.toLocaleLowerCase().includes(toolQuery.trim().toLocaleLowerCase())
      || tool.description.toLocaleLowerCase().includes(toolQuery.trim().toLocaleLowerCase()))
    return (
      <section className="dmcp-section">
        <h4 className="dmcp-section-title">{t('tools')} · {row.view.tools.length}</h4>
        {hiddenError !== null ? <p className="dmcp-error-text" role="alert">{hiddenError}</p> : null}
        {row.view.tools.length === 0 ? <p className="dmcp-status">{t('noTools')}</p> : (
          <>
            {row.view.tools.length > 6 ? (
              <input
                type="search"
                className="dmcp-tool-filter"
                value={toolQuery}
                placeholder={t('filterTools')}
                aria-label={t('filterTools')}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setToolQueries(current => ({ ...current, [serverName]: value }))
                }}
              />
            ) : null}
            <ul className="dmcp-tools">
              {visibleTools.map(tool => {
                const key = trialKey(serverName, tool.name)
                return (
                  <li key={tool.name} className="dmcp-tool" data-hidden={tool.hidden ? 'true' : undefined}>
                    <div className="dmcp-tool-row">
                      <code className="dmcp-tool-name">{tool.name}</code>
                      <label className="dmcp-tool-toggle" title={t('toolVisibleHint')}>
                        <input
                          type="checkbox"
                          checked={!tool.hidden}
                          disabled={hiddenBusy[key] === true}
                          onChange={event => { doToggleHidden(serverName, tool.name, !event.currentTarget.checked) }}
                        />
                        <span>{tool.hidden ? t('toolHidden') : t('toolVisible')}</span>
                      </label>
                    </div>
                    {tool.description !== '' ? <span className="dmcp-tool-description" title={tool.description}>{tool.description}</span> : null}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </section>
    )
  }

  // Tool overview projections: only tools currently effective for the model
  // (live server, not hidden) are listed. Activation timestamps and the
  // compact change list are filtered to tools that were actually active.
  const toolActivations = model?.toolActivations ?? {}
  const activationTimeOf = (serverName: string, toolName: string): number | null =>
    toolActivations[serverName]?.[toolName] ?? null
  const toolChanges = model?.toolChanges
  const activeToolCount = (row: PresentedServerRow): number =>
    row.view.tools.filter(tool => !tool.hidden).length
  const activeServerViews = (model?.servers ?? []).filter(row => isToolListCurrent(row.view))
  const activeToolKeys = new Set(activeServerViews.flatMap(row =>
    row.view.tools.filter(tool => !tool.hidden).map(tool => trialKey(row.view.serverName, tool.name))))
  // Added entries count only when the tool is active right now; a hidden or
  // merely historical activation must not resurface in the active change list.
  const toolOverviewAddedAll = (toolChanges?.added ?? []).filter(change =>
    activeToolKeys.has(trialKey(change.serverName, change.name))
    && activationTimeOf(change.serverName, change.name) !== null)
  const toolOverviewRemovedAll = (toolChanges?.removed ?? [])
    .filter(change => activationTimeOf(change.serverName, change.name) !== null)
  const toolOverviewPending = toolOverviewAddedAll.length + toolOverviewRemovedAll.length
  const toolOverviewTotal = activeServerViews.reduce((sum, row) => sum + activeToolCount(row), 0)
  const toolOverviewEmpty = toolOverviewTotal === 0
  const toolOverviewHidden = (model?.servers ?? []).reduce(
    (sum, row) => sum + row.view.tools.filter(tool => tool.hidden).length,
    0,
  )
  const toolOverviewOtherServers = (model?.servers ?? [])
    .filter(row => !isToolListCurrent(row.view) || activeToolCount(row) === 0).length
  const baselineTime = toolChanges?.baselineConfirmedAt == null
    ? null
    : formatLocalTime(toolChanges.baselineConfirmedAt)
  const addedToolKeys = new Set(toolOverviewAddedAll.map(change => trialKey(change.serverName, change.name)))
  const overviewNeedle = toolOverviewQuery.trim().toLocaleLowerCase()
  const overviewMatches = (serverName: string, name: string, description: string): boolean =>
    overviewNeedle === ''
    || serverName.toLocaleLowerCase().includes(overviewNeedle)
    || name.toLocaleLowerCase().includes(overviewNeedle)
    || description.toLocaleLowerCase().includes(overviewNeedle)
  const toolOverviewAdded = toolOverviewAddedAll.filter(change =>
    overviewMatches(change.serverName, change.name, change.description))
  const toolOverviewRemoved = toolOverviewRemovedAll.filter(change =>
    overviewMatches(change.serverName, change.name, change.description))
  const toolOverviewGroups = activeServerViews.map(row => {
    const activeTools = row.view.tools.filter(tool => !tool.hidden)
    const serverMatches = overviewNeedle !== ''
      && row.view.serverName.toLocaleLowerCase().includes(overviewNeedle)
    const tools = activeTools.filter(tool =>
      overviewNeedle === ''
      || serverMatches
      || overviewMatches(row.view.serverName, tool.name, tool.description))
    return { row, tools, activeCount: activeTools.length }
  }).filter(group => group.activeCount > 0).filter(group =>
    overviewNeedle === ''
    || group.tools.length > 0
    || group.row.view.serverName.toLocaleLowerCase().includes(overviewNeedle))
  const overviewNotes: string[] = []
  if (toolOverviewHidden > 0) {
    overviewNotes.push(t('toolOverviewHiddenNote').replace('{hidden}', String(toolOverviewHidden)))
  }
  if (toolOverviewOtherServers > 0) {
    overviewNotes.push(t('toolOverviewOtherServersNote').replace('{servers}', String(toolOverviewOtherServers)))
  }
  const overviewFootnote = overviewNotes.length === 0
    ? t('toolOverviewOnlyActiveNote')
    : t('toolOverviewFootnotes').replace('{notes}', overviewNotes.join(t('toolOverviewNoteSeparator')))
  const overviewChangesText = baselineTime === null
    ? (baselineBusy ? t('toolBaselineRecording') : t('toolBaselineUnset'))
    : toolOverviewPending === 0
      ? t('toolBaselineNone').replace('{time}', baselineTime)
      : t('toolBaselineSummary')
        .replace('{time}', baselineTime)
        .replace('{added}', String(toolOverviewAddedAll.length))
        .replace('{removed}', String(toolOverviewRemovedAll.length))

  const toggleManagedServer = (id: string, enabled: boolean): void => {
    setManagedBusy(current => ({ ...current, [id]: true }))
    setManagedError(current => ({ ...current, [id]: '' }))
    void Promise.resolve().then(() => setManagedEnabled(id, enabled)).then(
      () => { reload() },
      (failure: unknown) => {
        setManagedError(current => ({ ...current, [id]: messageOf(failure) }))
        reload()
      },
    ).finally(() => { setManagedBusy(current => ({ ...current, [id]: false })) })
  }

  const deleteManagedServer = (id: string, serverName: string): void => {
    setManagedBusy(current => ({ ...current, [id]: true }))
    setManagedError(current => ({ ...current, [id]: '' }))
    void Promise.resolve().then(() => removeManaged(id)).then(
      () => {
        if (selected === serverName) setSelected(null)
        setRemoveArm(null)
        reload()
      },
      (failure: unknown) => {
        setManagedError(current => ({ ...current, [id]: messageOf(failure) }))
        reload()
      },
    ).finally(() => { setManagedBusy(current => ({ ...current, [id]: false })) })
  }

  return (
    <div className="dmcp-page" data-dsh-mcp-workbench="" aria-busy={state.status === 'loading'}>
      <PanelBoundary title={t('error')} retryLabel={t('retry')}>
      <header className="dmcp-page-head">
        <h2 className="dmcp-page-title">{t('servers')}</h2>
        <div className="dmcp-head-actions">
          <button
            type="button"
            className="dmcp-action"
            onClick={() => {
              setToolOverviewQuery('')
              setBaselineError(null)
              setAutoBaseline(true)
              setDialog('tools')
            }}
            title={t('toolOverviewHint')}
          >
            {t('toolOverview')}
            {toolOverviewAddedAll.length > 0
              ? <span className="dmcp-change-count" data-kind="added">+{toolOverviewAddedAll.length}</span>
              : null}
            {toolOverviewRemovedAll.length > 0
              ? <span className="dmcp-change-count" data-kind="removed">-{toolOverviewRemovedAll.length}</span>
              : null}
          </button>
          <button type="button" className="dmcp-action" onClick={refreshAll} disabled={refreshPhase !== 'idle' || state.status !== 'ready'} title={t('refreshHint')}>
            {refreshPhase === 'restarting' ? t('reloading') : refreshPhase === 'probing' ? t('refreshing') : t('refresh')}
          </button>
          <button type="button" className="dmcp-action" onClick={() => { setDialog('probes') }}>
            {t('probes')}{model !== undefined && model.probes.length > 0 ? ` (${model.probes.length})` : ''}
          </button>
          <button type="button" className="dmcp-action" onClick={() => { setDialog('about') }}>
            {t('about')}
          </button>
          <button type="button" className="dmcp-action dmcp-primary" onClick={() => { setEditorBusy(false); setEditor({ entryId: '', view: null }) }}>
            {t('addServer')}
          </button>
        </div>
      </header>

      {state.status === 'loading' ? <p className="dmcp-status">{t('loading')}</p> : null}
      {state.status === 'error' ? (
        <div className="dmcp-failure">
          <p role="alert">{t('error')}</p>
          <p className="dmcp-failure-detail">{state.message}</p>
          <button type="button" className="dmcp-action" onClick={retry}>{t('retry')}</button>
        </div>
      ) : null}

      {model !== undefined ? (
        <>
          <p className="dmcp-summary">
            {summaryText}
            {upstreamText !== null ? <span className="dmcp-summary-sub">{upstreamText}</span> : null}
          </p>
          {probeError !== null ? <p className="dmcp-error-text" role="alert">{t('probeFailedAction')}: {probeError}</p> : null}

          {model.empty ? <p className="dmcp-status">{t('empty')}</p> : null}

          <ul className="dmcp-rows">
            {model.servers.map((row) => {
              // Newest settled probe for this row: the only liveness fact the
              // console can show (tools stay registered after a transport dies).
              // A probe verdict from before a server was disabled is stale: a
              // stopped row must never show "reachable" beside "disabled".
              const liveness = row.view.enabled ? livenessByServer.get(row.view.serverName) : undefined
              const managedId = row.view.entryId.startsWith('managed:') ? row.view.entryId.slice('managed:'.length) : null
              const operationBusy = managedId !== null && managedBusy[managedId] === true
              return (
              <li key={row.view.serverName} className="dmcp-row" data-mcp-server={row.view.serverName}>
                <button
                  type="button"
                  className="dmcp-row-main"
                  onClick={() => { setSelected(row.view.serverName); setRemoveArm(null); setProbeError(null) }}
                >
                  <span
                    className="dmcp-card-status"
                    data-tone={!row.view.enabled ? 'muted' : liveness === undefined
                      ? row.tone
                      : liveness === 'reachable' ? 'ok' : 'error'}
                    aria-hidden="true"
                    title={!row.view.enabled ? t('statusDisabled') : liveness === undefined
                      ? t('statusUnknownHint')
                      : liveness === 'reachable' ? t('statusReachable') : t('statusUnreachable')}
                  />
                  <span className="dmcp-card-ident">
                    <span className="dmcp-card-name">{row.view.serverName}</span>
                    <span className="dmcp-card-sub">
                      {row.view.transport === 'unknown' ? '—' : row.view.transport}
                      {row.view.target === '' ? '' : ` · ${row.view.target}`}
                    </span>
                  </span>
                  <span className="dmcp-card-trailing">
                    {!row.view.enabled ? (
                      <span className="dmcp-tool-count" data-empty={!row.hasTools ? 'true' : undefined}>{row.view.toolCount} {t('tools')}</span>
                    ) : liveness === undefined ? (
                      <span className="dmcp-tool-count" data-empty={row.hasTools ? undefined : 'true'}>{row.view.toolCount} {t('tools')}</span>
                    ) : liveness === 'reachable' ? (
                      <>
                        <Badge tone="ok" label={t('probeReachable')} />
                        <span className="dmcp-tool-count">{row.view.toolCount} {t('tools')}</span>
                      </>
                    ) : (
                      // Unreachable: the registry count is stale, so the row
                      // reports liveness only; the count stays in the dialog.
                      <Badge tone="error" label={t('probeUnreachable')} />
                    )}
                    {row.badge === 'unknown' ? null : <Badge tone={row.tone} label={badgeLabel(row.badge, t)} />}
                  </span>
                </button>
                {liveness === undefined && !row.hasTools && row.view.enabled && row.view.entryId !== '' && row.view.lastError === null
                  ? <p className="dmcp-card-hint">{t('noToolsHint')}</p>
                  : null}
                {row.hasError ? <p className="dmcp-card-error" role="alert">{row.view.lastError}</p> : null}
                {managedId !== null ? (
                  <div className="dmcp-row-actions" aria-label={row.view.serverName}>
                    <button
                      type="button"
                      className="dmcp-action"
                      disabled={operationBusy || row.view.config === null}
                      onClick={() => {
                        if (row.view.config === null) return
                        setSelected(null)
                        setEditorBusy(false)
                        setEditor({ entryId: managedId, view: row.view.config })
                      }}
                    >{t('editServer')}</button>
                    <button
                      type="button"
                      className="dmcp-action"
                      disabled={operationBusy}
                      onClick={() => { toggleManagedServer(managedId, !row.view.enabled) }}
                    >{row.view.enabled ? t('disableServer') : t('enableServer')}</button>
                    <button
                      type="button"
                      className="dmcp-action dmcp-danger"
                      disabled={operationBusy}
                      onClick={() => {
                        setRemoveArm(row.view.serverName)
                        setManagedError(current => ({ ...current, [managedId]: '' }))
                      }}
                    >{t('removeServer')}</button>
                    {managedError[managedId] !== undefined && managedError[managedId] !== '' ? <span className="dmcp-error-text" role="alert">{managedError[managedId]}</span> : null}
                  </div>
                ) : null}
              </li>
              )
            })}
          </ul>

          {!model.observed && !model.empty ? <p className="dmcp-hint">{t('derivedNote')}</p> : null}
        </>
      ) : null}

      {dialog === 'probes' && model !== undefined ? (
        <Modal title={t('probes')} closeLabel={t('cancel')} onClose={() => { setDialog(null) }} width={760}>
          {model.probes.length === 0 ? <p className="dmcp-status">{t('probeEmpty')}</p> : (
            <ul className="dmcp-probes">
              {model.probes.map((probeRow) => {
                const badge = probeBadge(probeRow.view.status)
                return (
                  <li key={probeRow.view.id} className="dmcp-probe" data-mcp-probe={probeRow.view.id}>
                    <Badge tone={badge.tone} label={probeLabel(badge.badge, t)} />
                    <code>{probeRow.view.serverName}</code>
                    <span className="dmcp-probe-time">{formatProbeTime(probeRow.view)}</span>
                    <span className="dmcp-probe-detail">{probeRow.view.detail ?? t('none')}</span>
                  </li>
                )
              })}
            </ul>
          )}
        </Modal>
      ) : null}

      {dialog === 'about' && model !== undefined ? (
        <Modal title={t('about')} closeLabel={t('cancel')} onClose={() => { setDialog(null) }} width={640}>
          <div className="dmcp-capabilities">
            <ul className="dmcp-capabilities-list">
              <li>
                <Badge tone={model.capabilities.resources.available ? 'ok' : 'muted'} label={t('capResources')} />
                {!model.capabilities.resources.available ? <span className="dmcp-tool-description">{t('capPending')}</span> : null}
              </li>
              <li>
                <Badge tone={model.capabilities.prompts.available ? 'ok' : 'muted'} label={t('capPrompts')} />
                {!model.capabilities.prompts.available ? <span className="dmcp-tool-description">{t('capPending')}</span> : null}
              </li>
            </ul>
            <p className="dmcp-hint">{t('derivedNote')}</p>
            <p className="dmcp-hint">{t('patchHint')}</p>
            {model.patchFile !== null ? <p className="dmcp-hint"><code>{model.patchFile}</code></p> : null}
          </div>
        </Modal>
      ) : null}

      {dialog === 'tools' && model !== undefined ? (
        <Modal
          title={t('toolOverview')}
          closeLabel={t('cancel')}
          onClose={() => { setAutoBaseline(false); setDialog(null) }}
          width={880}
          footer={(
            <div className="dmcp-editor-actions">
              <button type="button" className="dmcp-action" onClick={() => { setAutoBaseline(false); setDialog(null) }}>{t('cancel')}</button>
              <button
                type="button"
                className="dmcp-action dmcp-primary"
                disabled={baselineBusy}
                onClick={confirmToolBaseline}
              >
                {baselineBusy ? t('baselineSaving') : baselineTime === null ? t('setToolBaseline') : t('markToolsRead')}
              </button>
            </div>
          )}
        >
          <div className="dmcp-tools-overview">
            <div className="dmcp-tools-overview-top">
              <input
                type="search"
                className="dmcp-tool-filter dmcp-tools-overview-search"
                value={toolOverviewQuery}
                placeholder={t('toolOverviewSearch')}
                aria-label={t('toolOverviewSearch')}
                onChange={(event) => {
                  const value = event.currentTarget.value
                  setToolOverviewQuery(value)
                }}
              />
              <span className="dmcp-tools-overview-count">
                {t('toolOverviewSummary').replace('{active}', String(toolOverviewTotal))}
              </span>
            </div>
            {baselineError !== null ? (
              <p className="dmcp-error-text" role="alert">{t('baselineFailed').replace('{message}', baselineError)}</p>
            ) : null}
            {hiddenError !== null ? <p className="dmcp-error-text" role="alert">{hiddenError}</p> : null}
            <p className="dmcp-hint">{overviewChangesText}</p>

            {toolOverviewAdded.length + toolOverviewRemoved.length > 0 ? (
              <section className="dmcp-tool-changes">
                <h4 className="dmcp-section-title">{t('toolChangesTitle')}</h4>
                <ul className="dmcp-tool-change-list">
                  {toolOverviewAdded.map(change => {
                    const activatedAt = activationTimeOf(change.serverName, change.name)
                    return (
                      <li key={`added:${trialKey(change.serverName, change.name)}`} className="dmcp-tool-change">
                        <div className="dmcp-tool-change-head">
                          <Badge tone="ok" label={t('toolAdded')} />
                          <code className="dmcp-tool-name">{change.name}</code>
                          <span className="dmcp-tool-change-server">{change.serverName}</span>
                          <span className="dmcp-tool-activated">
                            {activatedAt === null
                              ? t('toolActivationUnknown')
                              : t('toolActivatedAt').replace('{time}', formatLocalTime(activatedAt))}
                          </span>
                        </div>
                      </li>
                    )
                  })}
                  {toolOverviewRemoved.map(change => {
                    const activatedAt = activationTimeOf(change.serverName, change.name)
                    return (
                      <li
                        key={`removed:${trialKey(change.serverName, change.name)}`}
                        className="dmcp-tool-change"
                        data-removed="true"
                      >
                        <div className="dmcp-tool-change-head">
                          <Badge tone="warn" label={t('toolRemoved')} />
                          <code className="dmcp-tool-name">{change.name}</code>
                          <span className="dmcp-tool-change-server">{change.serverName}</span>
                          <span className="dmcp-tool-activated">
                            {activatedAt === null
                              ? t('toolActivationUnknown')
                              : t('toolActivatedAt').replace('{time}', formatLocalTime(activatedAt))}
                          </span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </section>
            ) : null}

            <section className="dmcp-tool-groups">
              <h4 className="dmcp-section-title">{t('currentTools')}</h4>
              {toolOverviewEmpty && overviewNeedle === '' ? (
                <p className="dmcp-status">{t('toolOverviewEmpty')}</p>
              ) : toolOverviewGroups.length === 0 ? (
                <p className="dmcp-status">{t('toolOverviewNoMatch')}</p>
              ) : (
                <div className="dmcp-tool-groups-list">
                  {toolOverviewGroups.map(({ row, tools, activeCount }) => (
                    <section key={row.view.serverName} className="dmcp-tool-group">
                      <header className="dmcp-tool-group-head">
                        <div className="dmcp-tool-group-ident">
                          <code className="dmcp-tool-group-name">{row.view.serverName}</code>
                          <span className="dmcp-tool-group-count">
                            {t('toolCountLabel').replace('{count}', String(activeCount))}
                          </span>
                        </div>
                      </header>
                      {tools.length === 0 ? (
                        <p className="dmcp-status">{t('toolOverviewNoMatch')}</p>
                      ) : (
                        <ul className="dmcp-tools">
                          {tools.map(tool => {
                            const isAdded = addedToolKeys.has(trialKey(row.view.serverName, tool.name))
                            const activatedAt = activationTimeOf(row.view.serverName, tool.name)
                            return (
                              <li key={tool.name} className="dmcp-tool">
                                <div className="dmcp-tool-row">
                                  <code className="dmcp-tool-name">{tool.name}</code>
                                  <span className="dmcp-tool-badges">
                                    {isAdded ? <Badge tone="ok" label={t('toolAdded')} /> : null}
                                    <span className="dmcp-tool-activated">
                                      {activatedAt === null
                                        ? t('toolActivationUnknown')
                                        : t('toolActivatedAt').replace('{time}', formatLocalTime(activatedAt))}
                                    </span>
                                  </span>
                                  <label className="dmcp-tool-toggle" title={t('toolVisibleHint')}>
                                    <input
                                      type="checkbox"
                                      checked={!tool.hidden}
                                      disabled={hiddenBusy[trialKey(row.view.serverName, tool.name)] === true}
                                      onChange={event => {
                                        doToggleHidden(row.view.serverName, tool.name, !event.currentTarget.checked)
                                      }}
                                    />
                                    <span>{tool.hidden ? t('toolHidden') : t('toolVisible')}</span>
                                  </label>
                                </div>
                                {tool.description !== '' ? (
                                  <span className="dmcp-tool-description" title={tool.description}>{tool.description}</span>
                                ) : null}
                              </li>
                            )
                          })}
                        </ul>
                      )}
                    </section>
                  ))}
                </div>
              )}
            </section>
            <p className="dmcp-hint">{overviewFootnote}</p>
          </div>
        </Modal>
      ) : null}

      {selectedRow !== undefined ? (
        <Modal
          title={selectedRow.view.serverName}
          closeLabel={t('cancel')}
          onClose={() => { setSelected(null) }}
          width={860}
        >
          {detailBody(selectedRow)}
        </Modal>
      ) : null}

      {removeArm !== null && model !== undefined ? (() => {
        const row = model.servers.find(item => item.view.serverName === removeArm)
        const id = row?.view.entryId.startsWith('managed:') ? row.view.entryId.slice('managed:'.length) : null
        if (row === undefined || id === null) return null
        return (
          <Modal
            title={t('confirmDeleteTitle')}
            closeLabel={t('cancel')}
            onClose={() => { if (managedBusy[id] !== true) setRemoveArm(null) }}
            width={440}
            footer={(
              <div className="dmcp-editor-actions">
                <button type="button" className="dmcp-action" disabled={managedBusy[id] === true} onClick={() => { setRemoveArm(null) }}>{t('cancel')}</button>
                <button type="button" className="dmcp-action dmcp-danger" disabled={managedBusy[id] === true} onClick={() => { deleteManagedServer(id, row.view.serverName) }}>
                  {managedBusy[id] === true ? t('saving') : t('confirmDelete')}
                </button>
              </div>
            )}
          >
            <p className="dmcp-status">{t('removeConfirm')}</p>
            <p className="dmcp-delete-target"><strong>{row.view.serverName}</strong></p>
            {managedError[id] !== undefined && managedError[id] !== '' ? <p className="dmcp-error-text" role="alert">{managedError[id]}</p> : null}
          </Modal>
        )
      })() : null}

      {editor !== null ? (
        <Modal
          title={editor.view === null ? t('editorTitleAdd') : t('editorTitleEdit').replace('{name}', editor.view.serverName)}
          closeLabel={t('cancel')}
          closeDisabled={editorBusy}
          onClose={() => { setEditor(null); setEditorBusy(false); reload() }}
          width={720}
        >
          <ServerEditor
            t={t}
            view={editor.view}
            entryId={editor.entryId}
            writeEnabled={model?.writeEnabled ?? false}
            actions={{ saveManaged, testConnection }}
            onClose={() => { setEditor(null); setEditorBusy(false); reload() }}
            onWritten={() => { reload() }}
            onBusyChange={setEditorBusy}
          />
        </Modal>
      ) : null}
      </PanelBoundary>
    </div>
  )
}

/** One tone-colored badge chip. The label is visible text, so no `role="img"`
 * or `aria-label`: screen readers announce it exactly once. */
function Badge({ tone, label }: { readonly tone: BadgeTone; readonly label: string }): ReactNode {
  return (
    <span className="dmcp-badge" data-tone={tone} title={label}>
      <span className="dmcp-dot" aria-hidden="true" />
      {label}
    </span>
  )
}

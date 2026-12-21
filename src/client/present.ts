/**
 * Pure presentation for the MCP settings tab: maps the wire snapshot onto
 * render-ready rows and badge codes. No I/O, no clock, no random — a session
 * replay or a test may call it any number of times and get the same result.
 * Localization happens in the component through the locale dictionaries;
 * this module emits stable codes only.
 *
 * @module dsh-mcp-workbench/client/present
 */

import type { McpPanelSnapshot, McpServerView, McpProbeView } from '../wire.ts'

/** Badge tones the stylesheet understands. */
export type BadgeTone = 'ok' | 'warn' | 'error' | 'muted'

/** Render-ready server row plus derived badge facts. */
export interface PresentedServerRow {
  /** The wire server view, unchanged. */
  readonly view: McpServerView
  /** Badge tone for the connection state. */
  readonly tone: BadgeTone
  /** Badge code: `disabled` | `failed` | a connection phase | `unknown`. */
  readonly badge: 'disabled' | 'failed' | 'connecting' | 'connected' | 'waiting' | 'exhausted' | 'disposed' | 'unknown'
  /** Whether the row shows an error badge (sanitized `lastError` present). */
  readonly hasError: boolean
  /** Display form of the reconnect count (`-1` → null = dash). */
  readonly reconnects: number | null
  /** Whole seconds since the last upstream event; `null` = never observed. */
  readonly ageSeconds: number | null
  /** Whether the attempt/maxAttempts pair is displayable (either is known). */
  readonly hasAttemptBudget: boolean
  /** Whether any `mcp__<server>__*` tool is registered (a post-handshake fact). */
  readonly hasTools: boolean
}

/** Render-ready probe row. */
export interface PresentedProbeRow {
  /** The wire probe view, unchanged. */
  readonly view: McpProbeView
  /** Badge tone for the probe state. */
  readonly tone: BadgeTone
  /** Badge code for the probe state. */
  readonly badge: 'running' | 'completed' | 'failed' | 'killed' | 'stopping' | 'unknown'
}

/** Counts for the panel summary line. */
export interface PanelSummary {
  /** Servers shown in the tab. */
  readonly total: number
  /** Servers whose connection badge reads `connected`. */
  readonly connected: number
  /** Servers whose connection badge reads `failed` or `exhausted`. */
  readonly errored: number
  /**
   * Servers with at least one registered `mcp__<server>__*` tool. The client
   * syncs tools only after a successful handshake, so this is the one
   * connection-shaped fact available without the upstream status seam.
   */
  readonly withTools: number
  /** Servers with no registered tools (not connected, or tool sync failed). */
  readonly withoutTools: number
  /** Registered tools summed across the rows. */
  readonly toolTotal: number
}

/** The complete render-ready tab model. */
export interface PresentedMcpPanel {
  /** Servers in snapshot order. */
  readonly servers: readonly PresentedServerRow[]
  /** Probes in snapshot order (newest first). */
  readonly probes: readonly PresentedProbeRow[]
  /** Whether the snapshot carries any server rows. */
  readonly empty: boolean
  /** Whether connection fields came from upstream or are derived. */
  readonly observed: boolean
  /** Absolute profile patch-layer path for the hint line, or null. */
  readonly patchFile: string | null
  /** Suggested refresh interval in ms (`0` = on demand only). */
  readonly refreshIntervalMs: number
  /** Current tools compared with the last confirmed baseline. */
  readonly toolChanges: McpPanelSnapshot['toolChanges']
  /** First activation time per tool. */
  readonly toolActivations: McpPanelSnapshot['toolActivations']
  /** Resources/Prompts availability (feature-detected upstream catalog seam). */
  readonly capabilities: McpPanelSnapshot['capabilities']
  /** Trial console policy and limits. */
  readonly trial: McpPanelSnapshot['trial']
  /** Whether profile-patch writes are allowed at all. */
  readonly writeEnabled: boolean
}

/**
 * Derive the connection badge for one server row. Order matters: the entry
 * being disabled or its fiber failed is a configuration fact that beats the
 * (derived or upstream) connection phase.
 *
 * @param view - the assembled server view.
 * @returns the badge code and tone.
 */
export function connectionBadge(view: McpServerView): { badge: PresentedServerRow['badge']; tone: BadgeTone } {
  // A leftover namespace (foreign mcp__ tools, no loader row) is unconfigured,
  // not disabled: its config facts do not exist, so it reads "unknown".
  if (view.entryId === '') return { badge: 'unknown', tone: 'muted' }
  if (!view.enabled) return { badge: 'disabled', tone: 'muted' }
  if (view.fiberPhase === 'failed') return { badge: 'failed', tone: 'error' }
  switch (view.phase) {
    case 'connected': return { badge: 'connected', tone: 'ok' }
    case 'connecting':
    case 'waiting': return { badge: view.phase, tone: 'warn' }
    case 'exhausted': return { badge: 'exhausted', tone: 'error' }
    case 'disposed': return { badge: 'disposed', tone: 'muted' }
    default: return probeDerivedBadge(view)
  }
}

/**
 * Fallback for a row the upstream seam never reported.
 *
 * The shipped `mcp/status` seam is optional, and a Streamable HTTP transport
 * has no heartbeat, so an unreported row would otherwise stay grey forever.
 * The console's own probe is the only fact that can colour it: it answers the
 * question the dot asks ("is this reachable now?"), whereas the registered tool
 * count is history and keeps claiming a dead transport's tools.
 *
 * @param view - the assembled server view.
 * @returns the probe-derived badge and tone, or muted when never probed.
 */
function probeDerivedBadge(view: McpServerView): { badge: PresentedServerRow['badge']; tone: BadgeTone } {
  switch (view.probeState) {
    case 'reachable': return { badge: 'connected', tone: 'ok' }
    case 'unreachable': return { badge: 'exhausted', tone: 'error' }
    default: return { badge: 'unknown', tone: 'muted' }
  }
}

/** Badge for one probe state. */
export function probeBadge(status: McpProbeView['status']): { badge: PresentedProbeRow['badge']; tone: BadgeTone } {
  switch (status) {
    case 'completed': return { badge: 'completed', tone: 'ok' }
    case 'running': return { badge: 'running', tone: 'warn' }
    case 'stopping': return { badge: 'stopping', tone: 'warn' }
    case 'failed': return { badge: 'failed', tone: 'error' }
    case 'killed': return { badge: 'killed', tone: 'muted' }
    // Registry states outside the panel vocabulary: never throw on render.
    default: return { badge: 'unknown', tone: 'muted' }
  }
}

/**
 * Project the wire snapshot onto render-ready rows.
 *
 * @param snapshot - the `mcpWorkbench/status` value.
 * @param now - epoch ms anchor for age computations (keeps the fold pure).
 * @returns the tab model.
 */
export function presentMcpPanel(snapshot: McpPanelSnapshot, now = Date.now()): PresentedMcpPanel {
  // The newest settled probe per server, folded into the view it describes so
  // the badge can fall back to it when the upstream seam reported nothing.
  const probed = new Set<string>()
  const latestProbe = new Map<string, 'reachable' | 'unreachable'>()
  for (const probe of snapshot.probes) {
    if (probe.status === 'running' || probed.has(probe.serverName)) continue
    probed.add(probe.serverName)
    latestProbe.set(probe.serverName, probe.status === 'completed' ? 'reachable' : 'unreachable')
  }
  const servers = snapshot.servers.map((raw): PresentedServerRow => {
    const probeState = latestProbe.get(raw.serverName)
    const view = probeState === undefined || raw.phase !== 'unknown' ? raw : { ...raw, probeState }
    const { badge, tone } = connectionBadge(view)
    return {
      view,
      badge,
      tone,
      hasError: view.lastError !== null && view.lastError !== '',
      reconnects: view.reconnectCount < 0 ? null : view.reconnectCount,
      ageSeconds: view.observedAt === null ? null : Math.max(0, Math.floor((now - view.observedAt) / 1000)),
      hasAttemptBudget: view.attempt >= 0 || view.maxAttempts > 0,
      hasTools: view.tools.length > 0,
    }
  })
  const probes = snapshot.probes.map((view): PresentedProbeRow => {
    const { badge, tone } = probeBadge(view.status)
    return { view, badge, tone }
  })
  return {
    servers,
    probes,
    empty: snapshot.servers.length === 0,
    observed: snapshot.observed,
    patchFile: snapshot.patchFile,
    refreshIntervalMs: snapshot.refreshIntervalMs,
    toolChanges: snapshot.toolChanges,
    toolActivations: snapshot.toolActivations,
    capabilities: snapshot.capabilities,
    trial: snapshot.trial,
    writeEnabled: snapshot.writeEnabled,
  }
}

/**
 * Count the summary facts for the tab header line. Counting is derived from
 * the same badge codes the cards show, so the line can never disagree with
 * the rows beneath it.
 *
 * @param servers - the presented server rows (typically the filtered list).
 * @returns the summary counts.
 */
export function summarizePanel(servers: readonly PresentedServerRow[]): PanelSummary {
  let connected = 0
  let errored = 0
  let withTools = 0
  let toolTotal = 0
  for (const row of servers) {
    if (row.badge === 'connected') connected += 1
    else if (row.badge === 'failed' || row.badge === 'exhausted') errored += 1
    if (row.hasTools) withTools += 1
    toolTotal += row.view.toolCount
  }
  return { total: servers.length, connected, errored, withTools, withoutTools: servers.length - withTools, toolTotal }
}

/**
 * Filter server rows by a case-insensitive substring match against the
 * server name or its display target. An empty query returns the rows
 * unchanged (stable identity, no copies).
 *
 * @param servers - the presented server rows.
 * @param query - the raw filter text.
 * @returns the matching rows.
 */
export function filterServers(servers: readonly PresentedServerRow[], query: string): readonly PresentedServerRow[] {
  const needle = query.trim().toLocaleLowerCase()
  if (needle === '') return servers
  return servers.filter(row =>
    row.view.serverName.toLocaleLowerCase().includes(needle)
    || row.view.target.toLocaleLowerCase().includes(needle),
  )
}

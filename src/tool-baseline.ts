/**
 * Durable baseline for the panel's "what changed?" tool view.
 *
 * The baseline is the tool list the user last confirmed (or the first list
 * viewed). `diffToolChanges` compares the CURRENT registry against it, but
 * only for servers whose list is authoritative right now: a disabled or
 * unreachable row keeps stale registrations in the registry, and reporting
 * those as removals (or their reconnect as additions) would be false news.
 * `buildToolBaseline` mirrors that rule when the user marks the list as read,
 * keeping the previous entries unchanged for rows that are not authoritative
 * at that moment.
 *
 * Pure diff/baseline functions plus an atomic JSON store below DSH_HOME.
 *
 * @module dsh-mcp-workbench/tool-baseline
 */

import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  McpServerView,
  McpToolChangeView,
  McpToolChangesView,
} from './wire.ts'
import { isToolListCurrent } from './tool-authority.ts'

export { isToolListCurrent, type ToolAuthorityFacts } from './tool-authority.ts'

/** One tool remembered by the baseline. */
export interface ToolBaselineEntry {
  /** Public tool name (`mcp__<server>__<raw>`). */
  readonly name: string
  /** Description captured when the baseline was recorded. */
  readonly description: string
}

/** Durable, user-confirmed tool list grouped by server namespace. */
export interface ToolBaseline {
  /** Store format version. */
  readonly version: 1
  /** Epoch ms when the user last confirmed the list. */
  readonly confirmedAt: number
  /** Tools per server namespace; servers with no tools are omitted. */
  readonly servers: Readonly<Record<string, readonly ToolBaselineEntry[]>>
}

/** Locate this plugin's private tool baseline below DSH_HOME (defaults to ~/.dsh). */
export function toolBaselinePath(home?: string): string {
  const configured = home ?? process.env.DSH_HOME
  const root = configured !== undefined && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh')
  return join(root, 'mcp-workbench', 'tool-baseline.json')
}

/**
 * Compare the current registry against the saved baseline. Returns no changes
 * when no baseline exists yet (the first view records one instead).
 */
export function diffToolChanges(
  servers: readonly McpServerView[],
  baseline: ToolBaseline | null,
): McpToolChangesView {
  if (baseline === null) return { baselineConfirmedAt: null, added: [], removed: [] }
  const added: McpToolChangeView[] = []
  const removed: McpToolChangeView[] = []
  for (const server of servers) {
    if (!isToolListCurrent(server)) continue
    const previous = entriesFor(baseline.servers, server.serverName)
    const previousNames = new Set(previous.map(entry => entry.name))
    const currentNames = new Set(server.tools.map(tool => tool.name))
    for (const tool of server.tools) {
      if (!previousNames.has(tool.name)) {
        added.push({ serverName: server.serverName, name: tool.name, description: tool.description })
      }
    }
    for (const entry of previous) {
      if (!currentNames.has(entry.name)) {
        removed.push({ serverName: server.serverName, name: entry.name, description: entry.description })
      }
    }
  }
  added.sort(compareChanges)
  removed.sort(compareChanges)
  return { baselineConfirmedAt: baseline.confirmedAt, added, removed }
}

/**
 * Build the next baseline from the current snapshot. Authoritative rows
 * replace their entry; non-authoritative rows keep their previous entry
 * unchanged so a temporary outage can neither erase the reference list nor
 * quietly absorb tools that were never shown as additions. A first baseline
 * omits non-authoritative rows; they will be compared once they become live.
 * Rows no longer configured are dropped.
 */
export function buildToolBaseline(
  servers: readonly McpServerView[],
  previous: ToolBaseline | null,
  confirmedAt: number,
): ToolBaseline {
  const next = Object.create(null) as Record<string, readonly ToolBaselineEntry[]>
  for (const server of [...servers].sort((left, right) => left.serverName < right.serverName ? -1 : 1)) {
    const current = server.tools
      .map(tool => ({ name: tool.name, description: tool.description }))
      .sort(compareEntries)
    const prior = previous === null ? [] : entriesFor(previous.servers, server.serverName)
    const entries = isToolListCurrent(server) ? current : prior
    if (entries.length > 0) next[server.serverName] = entries
  }
  return { version: 1, confirmedAt, servers: next }
}

/** Total tools captured by a baseline. */
export function countBaselineTools(baseline: ToolBaseline): number {
  let total = 0
  for (const entries of Object.values(baseline.servers)) total += entries.length
  return total
}

/** Validate a parsed baseline document; malformed data throws instead of silently resetting. */
export function parseToolBaseline(value: unknown): ToolBaseline {
  if (!isRecord(value) || value['version'] !== 1) {
    throw new Error('MCP workbench tool baseline has an unsupported shape')
  }
  const confirmedAt = value['confirmedAt']
  if (!Number.isInteger(confirmedAt) || (confirmedAt as number) < 0) {
    throw new Error('MCP workbench tool baseline has an invalid confirmedAt')
  }
  if (!isRecord(value['servers'])) {
    throw new Error('MCP workbench tool baseline has an invalid servers map')
  }
  const servers = Object.create(null) as Record<string, readonly ToolBaselineEntry[]>
  for (const [serverName, rawEntries] of Object.entries(value['servers'])) {
    if (!Array.isArray(rawEntries)) {
      throw new Error(`MCP workbench tool baseline has an invalid entry list for ${serverName}`)
    }
    const seen = new Set<string>()
    const entries: ToolBaselineEntry[] = []
    for (const raw of rawEntries) {
      if (!isRecord(raw) || typeof raw['name'] !== 'string' || raw['name'] === '' || typeof raw['description'] !== 'string') {
        throw new Error(`MCP workbench tool baseline has an invalid tool entry for ${serverName}`)
      }
      if (seen.has(raw['name'])) {
        throw new Error(`MCP workbench tool baseline has duplicate tool ${raw['name']} for ${serverName}`)
      }
      seen.add(raw['name'])
      entries.push({ name: raw['name'], description: raw['description'] })
    }
    servers[serverName] = entries
  }
  return { version: 1, confirmedAt: confirmedAt as number, servers }
}

/** Load the baseline, or `null` when the file does not exist yet. */
export async function loadToolBaseline(path: string): Promise<ToolBaseline | null> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('MCP workbench tool baseline contains invalid JSON')
  }
  return parseToolBaseline(parsed)
}

/** Atomically write the baseline with owner-only permissions. */
export async function saveToolBaseline(path: string, baseline: ToolBaseline): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(baseline, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await chmod(temp, 0o600).catch(() => {})
    await rename(temp, path)
    await chmod(path, 0o600).catch(() => {})
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Own-property lookup so a legal `__proto__` server name stays an ordinary key. */
function entriesFor(
  servers: Readonly<Record<string, readonly ToolBaselineEntry[]>>,
  serverName: string,
): readonly ToolBaselineEntry[] {
  return Object.hasOwn(servers, serverName) ? (servers[serverName] ?? []) : []
}

function compareEntries(left: ToolBaselineEntry, right: ToolBaselineEntry): number {
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

function compareChanges(left: McpToolChangeView, right: McpToolChangeView): number {
  if (left.serverName !== right.serverName) return left.serverName < right.serverName ? -1 : 1
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
}

/**
 * First-activation timestamps for MCP tools that were actually active for the
 * model: the server was live and the tool was not hidden. Recorded once per
 * server/tool pair and kept across restarts; a tool hidden from the start gets
 * its timestamp the first time it becomes active, and a removed tool keeps its
 * previous timestamp so a compact change list can still show it.
 *
 * @module dsh-mcp-workbench/tool-activations
 */

import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { McpToolActivations } from './wire.ts'

/** Durable activation record, versioned for future migrations. */
export interface ToolActivations {
  /** Store format version. */
  readonly version: 1
  /** First activation times by server and tool. */
  readonly activations: McpToolActivations
}

/** Empty activation record. */
export function emptyToolActivations(): ToolActivations {
  return { version: 1, activations: Object.create(null) as McpToolActivations }
}

/** Locate the activation record below DSH_HOME (defaults to ~/.dsh). */
export function toolActivationsPath(home?: string): string {
  const configured = home ?? process.env.DSH_HOME
  const root = configured !== undefined && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh')
  return join(root, 'mcp-workbench', 'tool-activations.json')
}

/** First activation time for one tool, or null when never recorded. */
export function activationOf(
  activations: ToolActivations,
  serverName: string,
  toolName: string,
): number | null {
  if (!Object.hasOwn(activations.activations, serverName)) return null
  const tools = activations.activations[serverName]
  if (tools === undefined || !Object.hasOwn(tools, toolName)) return null
  return tools[toolName] ?? null
}

/** One currently active (live server, model-visible) tool. */
export interface ActiveToolRef {
  /** Server namespace. */
  readonly serverName: string
  /** Public tool name. */
  readonly name: string
}

/**
 * Record first activation times for the given active tools. Existing entries
 * are never rewritten; unchanged input returns the same object.
 */
export function recordActiveTools(
  current: ToolActivations,
  active: readonly ActiveToolRef[],
  at: number,
): { activations: ToolActivations; changed: boolean } {
  let changed = false
  // Null-prototype maps keep a legal `__proto__` server name as an ordinary
  // key instead of mutating Object.prototype.
  const next: Record<string, Record<string, number>> = Object.create(null) as Record<string, Record<string, number>>
  for (const [serverName, tools] of Object.entries(current.activations)) {
    const copy: Record<string, number> = Object.create(null) as Record<string, number>
    for (const [toolName, time] of Object.entries(tools)) copy[toolName] = time
    next[serverName] = copy
  }
  for (const tool of active) {
    const server = Object.hasOwn(next, tool.serverName)
      ? next[tool.serverName]!
      : (next[tool.serverName] = Object.create(null) as Record<string, number>)
    if (Object.hasOwn(server, tool.name)) continue
    server[tool.name] = at
    changed = true
  }
  return changed
    ? { activations: { version: 1, activations: next }, changed: true }
    : { activations: current, changed: false }
}

/** Validate a parsed activation record; malformed data throws instead of resetting silently. */
export function parseToolActivations(value: unknown): ToolActivations {
  if (!isRecord(value) || value['version'] !== 1 || !isRecord(value['activations'])) {
    throw new Error('MCP workbench tool activation store has an unsupported shape')
  }
  const activations: Record<string, Record<string, number>> = Object.create(null) as Record<string, Record<string, number>>
  for (const [serverName, rawTools] of Object.entries(value['activations'])) {
    if (serverName === '' || !isRecord(rawTools)) {
      throw new Error('MCP workbench tool activation store has an invalid server entry')
    }
    const tools: Record<string, number> = Object.create(null) as Record<string, number>
    for (const [toolName, rawTime] of Object.entries(rawTools)) {
      if (toolName === '' || !Number.isInteger(rawTime) || (rawTime as number) < 0) {
        throw new Error(`MCP workbench tool activation store has an invalid activation time for ${serverName}/${toolName}`)
      }
      tools[toolName] = rawTime as number
    }
    activations[serverName] = tools
  }
  return { version: 1, activations }
}

/** Load activation times; a missing file is an empty record. */
export async function loadToolActivations(path: string): Promise<ToolActivations> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return emptyToolActivations()
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('MCP workbench tool activation store contains invalid JSON')
  }
  return parseToolActivations(parsed)
}

/** Atomically write activation times with owner-only permissions. */
export async function saveToolActivations(path: string, activations: ToolActivations): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(activations, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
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

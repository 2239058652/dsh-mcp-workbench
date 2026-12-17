/**
 * Durable rows owned by the MCP workbench. These are deliberately separate
 * from Loader entries: the plugin is the owner of their lifecycle, while
 * `McpClientHost` remains the only MCP transport/runtime implementation.
 */

import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** One JSON-safe server record. Secret fields are credential references, never values. */
export interface ManagedServerRecord {
  readonly id: string
  readonly config: Record<string, unknown>
  readonly credentials: Readonly<Record<string, string>>
  /** Omitted in older records; enabled by default for backward compatibility. */
  readonly enabled?: boolean
  /** CredentialRefs created by this plugin (external refs are never included). */
  readonly ownedCredentials?: readonly string[]
  /** A deletion was interrupted while removing owned CredentialRefs. */
  readonly credentialCleanupPending?: boolean
}

interface StoreDocument {
  readonly version: 1
  readonly servers: readonly ManagedServerRecord[]
}

/** Locate this plugin's private state below DSH_HOME (defaults to ~/.dsh). */
export function managedServersPath(home?: string): string {
  const configured = home ?? process.env.DSH_HOME
  const root = configured !== undefined && configured.trim() !== ''
    ? configured.trim()
    : join(homedir(), '.dsh')
  return join(root, 'mcp-workbench', 'servers.json')
}

/**
 * Serial, atomic JSON store for plugin-managed connections.
 * A malformed existing file is an error: silently treating it as empty could
 * make a subsequent save erase the user's managed server list.
 */
export class ManagedServerStore {
  private queue: Promise<void> = Promise.resolve()
  private loaded: Promise<ManagedServerRecord[]> | undefined

  constructor(private readonly path: string) {}

  /** Load and validate the store once. */
  async list(): Promise<readonly ManagedServerRecord[]> {
    this.loaded ??= this.read()
    return (await this.loaded).map(cloneRecord)
  }

  /** Insert a unique row. */
  async insert(record: ManagedServerRecord): Promise<void> {
    await this.change(rows => {
      if (rows.some(row => row.id === record.id)) throw new Error(`Managed MCP server already exists: ${record.id}`)
      rows.push(cloneRecord(record))
    })
  }

  /** Replace one existing row, preserving order. */
  async replace(id: string, record: ManagedServerRecord): Promise<void> {
    await this.change(rows => {
      const index = rows.findIndex(row => row.id === id)
      if (index < 0) throw new Error(`Managed MCP server not found: ${id}`)
      if (id !== record.id && rows.some(row => row.id === record.id)) throw new Error(`Managed MCP server already exists: ${record.id}`)
      rows[index] = cloneRecord(record)
    })
  }

  /** Remove one row. */
  async remove(id: string): Promise<ManagedServerRecord> {
    let removed: ManagedServerRecord | undefined
    await this.change(rows => {
      const index = rows.findIndex(row => row.id === id)
      if (index < 0) throw new Error(`Managed MCP server not found: ${id}`)
      removed = rows.splice(index, 1)[0]
    })
    if (removed === undefined) throw new Error(`Managed MCP server not found: ${id}`)
    return cloneRecord(removed)
  }

  private async change(mutator: (rows: ManagedServerRecord[]) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const rows = await this.read()
      mutator(rows)
      await this.write(rows)
      this.loaded = Promise.resolve(rows)
    })
    this.queue = run.then(() => undefined, () => undefined)
    await run
  }

  private async read(): Promise<ManagedServerRecord[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return []
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('MCP workbench server store contains invalid JSON; no changes were made')
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['servers'])) {
      throw new Error('MCP workbench server store has an unsupported shape; no changes were made')
    }
    const seen = new Set<string>()
    const rows: ManagedServerRecord[] = []
    for (const row of parsed['servers']) {
      if (!isRecord(row) || typeof row['id'] !== 'string' || !isRecord(row['config']) || !isRecord(row['credentials'])
        || (row['enabled'] !== undefined && typeof row['enabled'] !== 'boolean')
        || (row['ownedCredentials'] !== undefined && (!Array.isArray(row['ownedCredentials'])
          || row['ownedCredentials'].some(ref => typeof ref !== 'string' || !isWorkbenchCredentialRef(ref))))
        || (row['credentialCleanupPending'] !== undefined && typeof row['credentialCleanupPending'] !== 'boolean')) {
        throw new Error('MCP workbench server store has an invalid row; no changes were made')
      }
      if (seen.has(row['id'])) throw new Error('MCP workbench server store has duplicate ids; no changes were made')
      seen.add(row['id'])
      for (const value of Object.values(row['credentials'])) {
        if (typeof value !== 'string') throw new Error('MCP workbench server store has an invalid credential reference; no changes were made')
      }
      rows.push(cloneRecord(row as unknown as ManagedServerRecord))
    }
    return rows
  }

  private async write(rows: readonly ManagedServerRecord[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    const body: StoreDocument = { version: 1, servers: rows.map(cloneRecord) }
    const temp = `${this.path}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`
    try {
      await writeFile(temp, `${JSON.stringify(body, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await chmod(temp, 0o600).catch(() => {})
      await rename(temp, this.path)
      await chmod(this.path, 0o600).catch(() => {})
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }
}

function cloneRecord(record: ManagedServerRecord): ManagedServerRecord {
  return {
    id: record.id,
    config: structuredClone(record.config),
    credentials: { ...record.credentials },
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.ownedCredentials === undefined ? {} : { ownedCredentials: [...record.ownedCredentials] }),
    ...(record.credentialCleanupPending === undefined ? {} : { credentialCleanupPending: record.credentialCleanupPending }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWorkbenchCredentialRef(value: string): boolean {
  return /^MCP_WORKBENCH_[A-F0-9]{32}$/u.test(value)
}

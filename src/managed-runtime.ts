/** Dynamic MCP instance ownership backed by the official dsh-mcp-client host. */

import type { Context } from '@deepseek-ai/cordis'
import { ManagedServerStore, type ManagedServerRecord } from './managed-store.ts'

interface ManagedInstance {
  readonly ready: Promise<ManagedStatusHandle>
  dispose(): Promise<unknown>
}

interface ManagedStatusHandle {
  current(): unknown
  onChange?(listener: (status: unknown) => void): () => void
}

interface ManagedHost {
  validate(input: Record<string, unknown>, path: readonly string[]): unknown
  mount(config: unknown): ManagedInstance
  probe(config: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown>
}

interface ManagedContext {
  get(key: string): unknown
  loader?: { entries(): Iterable<{ options: { name: string; config?: unknown } }> }
}

const CLIENT_PACKAGE: string = '@deepseek-ai/dsh-mcp-client'

/** One manager owns its mounted instances and tears them down with its Fiber. */
export class ManagedMcpRuntime {
  private readonly instances = new Map<string, ManagedInstance>()
  private readonly records = new Map<string, ManagedServerRecord>()
  private readonly statuses = new Map<string, unknown>()
  private readonly unsubscribers = new Map<string, () => void>()
  private readonly host: ManagedHost
  private started = false
  private operationQueue: Promise<void> = Promise.resolve()

  constructor(private readonly ctx: Context, private readonly store: ManagedServerStore) {
    const host = (ctx as unknown as ManagedContext).get('mcpClientHost')
    if (host === undefined || typeof host !== 'object' || host === null) {
      throw new Error('dsh-mcp-workbench: official mcpClientHost is unavailable')
    }
    this.host = host as ManagedHost
  }

  /** Mount every persisted server exactly once; invalid rows remain persisted and are reported. */
  async start(): Promise<void> {
    if (this.started) return
    await this.withLock(async () => {
      if (this.started) return
      const records = await this.store.list()
      this.statuses.clear()
      this.records.clear()
      // Detect namespace conflicts before connecting any server. Startup order
      // must not decide which duplicate namespace wins.
      const owners = new Map<string, string>()
      for (const record of records) {
        try {
          const name = this.resolve(record.config).serverName
          const previous = owners.get(name)
          if (previous !== undefined) throw new Error(`MCP serverName is duplicated by managed records ${previous} and ${record.id}: ${name}`)
          owners.set(name, record.id)
          await this.assertUnique(record.id, name)
        } catch (error) {
          this.statuses.set(record.id, { phase: 'failed', error: messageOf(error) })
        }
      }
      this.started = true
      for (const record of records) {
        this.records.set(record.id, record)
        if (this.statuses.has(record.id)) continue
        if (record.enabled === false) {
          this.statuses.set(record.id, { state: 'disabled' })
          continue
        }
        try {
          await this.mount(record)
        } catch (error) {
          this.statuses.set(record.id, { phase: 'failed', error: messageOf(error) })
        }
      }
    })
  }

  /** Add a server: validate before persisting, then mount it. */
  async add(record: ManagedServerRecord): Promise<void> {
    return this.withLock(async () => {
      const enabledRecord: ManagedServerRecord = { ...record, enabled: record.enabled !== false }
      const config = this.resolve(record.config)
      await this.assertUnique(record.id, config.serverName)
      await this.store.insert(enabledRecord)
      this.records.set(record.id, enabledRecord)
      if (enabledRecord.enabled === false) {
        this.statuses.set(record.id, { state: 'disabled' })
        return
      }
      try {
        await this.mountResolved(record.id, config)
      } catch (error) {
        // If activation cleanup itself failed, keep both the durable row and
        // the tracked instance: deleting its config would orphan a possibly
        // live transport which this runtime still needs to dispose.
        if (this.instances.has(record.id)) throw error
        try {
          await this.store.remove(record.id)
          this.records.delete(record.id)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'MCP server mount failed and its persisted row could not be rolled back')
        }
        throw error
      }
    })
  }

  /** Replace config without overlapping old and new instances. */
  async edit(id: string, next: ManagedServerRecord): Promise<void> {
    return this.withLock(async () => {
      const current = (await this.store.list()).find(record => record.id === id)
      if (current === undefined) throw new Error(`Managed MCP server not found: ${id}`)
      if (next.id !== id) throw new Error('Managed MCP server id cannot be changed')
      const nextRecord: ManagedServerRecord = { ...next, enabled: current.enabled !== false }
      const config = this.resolve(next.config)
      await this.assertUnique(id, config.serverName)
      await this.disposeOne(id)
      try {
      await this.store.replace(id, nextRecord)
      this.records.set(id, nextRecord)
      } catch (error) {
        if (current.enabled === false) {
          this.statuses.set(id, { state: 'disabled' })
          throw error
        }
        try {
          await this.mount(current)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'MCP server edit could not be persisted and its previous connection could not be restored')
        }
        throw error
      }
      if (nextRecord.enabled === false) {
        this.statuses.set(id, { state: 'disabled' })
        return
      }
      try {
        await this.mountResolved(id, config)
      } catch (error) {
        if (this.instances.has(id)) throw error
        try {
          await this.store.replace(id, current)
          this.records.set(id, current)
          await this.mount(current)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'MCP server edit failed and the previous connection could not be restored')
        }
        throw error
      }
    })
  }

  /** Enable or disable one managed server without changing its configuration. */
  async setEnabled(id: string, enabled: boolean): Promise<void> {
    return this.withLock(async () => {
      const current = (await this.store.list()).find(record => record.id === id)
      if (current === undefined) throw new Error(`Managed MCP server not found: ${id}`)
      if ((current.enabled !== false) === enabled) return
      const next: ManagedServerRecord = { ...current, enabled }
      if (!enabled) {
        await this.disposeOne(id)
        try {
          await this.store.replace(id, next)
          this.records.set(id, next)
          this.statuses.set(id, { state: 'disabled' })
        } catch (error) {
          try { await this.mount(current) }
          catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Disabling the MCP server failed and its connection could not be restored') }
          throw error
        }
        return
      }
      const config = this.resolve(current.config)
      await this.assertUnique(id, config.serverName)
      await this.store.replace(id, next)
      this.records.set(id, next)
      try {
        await this.mountResolved(id, config)
      } catch (error) {
        if (this.instances.has(id)) throw error
        try {
          await this.store.replace(id, current)
          this.records.set(id, current)
          this.statuses.set(id, { state: 'disabled' })
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Enabling the MCP server failed and the disabled state could not be restored')
        }
        throw error
      }
    })
  }

  /** Forget refs already unset after a successful managed-config edit. */
  async forgetOwnedCredentials(id: string, refs: readonly string[]): Promise<void> {
    return this.withLock(async () => {
      const current = this.records.get(id)
      if (current === undefined) throw new Error(`Managed MCP server not found: ${id}`)
      const forgotten = new Set(refs)
      const next: ManagedServerRecord = {
        ...current,
        ownedCredentials: (current.ownedCredentials ?? []).filter(ref => !forgotten.has(ref)),
      }
      await this.store.replace(id, next)
      this.records.set(id, next)
    })
  }

  /** Remove from durable storage and then dispose/unregister its DSH tools. */
  async remove(id: string): Promise<void> {
    return this.withLock(async () => {
      const record = (await this.store.list()).find(item => item.id === id)
      if (record === undefined) throw new Error(`Managed MCP server not found: ${id}`)
      await this.disposeOne(id)
      try {
        await this.store.remove(id)
        this.records.delete(id)
      } catch (error) {
        if (record.enabled === false) {
          this.statuses.set(id, { state: 'disabled' })
          throw error
        }
        try {
          await this.mount(record)
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'MCP server removal failed and its connection could not be restored')
        }
        throw error
      }
    })
  }

  /** Restart one managed connection without changing its durable row. */
  async reload(id: string): Promise<void> {
    return this.withLock(async () => {
      const record = this.records.get(id)
      if (record === undefined) throw new Error(`Managed MCP server not found: ${id}`)
      if (record.enabled === false) throw new Error(`Managed MCP server is disabled: ${id}`)
      await this.disposeOne(id)
      await this.mount(record)
    })
  }

  /** Current status handle value for a managed server. */
  status(id: string): unknown {
    return this.statuses.get(id)
  }

  /** Probe a managed row through the official client without disturbing its live instance. */
  async probe(id: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const record = this.records.get(id)
    if (record === undefined) throw new Error(`Managed MCP server not found: ${id}`)
    return this.host.probe(this.resolve(record.config), { timeoutMs, ...(signal === undefined ? {} : { signal }) })
  }

  /**
   * Probe an unsaved config through the official client without storing or
   * mounting it. Template expansion and validation follow the same path as a
   * real mount, so kept credential references resolve for the test.
   */
  async probeConfig(config: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return this.host.probe(this.resolve(config), { timeoutMs, ...(signal === undefined ? {} : { signal }) })
  }

  /** All persisted rows currently loaded by this runtime, in creation order. */
  list(): readonly ManagedServerRecord[] {
    return [...this.records.values()].map(record => ({
      ...record,
      config: structuredClone(record.config),
      credentials: { ...record.credentials },
      ...(record.ownedCredentials === undefined ? {} : { ownedCredentials: [...record.ownedCredentials] }),
    }))
  }

  /** Shut down all connections; called from the owning plugin's effect. */
  async dispose(): Promise<void> {
    await this.withLock(async () => {
      const errors: unknown[] = []
      for (const id of [...this.instances.keys()]) {
        try {
          await this.disposeOne(id)
        } catch (error) {
          errors.push(error)
        }
      }
      this.started = false
      if (errors.length > 0) throw new AggregateError(errors, 'One or more managed MCP connections failed to dispose')
    })
  }

  private resolve(input: Record<string, unknown>): Record<string, unknown> & { serverName: string } {
    const config = this.host.validate({ ...input, expandTemplates: true }, ['mcp-workbench', String(input['serverName'] ?? 'server')])
    if (typeof config !== 'object' || config === null || typeof (config as Record<string, unknown>)['serverName'] !== 'string') {
      throw new Error('dsh-mcp-workbench: official MCP host returned an invalid resolved config')
    }
    return config as Record<string, unknown> & { serverName: string }
  }

  private async mount(record: ManagedServerRecord): Promise<void> {
    await this.mountResolved(record.id, this.resolve(record.config))
  }

  private async mountResolved(id: string, config: Record<string, unknown> & { serverName: string }): Promise<void> {
    if (this.instances.has(id)) throw new Error(`Managed MCP server is already mounted: ${id}`)
    for (const [otherId, record] of this.records) {
      if (otherId === id) continue
      const other = this.resolve(record.config)
      if (other.serverName === config.serverName) throw new Error(`MCP serverName is already mounted: ${config.serverName}`)
    }
    const instance = this.host.mount(config)
    this.instances.set(id, instance)
    try {
      const handle = await instance.ready
      this.statuses.set(id, handle.current())
      const unsubscribe = handle.onChange?.(status => { this.statuses.set(id, status) })
      if (unsubscribe !== undefined) this.unsubscribers.set(id, unsubscribe)
    } catch (error) {
      try {
        await instance.dispose()
        this.instances.delete(id)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'MCP server activation failed and its cleanup is still pending')
      }
      throw error
    }
  }

  private async disposeOne(id: string): Promise<void> {
    const instance = this.instances.get(id)
    if (instance !== undefined) await instance.dispose()
    this.unsubscribers.get(id)?.()
    this.unsubscribers.delete(id)
    this.instances.delete(id)
    this.statuses.delete(id)
  }

  private async assertUnique(id: string, serverName: unknown): Promise<void> {
    if (typeof serverName !== 'string' || serverName === '') throw new Error('Managed MCP server requires serverName')
    for (const other of await this.store.list()) {
      if (other.id === id) continue
      const otherConfig = this.resolve(other.config)
      if (otherConfig.serverName === serverName) throw new Error(`MCP serverName is already configured: ${serverName}`)
    }
    const loader = (this.ctx as unknown as ManagedContext).loader
    for (const entry of loader?.entries() ?? []) {
      if (entry.options.name !== CLIENT_PACKAGE) continue
      const config = entry.options.config
      if (typeof config === 'object' && config !== null && (config as Record<string, unknown>)['serverName'] === serverName) {
        throw new Error(`MCP serverName is already configured in the DSH profile: ${serverName}`)
      }
    }
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void
    const previous = this.operationQueue
    this.operationQueue = new Promise<void>(resolve => { release = resolve })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }
}

/** Use the singleton MCP Host already created by the injected official manager. */
export async function createManagedMcpRuntime(ctx: Context, store: ManagedServerStore): Promise<ManagedMcpRuntime> {
  const ContextLike = ctx as unknown as ManagedContext
  const existing = ContextLike.get('mcpClientHost')
  if (existing === undefined) {
    throw new Error('dsh-mcp-workbench: official mcpClientHost is unavailable; ensure @deepseek-ai/dsh-mcp-manager is enabled')
  }
  const runtime = new ManagedMcpRuntime(ctx, store)
  ctx.effect(() => () => { void runtime.dispose().catch(() => {}) }, 'dsh-mcp-workbench: managed MCP connections')
  await runtime.start()
  return runtime
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Move literal MCP env/header secrets into DSH's credential store. */

import { randomUUID } from 'node:crypto'
import type { ManagedServerRecord } from './managed-store.ts'

interface CredentialService {
  set(ref: unknown, value: string): Promise<void>
  unset(ref: unknown): Promise<void>
}

/**
 * Reject URL userinfo and sensitive query parameters before saving or probing.
 * Configured credentials belong in env/headers so DSH can store and redact
 * them; literal URL credentials would leak through transport error text.
 */
export function assertNoUrlCredentials(endpoint: string): void {
  if (endpoint === '') return
  const url = new URL(endpoint)
  const sensitiveQuery = [...url.searchParams.keys()].find(key => /token|secret|password|api[-_]?key|auth/iu.test(key))
  if (url.username !== '' || url.password !== '' || sensitiveQuery !== undefined) {
    throw new Error('Credentials in URL userinfo or sensitive query parameters are not supported; move them to a request header so DSH can store them securely')
  }
}

/** A DSH CredentialRef name; deliberately independent of serverName syntax. */
export function managedCredentialRef(): string {
  return `MCP_WORKBENCH_${randomUUID().replaceAll('-', '').toUpperCase()}`
}

/** Return a record whose server config contains credential references only. */
export async function protectManagedSecrets(
  context: { get(key: string): unknown },
  id: string,
  config: Record<string, unknown>,
  existingOwned: readonly string[] = [],
): Promise<ManagedServerRecord> {
  const credentialService = context.get('credentials') as CredentialService | undefined
  if (credentialService === undefined) {
    throw new Error('DSH credential storage is unavailable; managed MCP server secrets were not saved')
  }
  const safeConfig = structuredClone(config)
  const endpoint = safeConfig['url']
  if (typeof endpoint === 'string') assertNoUrlCredentials(endpoint)
  const references: Record<string, string> = {}
  const owned = new Set(existingOwned.filter(isWorkbenchCredentialRef))
  const newlyCreated: string[] = []
  try {
  for (const field of ['env', 'headers'] as const) {
    const values = safeConfig[field]
    if (values === undefined) continue
    if (!isRecord(values)) throw new Error(`MCP ${field} must be a string map`)
    const safeValues: Record<string, string> = {}
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string') throw new Error(`MCP ${field}.${key} must be a string`)
      const refName = managedCredentialRef()
      if (value === '') {
        safeValues[key] = ''
        continue
      }
      const embeddedRefs = [...value.matchAll(/\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/gu)].map(match => match[1]!)
      if (embeddedRefs.length > 0) {
        safeValues[key] = value
        references[`${field}:${key}`] = embeddedRefs.join(',')
        for (const ref of embeddedRefs) if (owned.has(ref)) owned.add(ref)
        continue
      }
      // This generator's strict pattern is a valid CredentialRef shell name;
      // the published brand is compile-time only, so no runtime package import
      // is needed at this provider boundary.
      newlyCreated.push(refName)
      owned.add(refName)
      await credentialService.set(refName, value)
      safeValues[key] = `\${credential:${refName}}`
      references[`${field}:${key}`] = refName
    }
    safeConfig[field] = safeValues
  }
  safeConfig['expandTemplates'] = true
  return { id, config: safeConfig, credentials: references, ownedCredentials: [...owned] }
  } catch (error) {
    const cleanupErrors: unknown[] = []
    for (const ref of newlyCreated) {
      try { await credentialService.unset(ref) }
      catch (cleanupError) { cleanupErrors.push(cleanupError) }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], `Managed MCP credentials could not be rolled back (${newlyCreated.join(', ')})`)
    }
    throw error
  }
}

/** Remove only refs explicitly recorded as Workbench-owned. */
export async function cleanupManagedSecrets(
  context: { get(key: string): unknown },
  refs: readonly string[],
): Promise<void> {
  const credentialService = context.get('credentials') as CredentialService | undefined
  if (refs.length === 0) return
  if (credentialService === undefined) throw new Error('DSH credential storage is unavailable; owned MCP credentials were not cleaned')
  const failures: unknown[] = []
  for (const ref of new Set(refs)) {
    if (!isWorkbenchCredentialRef(ref)) continue
    try { await credentialService.unset(ref) }
    catch (error) { failures.push(new Error(`Could not remove owned MCP credential ${ref}`, { cause: error })) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'One or more Workbench-owned MCP credentials could not be removed')
}

function isWorkbenchCredentialRef(value: string): boolean {
  return /^MCP_WORKBENCH_[A-F0-9]{32}$/u.test(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

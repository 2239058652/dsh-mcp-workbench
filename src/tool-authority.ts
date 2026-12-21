/**
 * Whether the registry's current tool list for one server can be trusted for
 * change detection. Shared by the host diff and the client's first-baseline
 * check so both sides agree on what "a live, synchronized server" means.
 *
 * @module dsh-mcp-workbench/tool-authority
 */

import type { McpServerView } from './wire.ts'

/** The server facts that decide whether a tool list is authoritative now. */
export type ToolAuthorityFacts = Pick<McpServerView, 'enabled' | 'fiberPhase' | 'phase' | 'probeState' | 'tools'>

/**
 * A tool list is authoritative only while the row is enabled, its fiber is
 * active, at least one tool is registered, and neither the latest probe nor
 * the upstream phase says the row is down. Requiring a non-empty list is
 * deliberate: after a restart or reconnect the bridge can be reachable while
 * its tools are still syncing (or momentarily unregistered), and treating an
 * empty registry as the truth would report every baseline tool as removed.
 * The cost is that a server dropping its very last tool is not reported as a
 * removal by the diff.
 *
 * A failed probe blocks comparison until a later refresh/probe succeeds (or
 * the upstream reports the row connected again and the service retires the
 * stale verdict). Conversely, a reachable probe never overrides a known
 * non-connected upstream phase (`connecting`, `waiting`, `exhausted`,
 * `disposed`): the row may be mid-transition, so its registry is not trusted
 * until upstream settles.
 */
export function isToolListCurrent(server: ToolAuthorityFacts): boolean {
  if (!server.enabled || server.fiberPhase !== 'active') return false
  if (server.tools.length === 0) return false
  if (server.probeState === 'unreachable') return false
  return server.phase === 'connected' || server.phase === 'unknown'
}

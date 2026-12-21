/**
 * `dsh-mcp-workbench` — the MCP management console for the official DeepSeek
 * Harness MCP client (`@deepseek-ai/dsh-mcp-client`).
 *
 * The official client stays the ONLY bridge — one plugin instance per MCP
 * server in the profile's composition. This plugin is its experience layer:
 *
 * - the `mcpWorkbench` Remote service: status snapshot (loader rows + tool
 *   registry + the shipped upstream `mcp/status` seam), plus the console
 *   actions `previewPatch` / `writePatch` (append-only profile-patch CRUD
 *   with approval gate + automatic backups) and `callTool` (a tool trial
 *   through the OFFICIAL `ctx.tools.execute` pipeline, so permission policy
 *   and approval stay in force);
 * - the `/mcp` command where a command registry exists (status, tools,
 *   health diagnostics, patch suggestions, and pipeline trial calls);
 * - the optional `mcp_probe` background-job tool where a job registry exists;
 * - the browser half: an "MCP" tab in Settings → Plugins with server CRUD,
 *   the tool trial console, health diagnostics, and probes.
 *
 * Hard boundaries kept intact: configured env/header VALUES never enter a
 * snapshot; generated patches contain no `!!js` expressions; writes are
 * append-only and always backed up; the panel never fabricates connection
 * state; the panel injects NO prompt sections (tool descriptions only, in
 * the official client's minimal style).
 *
 * Function plugin — no default export (the Loader unwraps
 * `exports.default ?? exports`).
 *
 * @module dsh-mcp-workbench
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-jobs'
import { Config, resolveConfig, unwrapVolatile } from './config.ts'
import { mcpCommand } from './command.ts'
import { mcpProbeTool } from './probe.ts'
import { McpPanelService } from './service.ts'
import { DEFAULT_CATALOG, mergeCatalog } from './catalog.ts'
import { hiddenToolNames, installToolMask } from './disable.ts'
import { MCP_STATUS_EVENT, type McpStatusQuery } from './upstream.ts'
import { createManagedMcpRuntime } from './managed-runtime.ts'
import { ManagedServerStore, managedServersPath } from './managed-store.ts'
import type { ManagedMcpRuntime } from './managed-runtime.ts'
import { loadToolBaseline, toolBaselinePath } from './tool-baseline.ts'
import { emptyToolActivations, loadToolActivations, toolActivationsPath } from './tool-activations.ts'

// Service Definition — the panel contract: McpPanelService (Remote namespace mcpWorkbench), the snapshot wire schema, and the config schema.
export const name = 'mcp-workbench'

/** Hard services: the facts the console reads. `commands`/`jobs` are optional children. */
// The official MCP manager owns the singleton McpClientHost. Depend on that
// service so this plugin cannot start before the provider is initialized.
export const inject = ['tools', 'loader', 'mcpClientHost']

export { Config, resolveConfig } from './config.ts'
export { McpPanelService } from './service.ts'
export { mcpCommand, parseMcpArgs, renderList, renderPatchSuggestion, renderServer, renderTools, renderTrialCall, renderHealth } from './command.ts'
export { groupMcpTools, countServerTools } from './grouping.ts'
export { aggregateServerView, aggregateSnapshot, configViewOf, deriveTarget, serverNameOf } from './aggregate.ts'
export { sanitizeError, sanitizeText, sanitizeUrl } from './sanitize.ts'
export { diagnoseServer, type McpDiagnostic, type McpSuggestionCode, type McpHealthFacts } from './diagnostics.ts'
export { probeEndpoint, probeJob, mcpProbeTool } from './probe.ts'
export {
  validateServerConfig,
  mergeServerConfig,
  renderPatchFragment,
  patchComment,
  patchMarker,
  resolvePatchOp,
  nextEntryId,
  defaultEntryId,
  yamlScalar,
  type McpServerConfigInput,
  type McpPatchOp,
  type McpPatchResolution,
} from './patch.ts'
export { appendPatchFragment } from './write.ts'
export { createTrialCaller, validateTrialRequest, RESOURCE_TOOL_NAMES, RESOURCE_TOOL_SET, type McpTrialRequest, type McpTrialResult } from './trial.ts'
export { MCP_STATUS_EVENT, type McpStatusPayload, type McpStatusQuery, type McpServerStatus } from './upstream.ts'
export { DEFAULT_CATALOG, CATALOG_SCHEMA, mergeCatalog, catalogToConfigInput, catalogIssues, catalogOverlayIssues } from './catalog.ts'
export type { CatalogEntry, CatalogIssue } from './catalog.ts'
export { exportMcpConfigs, parseMcpConfigsImport, MCP_CONFIG_EXPORT_SCHEMA } from './config-io.ts'
export type { McpConfigExportRow, McpConfigImportRow } from './config-io.ts'
export {
  toolBaselinePath,
  loadToolBaseline,
  saveToolBaseline,
  parseToolBaseline,
  diffToolChanges,
  buildToolBaseline,
  isToolListCurrent,
  countBaselineTools,
  type ToolBaseline,
  type ToolBaselineEntry,
} from './tool-baseline.ts'
export {
  toolActivationsPath,
  loadToolActivations,
  saveToolActivations,
  parseToolActivations,
  recordActiveTools,
  activationOf,
  emptyToolActivations,
  type ToolActivations,
  type ActiveToolRef,
} from './tool-activations.ts'
export type * from './wire.ts'

/**
 * Mount the console: the snapshot/action service, the upstream status seam
 * consumer, the `/mcp` command (when commands exist), and the probe tool
 * (when enabled and a job registry exists).
 *
 * @param ctx - context carrying tools + loader.
 * @param config - raw loader config; defaults applied through {@link resolveConfig}.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = resolveConfig(config)
  const toolBaselineFile = toolBaselinePath()
  let toolBaseline = null
  try {
    toolBaseline = await loadToolBaseline(toolBaselineFile)
  } catch (error) {
    ctx.logger.warn('dsh-mcp-workbench: tool baseline could not be loaded; change tracking starts fresh: %s', error instanceof Error ? error.message : String(error))
  }
  const toolActivationsFile = toolActivationsPath()
  let toolActivations = emptyToolActivations()
  try {
    toolActivations = await loadToolActivations(toolActivationsFile)
  } catch (error) {
    ctx.logger.warn('dsh-mcp-workbench: tool activation times could not be loaded; starting fresh: %s', error instanceof Error ? error.message : String(error))
  }
  let managedRuntime: ManagedMcpRuntime | undefined
  try {
    managedRuntime = await createManagedMcpRuntime(ctx, new ManagedServerStore(managedServersPath()))
  } catch (error) {
    ctx.logger.warn('dsh-mcp-workbench: managed MCP host is unavailable; managed CRUD is disabled: %s', error instanceof Error ? error.message : String(error))
  }
  // Keep a live controller so panel tool visibility changes can reconcile
  // restrictions already installed on existing agent scopes.
  const updateToolMask = installToolMask(ctx, hiddenToolNames(resolved.disabledTools))

  // Service Provider — mounts McpPanelService and registers the /mcp command and the probe tool through their registries.
  // The service has injects, so its fiber activates asynchronously — await it
  // before reading the instance the command and probe closures capture.
  const catalog = mergeCatalog(DEFAULT_CATALOG, resolved.catalogEntries)
  await ctx.plugin(McpPanelService, {
    probeTimeoutMs: resolved.probeTimeoutMs,
    maxProbes: resolved.maxProbes,
    refreshIntervalMs: resolved.refreshIntervalMs,
    passiveProbeEnabled: resolved.passiveProbeEnabled,
    passiveProbeIntervalMs: resolved.passiveProbeIntervalMs,
    trialEnabled: resolved.trialEnabled,
    trialTimeoutMs: resolved.trialTimeoutMs,
    trialMaxResultChars: resolved.trialMaxResultChars,
    writeEnabled: resolved.writeEnabled,
    writeVerifyEnabled: resolved.writeVerifyEnabled,
    writeVerifyTimeoutMs: resolved.writeVerifyTimeoutMs,
    backupCount: resolved.backupCount,
    catalog,
    disabledTools: resolved.disabledTools,
    updateToolMask,
    ...(managedRuntime === undefined ? {} : { managedRuntime }),
    managedFile: managedServersPath(),
    toolBaselineFile,
    toolBaseline,
    toolActivationsFile,
    toolActivations,
  })
  // A02: mounting the service opens an await window inside `apply`. If this
  // fiber was disposed while it resolved, stop here — a listener or tool
  // registration now would either throw INACTIVE_EFFECT or leak into a dead
  // fiber (a remount runs this whole path again).
  if (ctx.fiber.uid === null) return
  const service = ctx.get('mcpWorkbench') as McpPanelService

  // Consumer — consumes the shipped mcp/status seam (live events + one-shot query seed) and feeds observations to the panel service.
  // Consume the shipped upstream seam: live events plus a one-shot query
  // seed from the (optional) status service when it is already mounted.
  ctx.on(MCP_STATUS_EVENT, (payload) => { service.observe(payload) })
  const query = ctx.get('mcpStatus') as McpStatusQuery | undefined
  if (query !== undefined) {
    for (const status of query.list()) service.observe(status)
  }
  // Catch up tools that were already registered when this service mounted,
  // now that the upstream status seed has been applied (so a down row's stale
  // registrations are not mistaken for active tools).
  service.primeActivations()

  // `disabledTools` is a volatile Config field: a tool-visibility rewrite is
  // committed into the running fiber instead of restarting this plugin (and
  // with it every managed MCP connection). Adopt the committed map here.
  ctx.on('loader/volatile-update', (paths) => {
    if (!paths.some(path => path[0] === 'disabledTools')) return
    const live = (ctx.fiber as unknown as { config?: Config }).config ?? config
    const next = resolveConfig({
      ...live,
      disabledTools: unwrapVolatile(live.disabledTools),
    } as Config).disabledTools
    service.syncDisabledTools(next)
  })

  // Hide the configured tools from the model: one schema per visible tool
  // rides in the system prompt, so this is where a disabled tool's token cost
  // actually goes away. Applied per agent scope (a global restrict throws).
  // The /mcp command: only where a human-command registry is composed.
  ctx.inject(['commands'], (scope) => {    scope.effect(() => scope.commands.register(mcpCommand(service, resolved.outputLanguage)), 'dsh-mcp-workbench: /mcp command')
  })

  // The jobs controller serves the panel probe action AND the optional tool.
  ctx.inject(['jobs'], (scope) => {
    scope.effect(() => scope.jobs.attachController('dsh-mcp-workbench'), 'dsh-mcp-workbench: jobs controller')
    if (resolved.probeEnabled) {
      scope.effect(() => scope.tools.register(mcpProbeTool(service)), 'dsh-mcp-workbench: probe tool')
    }
  })
}

/**
 * Subagent manager, host half.
 *
 * Keeps one volatile settings section (`providers`) listing every installed
 * subagent provider together with the model and non-interactive permission
 * mode it runs with, and writes the user's edits from that section back onto
 * the provider rows in the profile patch.
 *
 * The browser half draws the page (see `client.js`), so the editable values
 * need a profile-owned channel: this row's own volatile config, which the
 * settings service projects into a form the Plugins view renders.
 *
 * @module @local/dsh-subagent-manager
 */

import { appendFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { claudeModels } from './claude-catalog.js'
import { codexModels } from './codex-catalog.js'
import { createClaudeRoute } from './claude-route.js'
import { PROVIDER as ROUTE_PROVIDER, createCodexRoute } from './routes.js'
import { openSessionModes } from './session-mode.js'

/** Settings namespace of this page: the profile entry id of this row. */
const NS = 'subagent-manager'

/** Reconcile cadence; a tick costs a map walk, not file IO. */
const TICK_MS = 1200

const SCHEMA_REL = ['node_modules', '@deepseek-ai', 'schemastery', 'lib', 'index.mjs']

/**
 * Roots worth probing for the schemastery copy the running installation uses.
 * A linked bundle resolves from its workspace, so the bare specifier normally
 * fails and the installation copy is imported by absolute URL instead.
 * @returns candidate directories, nearest first.
 */
function candidateRoots() {
  const roots = []
  for (const arg of process.argv.slice(1, 6)) {
    if (typeof arg !== 'string' || !arg.startsWith('/')) continue
    let dir = /\.(?:mjs|cjs|js)$/.test(arg) ? dirname(arg) : arg
    for (let depth = 0; depth < 5; depth += 1) {
      roots.push(dir)
      const up = dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  return roots
}

/**
 * Load the schema builder the host itself validates plugin config with.
 * @returns the schemastery default export.
 */
async function loadSchemastery() {
  try {
    return (await import('@deepseek-ai/schemastery')).default
  } catch {
    // Linked bundles resolve from the workspace; fall through to absolute URLs.
  }
  for (const root of candidateRoots()) {
    try {
      return (await import(pathToFileURL(join(root, ...SCHEMA_REL)).href)).default
    } catch {
      // Try the next candidate.
    }
  }
  throw new Error('@local/dsh-subagent-manager: cannot locate @deepseek-ai/schemastery next to the dsh installation')
}

const z = await loadSchemastery()

/** One provider the page can edit. */
const ProviderConfig = z.object({
  /** Profile entry id of the provider row. */
  id: z.string(),
  /** Display name; the provider name the delegation tool selects. */
  label: z.string().default(''),
  /** Provider name registered on the subagent seam. */
  provider: z.string().default(''),
  /** Model-facing tool name delegating to this provider, when one is mounted. */
  toolName: z.string().default(''),
  /** Model the provider runs every child with; empty keeps the product default. */
  model: z.string().default(''),
  /** Model the single-route mode defaults to; empty falls back to `model`. */
  singleModel: z.string().default(''),
  /** Approval/sandbox policy the single-route runs with; empty keeps the route default. */
  routeApprovalMode: z.string().default(''),
  /** Reasoning effort the single-route runs with; empty keeps the route default. */
  reasoningEffort: z.string().default(''),
  /** Model names the page offers for this provider; derived ones are appended, explicit ones kept. */
  candidates: z.array(z.string()).default([]),
  /** Non-interactive approval/sandbox mode; empty keeps the provider default. */
  permissionMode: z.string().default(''),
  /** Whether the provider row accepts a model override at all. */
  editable: z.boolean().default(true),
})

/** Settings for how a freshly created Session starts. */
const RoutingConfig = z.object({
  /**
   * Mode a freshly created Session starts in: 'native', 'single <route>', or
   * 'multi <route,route>'. The new-Session picker writes it; the first turn of
   * the Session applies it.
   */
  defaultMode: z.string().default(''),
})

/** Volatile section projected into the Plugins page form. */
export const Config = z.object({
  providers: z.array(ProviderConfig).default([]).volatile(),
  routing: RoutingConfig.default({ defaultMode: '' }).volatile(),
})

/** Names that read better than the raw provider id. */
const DISPLAY = {
  codex: 'Codex',
  'claude-code': 'Claude Code',
  smartwork: 'SmartWork',
  spawn: 'Spawn',
  fork: 'Fork',
}

/**
 * Read a plain object out of an arbitrary resolved config value.
 * @param value - candidate value.
 * @returns the value when it is a plain object.
 */
function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

/**
 * Read a string member, defaulting to ''.
 * @param value - container.
 * @param key - member name.
 * @returns the string, or '' when absent.
 */
function stringOf(value, key) {
  const candidate = value[key]
  return typeof candidate === 'string' ? candidate : ''
}


/** Cached catalogues per agent, keyed by provider name. */
const agentCatalogCache = new Map()

/**
 * Models one agent advertises through its own LLM adapter.
 *
 * Every subagent route registers on the LLM seam, so asking the seam is the
 * agent's own answer: Codex lists its account models, SmartWork runs
 * `smartwork models`, Claude Code its SDK catalogue. Nothing here reads the
 * harness LLM list.
 * @param ctx - host context of this plugin.
 * @param provider - provider name of the agent.
 * @returns model ids that agent can run.
 */
async function agentModels(ctx, provider) {
  const cached = agentCatalogCache.get(provider)
  if (cached !== undefined && Date.now() - cached.at < 120_000) return cached.ids
  const llm = ctx.get('llm')
  let ids = []
  if (llm !== undefined) {
    try {
      const models = await llm.listModels(provider)
      ids = models.map(model => model?.id).filter(id => typeof id === 'string' && id !== '')
    } catch {
      ids = []
    }
  }
  agentCatalogCache.set(provider, { at: Date.now(), ids })
  return ids
}

/** Cached catalog of the models the profile's own LLM providers publish. */
const catalogCache = { at: 0, ids: [] }

/**
 * Collect every model id the mounted LLM adapters advertise.
 * @param ctx - host context of this plugin.
 * @returns unique model ids in registration order.
 */
async function dshModels(ctx) {
  if (Date.now() - catalogCache.at < 30_000) return catalogCache.ids
  const ids = []
  const llm = ctx.get('llm')
  if (llm !== undefined) {
    let providers = []
    try {
      providers = llm.listProviders()
    } catch {
      providers = []
    }
    for (const provider of providers) {
      try {
        for (const model of await llm.listModels(provider.id)) {
          if (typeof model.id === 'string' && model.id !== '' && !ids.includes(model.id)) ids.push(model.id)
        }
      } catch {
        // A provider without a catalog advertises nothing.
      }
    }
  }
  catalogCache.at = Date.now()
  catalogCache.ids = ids
  return ids
}


/**
 * Providers the settings section lists, which the manager page keeps in sync
 * with the installed rows.
 * @param config - this plugin's settings section.
 * @returns the stored entries, or an empty list before the first pull.
 */
function sectionProviders(config) {
  try {
    const value = config?.providers?.get?.()
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

/**
 * @param config - this plugin's settings section.
 * @returns unique provider names a Session may route to.
 */
function providerNames(config) {
  // This bundle always registers the codex LLM route, so it is offerable even
  // when no subagent row for it exists; the rest come from the settings section.
  const names = ['codex', ...sectionProviders(config).map(item => item.provider)]
  return [...new Set(names.filter(name => typeof name === 'string' && name !== '' && name !== 'spawn' && name !== 'fork'))]
}

/**
 * @param config - this plugin's settings section.
 * @param provider - provider name to look up.
 * @returns the configured model, the first candidate, or '' when unknown.
 */
function providerModel(config, provider) {
  const item = sectionProviders(config).find(entry => entry.provider === provider)
  if (item === undefined) return ''
  if (typeof item.singleModel === 'string' && item.singleModel !== '') return item.singleModel
  if (typeof item.model === 'string' && item.model !== '') return item.model
  const candidates = Array.isArray(item.candidates) ? item.candidates : []
  const first = candidates.find(name => typeof name === 'string' && name !== '')
  return first ?? ''
}

/**
 * Collect the installed providers and the delegation tools that select them.
 * @param ctx - host context of this plugin.
 * @returns discovered providers keyed by profile entry id.
 */
async function discover(ctx) {
  const found = new Map()
  const toolNames = new Map()
  let entries
  try {
    entries = [...ctx.root.loader.entries()]
  } catch {
    return found
  }
  for (const entry of entries) {
    const id = entry.options?.id
    if (typeof id !== 'string') continue
    let effective
    try {
      effective = plain(entry.fiber?.effectiveConfig)
    } catch {
      continue
    }
    if (effective === undefined) continue
    const providerName = stringOf(effective, 'providerName')
    // An LLM row also carries a providerName; only the subagent rows are agents.
    const looksLikeAgent = id.startsWith('subagent-')
    if (providerName !== '' && looksLikeAgent) {
      const model = stringOf(effective, 'model')
      // Only the agent's own catalogue names a model it can run: the harness LLM
      // list (deepseek, llm-proxy, …) is a different axis and must not leak here.
      const owned = await agentModels(ctx, providerName)
      const candidates = [...new Set([
        ...owned,
        ...(Array.isArray(effective.candidates) ? effective.candidates.filter(name => typeof name === 'string' && name !== '') : []),
        ...(model === '' ? [] : [model]),
      ])]
      found.set(id, {
        id,
        label: DISPLAY[providerName] ?? providerName,
        provider: providerName,
        toolName: '',
        model,
        candidates,
        permissionMode: stringOf(effective, 'permissionMode'),
        editable: 'model' in effective || 'permissionMode' in effective,
      })
      continue
    }
    const provider = stringOf(effective, 'provider')
    const toolName = stringOf(effective, 'toolName')
    if (provider !== '' && toolName !== '') toolNames.set(provider, toolName)
  }
  const providers = [...found.values()].map(item => item.provider)
  const routeCodex = providers.includes('codex') ? await codexModels(ctx) : []
  const routeClaude = providers.includes('claude-code') ? await claudeModels(ctx) : []
  for (const item of found.values()) {
    const toolName = toolNames.get(item.provider)
    if (toolName !== undefined) item.toolName = toolName
    const live = item.provider === 'codex' ? routeCodex : item.provider === 'claude-code' ? routeClaude : []
    if (live.length > 0) item.candidates = [...new Set([...(item.candidates ?? []), ...live])]
  }
  return found
}

/**
 * Mirror the profile rows for the installed subagent providers.
 * @param ctx - host context of this plugin.
 * @param config - resolved config of this row.
 */
export function apply(ctx, config) {
  const trace = (line) => { try { appendFileSync('/tmp/sm-mode.trace', `${new Date().toISOString()} ${line}\n`) } catch { /* diagnostic */ } }

  const editor = ctx.get('configEditor')
  const settings = ctx.get('settings')
  // A profile without the configuration editor has nothing to write to.
  if (editor === undefined || settings === undefined) return

  // The model selector's "Codex (agent)" route: reading the section live keeps
  // a saved approval mode effective without restarting the route.
  const profileDir = ctx.get('profileContext')?.dir
  if (typeof profileDir === 'string') {
    /**
     * Per-provider route settings, read live from the manager's section so a
     * saved approval mode / effort is effective without restarting the route.
     * @param provider - provider name the route registers under.
     */
    const readRoute = (provider) => () => {
      const item = sectionProviders(config).find(entry => entry.provider === provider)
      const fallbackApproval = provider === 'codex' ? 'never' : 'bypassPermissions'
      return {
        approvalMode: item !== undefined && typeof item.routeApprovalMode === 'string' && item.routeApprovalMode !== ''
          ? item.routeApprovalMode
          : fallbackApproval,
        reasoningEffort: item !== undefined && typeof item.reasoningEffort === 'string' ? item.reasoningEffort : '',
        fallbackModels: [],
      }
    }
    ctx.inject(['llm'], (child) => {
      const adapter = createCodexRoute({ ctx: child, profileDir, settings: readRoute('codex') })
      child.effect(() => child.llm.registerAdapter([ROUTE_PROVIDER], adapter), 'subagent-manager: codex route')
      // Claude Code answers through the Agent SDK the installed provider already
      // ships, so it becomes a selectable route the same way Codex is.
      try {
        const claude = createClaudeRoute({ ctx: child, profileDir, settings: readRoute('claude-code') })
        child.effect(() => child.llm.registerAdapter(['claude-code'], claude.adapter), 'subagent-manager: claude route')
        child.effect(() => () => { claude.dispose() }, 'subagent-manager: claude sessions')
        trace('claude route registered')
      } catch (error) {
        trace(`claude route failed: ${String(error?.stack ?? error).slice(0, 400)}`)
        ctx.logger?.warn?.(`subagent-manager: claude route unavailable: ${String(error?.message ?? error)}`)
      }
    })
  }

  // Per-Session mode records: native, one route, or a chosen set of routes.
  trace(`apply: storageDomain=${ctx.get('storageDomain') !== undefined} commands=${ctx.get('commands') !== undefined} loaderCommands=${ctx.root?.loader !== undefined}`)
  if (ctx.get('storageDomain') !== undefined) {
    void openSessionModes(ctx).then((modes) => {
      ctx.effect(() => () => { void modes.close() }, 'subagent-manager: session modes')
      /**
       * Providers the LLM seam actually serves right now.
       *
       * Single mode assigns the Session's model to a route, so a name the seam
       * does not serve (a subagent provider such as SmartWork) can never take
       * the turn: `sessionController.selectModel` rejects it with
       * "Select an available model before sending a message."
       *
       * @returns the routable provider ids; empty when the seam is unavailable.
       */
      const routableProviders = () => {
        try {
          const providers = ctx.get('llm')?.listProviders?.() ?? []
          return providers.map(item => item?.id).filter(id => typeof id === 'string' && id !== '')
        } catch {
          return []
        }
      }

      // `sessionController.selectModel` records this Session's selection AND
      // saves the same provider/model as the deployment default in the
      // background. A Session with no recorded selection then reads that
      // default, so switching one Session to single would otherwise leak the
      // route into every other Session. Snapshot the default around each switch
      // and write it back, so only this Session's selection changes.
      const readDefault = () => {
        try { return ctx.get('agentDefaultModel')?.currentSelection?.() } catch { return undefined }
      }
      const restoreDefault = async (selection) => {
        if (selection === undefined) return
        const service = ctx.get('agentDefaultModel')
        if (service?.saveSelection === undefined) return
        try { await service.saveSelection(selection) } catch { /* best-effort: the Session's own choice is already recorded */ }
      }

      ctx.inject(['commands'], (child) => {
        child.effect(() => child.commands.register({
          name: 'agents',
          description: 'Show or set this Session agent mode: native, single <route> [model], multi <route,route>',
          input: { hint: 'native | single codex gpt-6-astra | multi codex,claude' },
          handler: async ({ agent, rawInput }) => {
            const sessionId = agent.session?.id ?? agent.id
            let parts = rawInput.trim().split(/\s+/).filter(Boolean)
            const stored = modes.get(sessionId)
            if (parts[0] === 'default') {
              // A new Session asks once; an explicit choice of this Session wins.
              if (stored !== undefined) return { kind: 'success', text: 'mode=kept' }
              const configured = routingConfig().defaultMode
              if (typeof configured !== 'string' || configured.trim() === '') return { kind: 'success', text: 'mode=skip' }
              parts = configured.trim().split(/\s+/).filter(Boolean)
            }
            const current = stored
            if (parts[0] === 'routes') {
              // The dock asks which subagents exist instead of reading settings.
              return { kind: 'success', text: `routes=${providerNames(config).join(',')}` }
            }
            if (parts[0] === 'singleRoutes') {
              // Single mode assigns the Session's turn to one route, so it only
              // applies to providers that are both a subagent and a model route:
              // an ordinary LLM provider (llm-proxy, deepseek-official) is not a
              // subagent, and a provider without an adapter cannot answer.
              const routable = new Set(routableProviders())
              const capable = providerNames(config).filter(name => routable.has(name))
              return { kind: 'success', text: `singleRoutes=${capable.join(',')}` }
            }
            if (parts[0] === 'models') {
              // The agent's own live catalogue, not the harness LLM list: the
              // single-route model picker must only offer models that agent runs.
              const route = parts[1]
              if (route === undefined) return { kind: 'error', text: 'models needs a route: models codex|smartwork|claude-code' }
              const ids = await agentModels(ctx, route)
              return { kind: 'success', text: `models=${ids.join(',')}` }
            }
            if (parts.length === 0) {
              // Trust the Session's own selection over the stored record: an older
              // record could have been written by a switch that never took.
              const actual = (() => { try { return agent?.model?.current?.() } catch { return undefined } })()
              const stale = current?.mode === 'single'
                && actual?.provider !== current.routes[0]
              if (stale) {
                await modes.put(sessionId, { mode: 'native', routes: [], model: '' })
                return { kind: 'success', text: 'mode=native (single route was not active; record corrected)' }
              }
              const shown = current === undefined
                ? 'native'
                : current.mode === 'single'
                  ? `single:${current.routes[0] ?? ''}${current.model === '' ? '' : `:${current.model}`}`
                  : `multi:${current.routes.join(',')}`
              return { kind: 'success', text: `mode=${shown}` }
            }
            const mode = parts[0]
            if (mode === 'native') {
              const controller = ctx.get('sessionController')
              const previous = current?.previousProvider === undefined
                ? undefined
                : { provider: current.previousProvider, model: current.previousModel ?? '' }
              // Hand the Session back its own model first; the record follows only
              // once the switch is real, so a failed restore cannot claim "native".
              if (previous !== undefined) {
                if (controller?.selectModel === undefined) {
                  return { kind: 'error', text: 'restoring failed: this host exposes no model selection; mode unchanged' }
                }
                const defaultBefore = readDefault()
                try {
                  await controller.selectModel({
                    sessionId,
                    provider: previous.provider,
                    model: previous.model,
                    ...current.previousReasoningEffort === undefined
                      ? {}
                      : { reasoningEffort: current.previousReasoningEffort },
                  })
                  // Do not let restoring this Session overwrite the shared default.
                  await restoreDefault(defaultBefore)
                } catch (error) {
                  return { kind: 'error', text: `restoring failed: ${String(error?.message ?? error)}; mode unchanged` }
                }
              }
              await modes.put(sessionId, { mode: 'native', routes: [], model: '' })
              if (previous === undefined) {
                return { kind: 'success', text: 'mode=native (no saved model; pick one in the model selector)' }
              }
              return { kind: 'success', text: `mode=native:${previous.provider}/${previous.model}` }
            }
            if (mode === 'single') {
              const route = parts[1]
              if (route === undefined) return { kind: 'error', text: 'single needs a route: single codex|claude-code' }
              // A route the LLM seam does not serve can never answer the Session:
              // say so instead of parking a record the selector cannot honour.
              const routable = routableProviders()
              if (routable.length > 0 && !routable.includes(route)) {
                const known = providerNames(config)
                return {
                  kind: 'error',
                  text: known.includes(route)
                    ? `"${route}" has no model route registered (routable: ${routable.join(', ')}); mode unchanged. `
                      + 'Enable its plugin bundle, or use /agents multi to delegate through the subagent tool.'
                    : `unknown route "${route}" (${known.join(', ')}); mode unchanged.`,
                }
              }
              const model = parts[2] ?? providerModel(config, route)
              // Snapshot the model native mode should restore. Two rules keep it
              // honest: a Session already in single mode keeps its original
              // snapshot, because selectModel also rewrites the global default in
              // the background, so re-snapshotting here would record the route it
              // is on now (switching A→B would store A instead of the harness
              // model); otherwise read the Session's own live model, not the
              // global default another Session's single switch may have polluted.
              const alreadySingle = current?.mode === 'single'
              const before = alreadySingle
                ? undefined
                : (() => { try { return agent?.model?.current?.() } catch { return undefined } })()
              const snapshot = alreadySingle || before === undefined || before.provider === route
                ? {
                    // A repeated switch keeps the earlier snapshot.
                    ...current?.previousProvider === undefined ? {} : { previousProvider: current.previousProvider },
                    ...current?.previousModel === undefined ? {} : { previousModel: current.previousModel },
                    ...current?.previousReasoningEffort === undefined ? {} : { previousReasoningEffort: current.previousReasoningEffort },
                  }
                : {
                    previousProvider: before.provider,
                    previousModel: before.model,
                    ...before.reasoningEffort === undefined ? {} : { previousReasoningEffort: before.reasoningEffort },
                  }
              // Switching is what makes the mode real: the Session's next request
              // goes to that route instead of the harness model. Record it only
              // after the switch, so `/agents` never reports a mode that is not on.
              const controller = ctx.get('sessionController')
              if (controller?.selectModel === undefined) {
                return { kind: 'error', text: `cannot switch to single:${route}: this host exposes no model selection; mode unchanged` }
              }
              try {
                const defaultBefore = readDefault()
                await controller.selectModel({ sessionId, provider: route, model })
                // Do not let this Session's switch rewrite the shared default:
                // the route must answer this Session, not become every Session's.
                await restoreDefault(defaultBefore)
              } catch (error) {
                return { kind: 'error', text: `switching failed: ${String(error?.message ?? error)}; mode unchanged` }
              }
              const same = current?.mode === 'single' && current.routes?.[0] === route && current.model === model
              if (same) return { kind: 'success' }
              await modes.put(sessionId, { mode: 'single', routes: [route], model, ...snapshot })
              return { kind: 'success', text: `mode=single:${route}${model === '' ? '' : `:${model}`}` }
            }
            if (mode === 'multi') {
              const routes = (parts[1] ?? '').split(',').map(name => name.trim()).filter(Boolean)
              if (routes.length === 0) return { kind: 'error', text: 'multi needs routes: multi codex,claude-code' }
              const same = current?.mode === 'multi'
                && current.routes?.length === routes.length
                && routes.every(name => current.routes.includes(name))
              if (same) return { kind: 'success' }
              await modes.put(sessionId, {
                mode: 'multi',
                routes,
                model: '',
                ...current?.previousProvider === undefined ? {} : { previousProvider: current.previousProvider },
                ...current?.previousModel === undefined ? {} : { previousModel: current.previousModel },
                ...current?.previousReasoningEffort === undefined ? {} : { previousReasoningEffort: current.previousReasoningEffort },
              })
              return { kind: 'success', text: `mode=multi:${routes.join(',')}` }
            }
            return { kind: 'error', text: `unknown mode "${mode}"; use native, single, or multi` }
          },
        }), 'subagent-manager: mode command')
      })
    }).then(() => { trace('modes opened, command registered') }).catch((error) => {
      trace(`modes failed: ${String(error?.stack ?? error).slice(0, 600)}`)
      ctx.logger?.warn?.(`subagent-manager: session mode storage unavailable: ${String(error)}`)
    })
  }

  // The configuration editor serializes writes through the hot-reload queue and
  // refuses to start while that queue owns the current async context. A plugin
  // loaded by the queue (an HMR reload) and its timers inherit that context, so
  // the write runs outside it.
  const als = ctx.get('hmr')?.executing
  const outsideQueue = typeof als?.exit === 'function' ? fn => als.exit(fn) : fn => fn()

  /** @returns the live routing settings of this plugin. */
  const routingConfig = () => {
    const value = config.routing.get()
    return value !== null && typeof value === 'object' ? value : {}
  }

  /** @returns the section as detached copies. */
  const readSection = () => {
    const value = config.providers.get()
    return Array.isArray(value) ? value.map(item => ({ ...item })) : []
  }

  /** @param items - section to persist. */
  const writeSection = async (items) => {
    await settings.update(NS, { providers: items })
  }

  let lastSeen = JSON.stringify(readSection())
  let busy = false
  /** Consecutive passes whose row writes failed; the section is not reverted while it retries. */
  let failStreak = 0
  /** A pushed row restarts its provider; ignore the stale row values until it settles. */
  let settleUntil = 0

  /**
   * Write one provider row's model and permission mode.
   * @param item - desired settings.
   * @param row - the provider as it currently runs, used to skip no-op writes.
   * @returns whether the row changed.
   */
  const writeRow = async (item, row) => {
    if (row?.editable === false) return false
    const entry = editor.entries().find(candidate => candidate.options.id === item.id)
    if (entry === undefined) return false
    const current = plain(entry.options.config) ?? {}
    const next = { ...current }
    let changed = false
    /** @param key - config field. @param desired - value from the section. @param effective - value in force. */
    const settle = (key, desired, effective) => {
      const value = typeof desired === 'string' ? desired.trim() : ''
      if (value === effective) return
      if (value === '') {
        if (!Object.hasOwn(next, key)) return
        Reflect.deleteProperty(next, key)
      } else {
        next[key] = value
      }
      changed = true
    }
    settle('model', item.model, row?.model ?? '')
    settle('permissionMode', item.permissionMode, row?.permissionMode ?? '')
    if (!changed) return false
    await editor.edit(entry, () => next)
    return true
  }

  /** One reconcile pass: discovery, then rows-to-section or section-to-rows. */
  const pass = async () => {
    const stored = readSection()
    const discovered = await discover(ctx)
    const known = new Set(stored.map(item => item.id))
    const added = [...discovered.values()].filter(item => !known.has(item.id))
    let section = stored
    if (added.length > 0) {
      section = [...stored, ...added.map(item => ({ ...item }))]
      await writeSection(section)
      lastSeen = JSON.stringify(section)
    }
    if (JSON.stringify(section) !== lastSeen) {
      // The section is the user's intent: push it onto the provider rows.
      let failures = 0
      for (const item of section) {
        try {
          await writeRow(item, discovered.get(item.id))
        } catch (error) {
          failures += 1
          ctx.logger?.warn?.(`subagent-manager: ${item.id} was not updated: ${String(error)}`)
        }
      }
      if (failures === 0) {
        failStreak = 0
      } else if (failStreak < 2) {
        // Retry the same intent before letting the rows win, so a transient
        // rejection does not silently discard the user's edit.
        failStreak += 1
        return
      } else {
        failStreak = 0
      }
      lastSeen = JSON.stringify(section)
      settleUntil = Date.now() + 3000
      return
    }
    if (Date.now() < settleUntil) return
    // Otherwise the rows are the truth: reflect them, so the page never lies.
    let changed = false
    const pulled = section.map((item) => {
      const row = discovered.get(item.id)
      if (row === undefined) return item
      // Names the user added to the section survive; derived ones follow the row.
      const candidates = [...new Set([...(item.candidates ?? []), ...(row.candidates ?? [])])]
      if (item.model === row.model && item.permissionMode === row.permissionMode
        && item.toolName === row.toolName && item.label === row.label
        && item.editable === row.editable
        && JSON.stringify(candidates) === JSON.stringify(item.candidates ?? [])) return item
      changed = true
      return {
        ...item,
        label: item.label || row.label,
        toolName: row.toolName,
        model: row.model,
        candidates,
        permissionMode: row.permissionMode,
        editable: row.editable,
      }
    })
    if (changed) {
      await writeSection(pulled)
      lastSeen = JSON.stringify(pulled)
    }
  }

  const reconcile = async () => {
    if (busy) return
    busy = true
    try {
      await outsideQueue(pass)
    } catch (error) {
      ctx.logger?.warn?.(`subagent-manager: reconcile failed: ${String(error)}`)
    } finally {
      busy = false
    }
  }

  ctx.effect(() => {
    const timer = setInterval(() => { void reconcile() }, TICK_MS)
    void reconcile()
    return () => { clearInterval(timer) }
  }, 'subagent-manager: provider mirror')

}

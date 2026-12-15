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
import { importFromInstall, openSessionModes } from './session-mode.js'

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
    entries = [...ctx.get('configEditor').entries()]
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

/** Register a read-only, session-scoped Gateway method for the mode controls. */
async function registerModeStatus(ctx, status) {
  if (ctx.get('typert') === undefined) return
  const [{ TypertRemoteService }, { z: schema }] = await Promise.all([
    importFromInstall('@deepseek-ai/dsh-typert-protocol'),
    importFromInstall('zod'),
  ])
  const namespace = 'subagentModeQuery'
  const agentId = {
    mode: 'strict',
    typeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
    create: () => schema.string(),
  }
  const strings = schema.array(schema.string())
  ctx.inject(['typert'], (child) => {
    child.plugin(class ModeQuery extends TypertRemoteService {
      constructor(context) { super(context, namespace) }
      status(agent) { return status(agent) }
    })
    child.typert.register({
      package: '@local/dsh-subagent-manager-mode-query',
      face: 'host',
      schemas: [],
      model: { services: [], events: [], objects: [] },
      invocations: [{
        id: '@local/dsh-subagent-manager-mode-query#subagentModeQuery/status',
        service: namespace,
        namespace,
        method: 'status',
        invocation: { kind: 'direct' },
        scope: { context: 'agent', wire: 'agentId' },
        parameters: [{ name: 'agent', wire: 'agentId', source: 'lookup', lookup: 'agent', codec: agentId }],
        result: {
          mode: 'strict',
          typeSymbol: '@local/dsh-subagent-manager-mode-query#Status',
          create: () => schema.object({
            mode: schema.object({
              kind: schema.enum(['native', 'single', 'multi']),
              route: schema.string(),
              model: schema.string(),
              effort: schema.string(),
              routes: strings,
            }),
            routes: strings,
            singleRoutes: strings,
          }),
        },
      }],
    })
  })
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
      const fallbackApproval = provider === 'codex' ? 'never' : 'dontAsk'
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
  ctx.inject(['storageDomain'], (storageCtx) => {
    void openSessionModes(storageCtx).then((modes) => {
      ctx.effect(() => () => { void modes.close() }, 'subagent-manager: session modes')
      const routableProviders = () => new Set((ctx.get('llm')?.listProviders() ?? []).map(item => item.id))
      const sessionKey = agent => agent.session?.id ?? agent.id
      const sharedSelection = () => ctx.get('agentDefaultModel')?.currentSelection()
      const pending = new Map()

      // Serialize mode changes for the same session. Other sessions never enter
      // this queue and never share a model-selection write.
      const forSession = async (sessionId, change) => {
        const before = pending.get(sessionId)
        const operation = (before ?? Promise.resolve()).then(change)
        const settled = operation.catch(() => {})
        pending.set(sessionId, settled)
        try {
          return await operation
        } finally {
          if (pending.get(sessionId) === settled) pending.delete(sessionId)
        }
      }

      const delegationTools = () => {
        const tools = new Map()
        for (const entry of ctx.get('configEditor').entries()) {
          const effective = plain(entry.fiber?.effectiveConfig)
          if (effective === undefined) continue
          const provider = stringOf(effective, 'provider')
          const name = stringOf(effective, 'toolName')
          if (provider !== '' && name !== '') tools.set(name, provider)
        }
        return tools
      }

      const availableDelegates = agent => {
        const tools = ctx.get('tools')
        return new Set([...delegationTools()]
          .filter(([name]) => tools?.get(name, agent) !== undefined)
          .map(([, provider]) => provider))
      }

      ctx.inject(['tools'], (child) => {
        child.effect(() => child.tools.guard(({ agent, name }) => {
          if (agent === undefined) return
          const current = modes.get(sessionKey(agent))
          if (current?.mode !== 'multi') return
          const provider = delegationTools().get(name)
          if (provider !== undefined && !current.routes.includes(provider)) {
            return `Subagent "${provider}" is disabled for this session's collaboration mode.`
          }
        }), 'subagent-manager: session delegation guard')
      })

      const sameSelection = (a, b) => a?.provider === b?.provider
        && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort
      const setMode = async (agent, sessionId, next, selected, expected) => {
        if (selected === undefined) {
          await modes.put(sessionId, next)
          return
        }
        const llm = ctx.get('llm')
        if (llm === undefined || typeof agent.model?.select !== 'function') {
          throw new Error('Session-local model selection is unavailable')
        }
        const prior = expected ?? sharedSelection()
        if (prior === undefined) throw new Error('Choose a model for this session first')
        await llm.resolveCallConfig(selected)
        if (!sameSelection(expected, agent.model.current())) {
          throw new Error('The session model changed while the route was being checked. Try again.')
        }
        // AgentModel.select appends only to this Session. The controller's
        // selectModel additionally changes the deployment default.
        agent.model.select(selected)
        try {
          await modes.put(sessionId, next)
        } catch (error) {
          if (sameSelection(selected, agent.model.current())) agent.model.select(prior)
          throw error
        }
      }

      const modeState = (current, actual) => {
        const activeSingle = current?.mode === 'single' && actual !== undefined && current.routes[0] === actual.provider
        const requiresPrimary = current?.mode === 'multi'
          && (actual === undefined || providerNames(config).includes(actual.provider))
        return activeSingle
          ? { kind: 'single', route: actual.provider, model: actual.model, effort: actual.reasoningEffort ?? '', routes: [] }
          : current?.mode === 'multi' && !requiresPrimary
            ? { kind: 'multi', route: '', model: '', effort: '', routes: current.routes }
            : { kind: 'native', route: '', model: '', effort: '', routes: [] }
      }

      const readStatus = (agent, current, actual) => {
        const routable = routableProviders()
        return {
          mode: modeState(current, actual),
          routes: [...availableDelegates(agent)],
          singleRoutes: providerNames(config).filter(name => routable.has(name)),
        }
      }

      // Read the same scoped state through the Gateway without creating a slash-command lifecycle.
      void registerModeStatus(ctx, agent => {
        const id = sessionKey(agent)
        return forSession(id, () => readStatus(agent, modes.get(id), agent.model?.current()))
      }).catch(error => ctx.logger?.warn?.(`subagent-manager: mode query unavailable: ${String(error)}`))

      ctx.inject(['commands'], (child) => {
        child.effect(() => child.commands.register({
          name: 'agents',
          description: 'Show or set this Session agent mode: native, single <route> [model] [effort], multi <route,route>',
          input: { hint: 'native | single codex gpt-6-astra high | multi codex,claude-code' },
          handler: async ({ agent, rawInput }) => {
            const sessionId = sessionKey(agent)
            const success = text => ({ kind: 'success', text })
            const failure = text => ({ kind: 'error', text })
            let parts = rawInput.trim().split(/\s+/).filter(Boolean)
            if (parts[0] === 'routes') return success(`routes=${providerNames(config).join(',')}`)
            if (parts[0] === 'singleRoutes') {
              const routable = routableProviders()
              return success(`singleRoutes=${providerNames(config).filter(name => routable.has(name)).join(',')}`)
            }
            if (parts[0] === 'models') {
              if (parts[1] === undefined) return failure('models needs a route')
              return success(`models=${(await agentModels(ctx, parts[1])).join(',')}`)
            }

            return forSession(sessionId, async () => {
              const current = modes.get(sessionId)
              const actual = agent.model?.current()
              const activeSingle = current?.mode === 'single' && actual !== undefined && current.routes[0] === actual.provider
              const requiresPrimary = current?.mode === 'multi'
                && (actual === undefined || providerNames(config).includes(actual.provider))
              if (parts[0] === 'status') return success(`mode-json=${JSON.stringify(readStatus(agent, current, actual))}`)
              const status = modeState(current, actual)
              if (parts.length === 0) {
                if (status.kind === 'single') return success(`mode=single:${status.route}:${status.model}${status.effort === '' ? '' : `:${status.effort}`}`)
                if (status.kind === 'multi') return success(`mode=multi:${status.routes.join(',')}`)
                return success('mode=native')
              }
              if (parts[0] === 'default') {
                if (current !== undefined) return success('mode=kept')
                const configured = routingConfig().defaultMode
                if (typeof configured !== 'string' || configured.trim() === '') return success('mode=skip')
                parts = configured.trim().split(/\s+/)
              }

              const storedSelection = current?.previousProvider === undefined
                ? undefined
                : {
                    provider: current.previousProvider,
                    model: current.previousModel ?? '',
                    ...(current.previousReasoningEffort === undefined ? {} : { reasoningEffort: current.previousReasoningEffort }),
                  }
              const mode = parts[0]
              try {
                if (mode === 'single') {
                  const route = parts[1]
                  if (!providerNames(config).includes(route) || !routableProviders().has(route)) {
                    return failure(`No single route is available for "${route ?? ''}"`)
                  }
                  const model = parts[2] ?? providerModel(config, route)
                  const effort = parts[3]
                  const previous = (activeSingle ? storedSelection : actual) ?? sharedSelection()
                  if (model === '' || previous === undefined) return failure('Choose a model for this session first')
                  const selected = { provider: route, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
                  await setMode(agent, sessionId, {
                    mode: 'single', routes: [route], model,
                    ...(effort === undefined ? {} : { reasoningEffort: effort }),
                    previousProvider: previous.provider,
                    previousModel: previous.model,
                    ...(previous.reasoningEffort === undefined ? {} : { previousReasoningEffort: previous.reasoningEffort }),
                  }, selected, actual)
                  return success(`mode=single:${route}:${model}${effort === undefined ? '' : `:${effort}`}`)
                }

                if (mode !== 'native' && mode !== 'multi') return failure(`unknown mode "${mode}"; use native, single, or multi`)
                const routes = mode === 'multi' ? [...new Set((parts[1] ?? '').split(',').filter(Boolean))] : []
                if (mode === 'multi') {
                  const available = availableDelegates(agent)
                  if (routes.length === 0 || routes.some(route => !available.has(route))) {
                    return failure('Choose installed delegation routes, such as multi codex,claude-code')
                  }
                }

                let restored = activeSingle || requiresPrimary ? storedSelection ?? sharedSelection() : actual
                if (mode === 'multi' && (restored === undefined || providerNames(config).includes(restored.provider))) {
                  const primary = sharedSelection()
                  restored = primary !== undefined && !providerNames(config).includes(primary.provider) ? primary : undefined
                }
                if (restored === undefined && (activeSingle || requiresPrimary || mode === 'multi')) {
                  return failure('Choose a primary model in the session model selector first')
                }
                await setMode(agent, sessionId, { mode, routes, model: '' }, restored === actual ? undefined : restored, actual)
                return success(mode === 'multi' ? `mode=multi:${routes.join(',')}` : 'mode=native')
              } catch (error) {
                return failure(`Unable to change session mode: ${String(error?.message ?? error)}`)
              }
            })
          },
        }), 'subagent-manager: mode command')
      })
    }).then(() => { trace('modes opened, command registered') }).catch((error) => {
      trace(`modes failed: ${String(error?.stack ?? error).slice(0, 600)}`)
      ctx.logger?.warn?.(`subagent-manager: session mode storage unavailable: ${String(error)}`)
    })
  })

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

  const sectionRevision = () => settings.describe().find(item => item.ns === NS)?.revision
  const writeSection = (items, revision) => settings.update(NS, { providers: items }, revision)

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
    const revision = sectionRevision()
    if (revision === undefined) return
    const section = readSection()
    const discovered = await discover(ctx)
    if (sectionRevision() !== revision) return
    if (JSON.stringify(section) !== lastSeen) {
      // The section is the user's intent: push it onto the provider rows.
      let failures = 0
      for (const item of section) {
        if (sectionRevision() !== revision) return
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
    const known = new Set(section.map(item => item.id))
    const added = [...discovered.values()].filter(item => !known.has(item.id))
    if (added.length > 0) {
      await writeSection([...section, ...added], revision)
      lastSeen = JSON.stringify([...section, ...added])
      return
    }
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
      await writeSection(pulled, revision)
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

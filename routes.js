/**
 * Local coding agents as Session model routes.
 *
 * Registering a provider on the LLM seam puts it in the ordinary model
 * selector, so a Session that selects it sends every model request to that
 * agent instead of the configured LLM: the harness model never sees the turn,
 * which is what makes "this Session only talks to Codex" a structural
 * guarantee rather than a prompt instruction.
 *
 * The route answers with text only: the agent runs its own tools.
 *
 * @module @local/dsh-subagent-manager/routes
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gatewaySpawn, resolveCodexGateway } from './codex-gateway.js'
import { codexModels } from './codex-catalog.js'
import { createTranscriptTracker, renderPrompt, renderTurns } from './render.js'
import { createCodexPool } from './codex-thread.js'

/** Provider route registered on the LLM seam. */
export const PROVIDER = 'codex'

/** Display name shown by the model selector. */
export const PROVIDER_NAME = 'Codex (agent)'

/** Context capacity declared to the harness; Codex owns the real window. */
const CONTEXT_WINDOW = 200_000

/**
 * Build the Codex model route for this profile.
 * @param options - host context, profile directory, and a live settings reader.
 * @returns an adapter the LLM seam accepts; register it with `ctx.llm.registerAdapter`.
 */
export function createCodexRoute(options) {
  const { ctx, profileDir, settings } = options
  const require = createRequire(join(profileDir, 'package.json'))

  /** @returns the Codex CLI entry the installed provider drives. */
  const entry = () => require.resolve('@openai/codex/bin/codex.js')

  /**
   * Resolve the Session's working directory so the agent reads the right tree.
   * @param sessionId - session stamped on the request.
   * @returns an absolute directory path.
   */
  const workingDirectory = (sessionId) => {
    try {
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get?.(sessionId)
      const path = session === undefined ? undefined : ctx.get('workingDirectory')?.get?.(session)
      if (typeof path === 'string' && path !== '') return path
    } catch {
      // Fall back to the process directory when the session is not resolvable.
    }
    return process.cwd()
  }

  /**
   * @param provider - the registered route.
   * @param model - exact model id.
   * @returns exact-route metadata.
   */
  const resolveModel = (provider, model) => ({
    provider,
    id: model,
    name: model,
    context: { contextWindow: CONTEXT_WINDOW },
    inputModalities: ['text'],
    reasoning: { efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].map(id => ({ id, name: id })) },
  })

  const adapter = {
    providerInfo: provider => ({ id: provider, name: PROVIDER_NAME }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({ width: image.width, height: image.height, maxBytes: image.bytes }),
    async listModels(provider) {
      await refreshGateway()
      const { fallbackModels } = settings()
      let entryPath
      try {
        entryPath = entry()
      } catch {
        return fallbackModels.map(id => ({ provider, id, name: id }))
      }
      // The gateway is passed on purpose: the answer must describe the route
      // these turns take, not whatever a gateway-less probe cached earlier.
      const models = await codexModels(entryPath, gateway.current ?? null).catch(() => [])
      const list = models.length > 0 ? models : fallbackModels.map(id => ({ id, name: id }))
      return list.map(model => ({ provider, id: model.id, name: model.name }))
    },
    resolveModel,
    async prepareCall(provider, model) {
      return { model: resolveModel(provider, model), stream: request => stream(request) }
    },
  }

  const tracker = createTranscriptTracker()
  // The local Codex gateway rotates its token, so it is re-read while the
  // route runs; new threads pick up the current answer.
  const gateway = { current: undefined, checkedAt: 0 }
  const refreshGateway = async () => {
    if (Date.now() - gateway.checkedAt < 60_000) return gateway.current
    gateway.checkedAt = Date.now()
    gateway.current = await resolveCodexGateway().catch(() => undefined)
    return gateway.current
  }
  const pool = createCodexPool({
    approvalMode: () => settings().approvalMode,
    spawn: () => gatewaySpawn(gateway.current),
  })
  ctx.effect(() => () => { pool.dispose() }, 'subagent-manager: codex threads')
  let ephemeralCount = 0
  const active = new Set()

  /**
   * Stream one agent turn as harness chunks.
   * @param request - the assembled model request.
   * @returns chunk stream; text arrives as the agent produces it.
   */
  async function* stream(request) {
    request.signal?.throwIfAborted()
    const sessionId = request.sessionId
    const durable = typeof sessionId === 'string' && sessionId !== ''
    const key = durable ? sessionId : `ephemeral:${ephemeralCount++}`
    if (active.has(key)) throw new Error('Codex already has a running turn for this session')
    active.add(key)
    let open = false
    let text = ''
    let completed = false
    try {
      const { approvalMode, reasoningEffort } = settings()
      const effort = request.reasoningEffort || reasoningEffort || undefined
      await refreshGateway()
      request.signal?.throwIfAborted()
      let entryPath
      try {
        entryPath = entry()
      } catch (error) {
        throw new Error(`codex route is unavailable: ${String(error?.message ?? error)}`)
      }
      const turns = renderTurns(request.messages)
      if (turns.length === 0) throw new Error('codex route received no user text to answer')
      const cwd = workingDirectory(sessionId)
      const model = typeof request.model === 'string' ? request.model : ''
      const delta = durable && pool.warm(key, { cwd, model, approvalMode }) ? tracker.delta(key, turns) : undefined
      if (durable && delta === undefined) {
        pool.drop(key)
        tracker.forget(key)
      }
      for await (const event of pool.turn({
        key,
        entry: entryPath,
        cwd,
        model,
        approvalMode,
        effort,
        prompt: delta ?? renderPrompt(request.messages),
        signal: request.signal,
      })) {
        if (event.type !== 'text') continue
        if (!open) {
          open = true
          yield { type: 'block-start', index: 0, blockType: 'text' }
        }
        text += event.text
        yield { type: 'text-delta', index: 0, text: event.text }
      }
      if (durable) tracker.commit(key, turns)
      completed = true
    } finally {
      if (!durable || !completed) {
        pool.drop(key)
        tracker.forget(key)
      }
      active.delete(key)
    }
    if (!open) yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  return adapter
}

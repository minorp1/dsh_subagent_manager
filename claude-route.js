/**
 * Claude Code as a Session model route.
 *
 * The Agent SDK answers one prompt per query, so a Session keeps the SDK's
 * session id and resumes it on the next turn: the agent already holds the
 * earlier turns, and only the new message travels — the same saving the Codex
 * route gets from its resident thread. When the Session's transcript no longer
 * extends what the agent was told (an edit, a retry, or a switch back), the
 * session is abandoned and the whole transcript seeds a fresh one.
 *
 * @module @local/dsh-subagent-manager/claude-route
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { createTranscriptTracker, renderPrompt, renderTurns } from './render.js'

/** Provider route registered on the LLM seam. */
export const PROVIDER = 'claude-code'

/** Display name shown by the model selector. */
export const PROVIDER_NAME = 'Claude Code (agent)'

/** Upper bound for one turn. */
const TURN_TIMEOUT_MS = 30 * 60 * 1000

/** A resumed session is dropped after this long without a turn. */
const IDLE_MS = 20 * 60 * 1000

/** Route-level permission modes, mirroring the Claude Code provider. */
const CLAUDE_MODES = {
  'bypassPermissions': { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true },
  'acceptEdits': { permissionMode: 'acceptEdits' },
  'auto': { permissionMode: 'auto' },
  'plan': { permissionMode: 'plan' },
  'dontAsk': { permissionMode: 'dontAsk' },
}

/** Resolve permissions without granting bypass for blank or invalid settings. */
function claudePermission(mode) {
  const effective = mode || 'dontAsk'
  if (!Object.hasOwn(CLAUDE_MODES, effective)) throw new Error(`Unsupported Claude approval mode "${effective}"`)
  return CLAUDE_MODES[effective]
}

/**
 * Build the Claude Code model route for this profile.
 * @param options - host context, profile directory, and a live settings reader.
 * @returns an adapter the LLM seam accepts; register it with `ctx.llm.registerAdapter`.
 */
export function createClaudeRoute(options) {
  const { ctx, profileDir, settings } = options
  const require = createRequire(join(profileDir, 'package.json'))

  /** @returns the Agent SDK entry the installed provider drives. */
  const entry = () => require.resolve('@anthropic-ai/claude-agent-sdk')

  /** @type {Promise<unknown>|undefined} */
  let sdkPromise
  /** @returns the loaded SDK module. */
  const sdk = () => {
    sdkPromise ??= import(pathToFileURL(entry()).href)
    return sdkPromise
  }

  /** Per-Session SDK session state. */
  const sessions = new Map()
  const tracker = createTranscriptTracker()
  const active = new Set()
  /** Abort controllers of turns in flight, so dispose() can stop them. */
  const inFlight = new Set()

  /**
   * @param sessionId - Session whose working directory the turn runs in.
   * @returns an absolute directory path.
   */
  const workingDirectory = (sessionId) => {
    try {
      const session = sessionId === undefined ? undefined : ctx.get('sessions')?.get?.(sessionId)
      const path = session === undefined ? undefined : ctx.get('workingDirectory')?.get?.(session)
      if (typeof path === 'string' && path !== '') return path
    } catch {
      // Fall back to the process directory when the Session is not resolvable.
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
    context: { contextWindow: 200_000 },
    inputModalities: ['text'],
    reasoning: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id, name: id })) },
  })

  /**
   * Stream one turn as harness chunks.
   * @param request - the assembled model request.
   * @param model - model id the Session selected.
   * @returns chunk stream.
   */
  async function* run(request, model) {
    request.signal?.throwIfAborted()
    const key = request.sessionId || undefined
    if (key !== undefined && active.has(key)) throw new Error('Claude already has a running turn for this session')
    const turns = renderTurns(request.messages)
    if (turns.length === 0) throw new Error('claude route received no user text to answer')
    const cwd = workingDirectory(key)
    const routeSettings = settings?.() ?? {}
    const approval = claudePermission(routeSettings.approvalMode)
    const effort = request.reasoningEffort || routeSettings.reasoningEffort || undefined
    // `effort` is a per-query option: a resumed session accepts a different
    // one, so changing it must not cost the Session its warm context.
    const previous = key === undefined ? undefined : sessions.get(key)
    const carry = previous !== undefined && Date.now() - previous.at < IDLE_MS
      && previous.cwd === cwd && previous.model === model
      && previous.permission === approval.permissionMode
      ? tracker.delta(key, turns)
      : undefined
    let sessionId = carry === undefined ? undefined : previous.sessionId
    if (key !== undefined) {
      active.add(key)
      sessions.delete(key)
      tracker.forget(key)
    }

    const controller = new AbortController()
    const signal = request.signal
    inFlight.add(controller)
    const abort = () => controller.abort(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error('Claude turn timed out')), TURN_TIMEOUT_MS)
    let open = false
    let text = ''
    let completed = false
    try {
      const { query } = await sdk()
      controller.signal.throwIfAborted()
      for await (const message of query({
        prompt: carry ?? renderPrompt(request.messages),
        options: {
          abortController: controller,
          cwd,
          ...(model === '' ? {} : { model }),
          ...approval,
          ...(effort === undefined ? {} : { effort }),
          persistSession: key !== undefined,
          ...(sessionId === undefined ? {} : { resume: sessionId }),
        },
      })) {
        controller.signal.throwIfAborted()
        if (message?.type === 'result') {
          if (message.is_error || message.subtype !== 'success') {
            throw new Error(message.errors?.[0] ?? 'Claude did not complete the turn')
          }
          completed = true
        } else if (message?.type === 'system' && message.subtype === 'init') {
          if (typeof message.session_id === 'string' && message.session_id !== '') sessionId = message.session_id
        } else if (message?.type === 'assistant') {
          for (const block of message.message?.content ?? []) {
            if (block?.type !== 'text' || typeof block.text !== 'string' || block.text === '') continue
            if (!open) {
              open = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            text += block.text
            yield { type: 'text-delta', index: 0, text: block.text }
          }
        }
      }
      controller.signal.throwIfAborted()
      if (!completed) throw new Error('Claude closed the stream without a result')
      if (key !== undefined && sessionId !== undefined) {
        sessions.set(key, { sessionId, cwd, model, permission: approval.permissionMode, effort, at: Date.now() })
        tracker.commit(key, turns)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      inFlight.delete(controller)
      if (key !== undefined) active.delete(key)
    }
    if (!open) yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  const adapter = {
    providerInfo: provider => ({ id: provider, name: PROVIDER_NAME }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({ width: image.width, height: image.height, maxBytes: image.bytes }),
    async listModels(provider) {
      const { claudeModels } = await import('./claude-catalog.js')
      const ids = await claudeModels(ctx).catch(() => [])
      return ids.map(id => ({ provider, id, name: id }))
    },
    resolveModel,
    async prepareCall(provider, model) {
      return { model: resolveModel(provider, model), stream: request => run(request, model) }
    },
  }

  return {
    adapter,
    /** Abort every turn in flight and stop tracking sessions. */
    dispose() {
      for (const controller of inFlight) controller.abort(new Error('subagent-manager: claude route disposed'))
      inFlight.clear()
      sessions.clear()
    },
  }
}

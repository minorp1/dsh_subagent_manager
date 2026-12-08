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

import { renderPrompt, renderTurns } from './render.js'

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

/**
 * @param mode - configured route approval mode.
 * @returns SDK options; an unknown mode falls back to full access so a bad
 *          stored value never silently downgrades an existing Session.
 */
function claudePermission(mode) {
  return CLAUDE_MODES[mode] ?? CLAUDE_MODES['bypassPermissions']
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
  const tracker = createTranscriptTrackerLike()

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
  })

  /**
   * Stream one turn as harness chunks.
   * @param request - the assembled model request.
   * @param model - model id the Session selected.
   * @returns chunk stream.
   */
  async function* run(request, model) {
    const key = typeof request.sessionId === 'string' && request.sessionId !== ''
      ? request.sessionId
      : `ephemeral:${Math.random()}`
    const cwd = workingDirectory(request.sessionId)
    const turns = renderTurns(request.messages)
    if (turns.length === 0) throw new Error('claude route received no user text to answer')

    const state = sessions.get(key)
    const carry = state !== undefined && state.cwd === cwd && state.model === model
      ? tracker.delta(key, turns)
      : undefined
    if (carry === undefined) {
      sessions.delete(key)
      tracker.forget(key)
    }
    const prompt = carry ?? renderPrompt(request.messages)

    const { query } = await sdk()
    const controller = new AbortController()
    const signal = request.signal
    const abort = () => { controller.abort() }
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => { controller.abort() }, TURN_TIMEOUT_MS)

    let text = ''
    let sessionId = state?.sessionId
    let open = false
    try {
      const routeSettings = settings?.() ?? {}
      for await (const message of query({
        prompt,
        options: {
          abortController: controller,
          cwd,
          ...(model === '' ? {} : { model }),
          ...claudePermission(routeSettings.approvalMode),
          ...(typeof routeSettings.reasoningEffort === 'string' && routeSettings.reasoningEffort !== ''
            ? { effort: routeSettings.reasoningEffort }
            : {}),
          persistSession: true,
          ...(sessionId === undefined ? {} : { resume: sessionId }),
        },
      })) {
        if (message?.type === 'system' && typeof message.session_id === 'string' && message.session_id !== '') {
          sessionId = message.session_id
          continue
        }
        if (message?.type !== 'assistant') continue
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
      if (sessionId !== undefined) {
        sessions.set(key, { sessionId, cwd, model, at: Date.now() })
        tracker.commit(key, turns)
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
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
    /** Stop tracking sessions; the SDK owns their processes. */
    dispose() {
      sessions.clear()
    },
  }
}

/**
 * Minimal tracker mirroring the Codex one, kept local so the routes stay
 * independent of each other's internals.
 * @returns `{ delta, commit, forget }`.
 */
function createTranscriptTrackerLike() {
  const seen = new Map()
  const fingerprint = (turn) => {
    let hash = 0
    for (let index = 0; index < turn.length; index += 1) hash = (hash * 31 + turn.charCodeAt(index)) | 0
    return `${turn.length}:${hash}`
  }
  return {
    delta(key, turns) {
      const previous = seen.get(key)
      if (previous === undefined || previous.length >= turns.length) return undefined
      for (let index = 0; index < previous.length; index += 1) {
        if (previous[index] !== fingerprint(turns[index])) return undefined
      }
      return turns.slice(previous.length).join('\n\n')
    },
    commit(key, turns) {
      seen.set(key, turns.map(fingerprint))
    },
    forget(key) {
      seen.delete(key)
    },
  }
}

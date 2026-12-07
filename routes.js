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
import { createCodexPool } from './codex-thread.js'
import { codexModels } from './codex-route.js'

/** Provider route registered on the LLM seam. */
export const PROVIDER = 'codex'

/** Display name shown by the model selector. */
export const PROVIDER_NAME = 'Codex (agent)'

/** Context capacity declared to the harness; Codex owns the real window. */
const CONTEXT_WINDOW = 200_000

/** Role labels used when a Session transcript is handed to the agent. */
const ROLE_LABELS = {
  user: '用户',
  assistant: '助手',
  tool: '工具结果',
  developer: '开发者',
}

/** Instruction prefix framing the transcript as the agent's own conversation. */
const PREAMBLE = [
  '你在 DeepSeek Harness 的一个会话中承担全部回答。',
  '下面是截至目前的完整对话记录，最后一条是用户的新消息。',
  '请直接处理最后一条消息，只输出面向用户的回答正文，不要复述这段说明。',
].join('')

/**
 * Flatten one message's blocks into the text an agent can read.
 * @param content - message content blocks.
 * @returns plain text, empty when the message carries nothing readable.
 */
function blocksText(content) {
  const parts = []
  for (const block of content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'tool-call') parts.push(`[调用工具 ${String(block.name)}]`)
    else if (block?.type === 'image' || block?.type === 'file') parts.push('[附件已省略]')
  }
  return parts.join('\n').trim()
}

/**
 * Render the assembled request as a single task for the agent.
 * @param messages - ordered request messages.
 * @returns the prompt body.
 */
export function renderTurns(messages) {
  const turns = []
  for (const message of messages ?? []) {
    // The harness system prompt describes tools this route does not expose.
    if (message?.role === 'system') continue
    const text = blocksText(message?.content)
    if (text === '') continue
    turns.push(`${ROLE_LABELS[message.role] ?? message.role}：${text}`)
  }
  return turns
}

/**
 * Render the whole transcript as one seeding prompt.
 * @param messages - ordered request messages.
 * @returns the prompt body.
 */
export function renderPrompt(messages) {
  return `${PREAMBLE}\n\n${renderTurns(messages).join('\n\n')}`
}

/**
 * Remember which transcript entries a warm thread already holds.
 *
 * A resident thread only needs what it has not been told yet; the fingerprint
 * list proves the earlier entries are unchanged, so anything else means the
 * Session edited, forked, or retried and the thread must be re-seeded.
 * @returns the tracker handle.
 */
function createTranscriptTracker() {
  const seen = new Map()

  /**
   * @param turn - one rendered transcript entry.
   * @returns a short stable fingerprint.
   */
  const fingerprint = (turn) => {
    let hash = 0
    for (let index = 0; index < turn.length; index += 1) {
      hash = (hash * 31 + turn.charCodeAt(index)) | 0
    }
    return `${turn.length}:${hash}`
  }

  return {
    /**
     * @param key - Session identity.
     * @param turns - the whole transcript as rendered entries.
     * @returns the unread tail, or undefined when the thread cannot be reused.
     */
    delta(key, turns) {
      const previous = seen.get(key)
      if (previous === undefined || previous.length >= turns.length) return undefined
      for (let index = 0; index < previous.length; index += 1) {
        if (previous[index] !== fingerprint(turns[index])) return undefined
      }
      return turns.slice(previous.length).join('\n\n')
    },
    /**
     * @param key - Session identity.
     * @param turns - the transcript the thread now holds.
     */
    commit(key, turns) {
      seen.set(key, turns.map(fingerprint))
    },
    /** @param key - Session identity. */
    forget(key) {
      seen.delete(key)
    },
  }
}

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
      const models = await codexModels(entryPath, gateway.current).catch(() => [])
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

  /**
   * Stream one agent turn as harness chunks.
   * @param request - the assembled model request.
   * @returns chunk stream; text arrives as the agent produces it.
   */
  async function* stream(request) {
    const { approvalMode } = settings()
    await refreshGateway()
    let entryPath
    try {
      entryPath = entry()
    } catch (error) {
      throw new Error(`codex route is unavailable: ${String(error?.message ?? error)}`)
    }
    const turns = renderTurns(request.messages)
    if (turns.length === 0) throw new Error('codex route received no user text to answer')
    const cwd = workingDirectory(request.sessionId)
    const model = typeof request.model === 'string' ? request.model : ''
    const sessionId = request.sessionId
    const durable = typeof sessionId === 'string' && sessionId !== ''
    const key = durable ? sessionId : `ephemeral:${ephemeralCount++}`
    // A warm thread only needs what it has not been told yet; anything else
    // re-seeds it from the whole transcript.
    const delta = durable && pool.warm(key, { cwd, model, approvalMode }) ? tracker.delta(key, turns) : undefined
    if (durable && delta === undefined) {
      pool.drop(key)
      tracker.forget(key)
    }
    const prompt = delta ?? renderPrompt(request.messages)
    let open = false
    let text = ''
    try {
      for await (const event of pool.turn({
        key,
        entry: entryPath,
        cwd,
        model,
        approvalMode,
        prompt,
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
    } finally {
      if (!durable) pool.drop(key)
    }
    if (!open) yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  return adapter
}

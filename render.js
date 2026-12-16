/**
 * Transcript rendering shared by every agent route.
 *
 * A route answers as an LLM provider, so it receives the assembled request
 * messages and must flatten them into one prompt for a CLI agent. Keeping the
 * renderer here means the Codex and Claude routes hand an agent exactly the
 * same text, and the transcript tracker can decide what a warm session already
 * holds.
 *
 * @module @local/dsh-subagent-manager/render
 */

import { createHash } from 'node:crypto'

/**
 * Role labels used when a Session transcript is handed to the agent.
 *
 * The agent receives the whole transcript as one prompt with no history of
 * its own, so the labels are information, not decoration. They are the
 * English names both Codex and Claude Code use natively, regardless of the
 * UI locale: a Chinese label here would be a locale leak into the prompt.
 */
const ROLE_LABELS = {
  user: 'User',
  assistant: 'Assistant',
  tool: 'Tool result',
  developer: 'Developer',
}

/**
 * Minimal framing that tells the agent what it is looking at. Design doc
 * §2.2 wants "zero extra framing"; this is the least that still makes a
 * flattened transcript unambiguous, and it is the only prose the route adds.
 */
const PREAMBLE = [
  'You answer for one Session of DeepSeek Harness.',
  'Below is the conversation so far; the last message is the user\'s new one.',
  'Handle that last message directly and output only the reply to the user; do not restate this note.',
].join(' ')

/**
 * Flatten one message's blocks into the text an agent can read.
 * @param content - message content blocks.
 * @returns plain text, empty when the message carries nothing readable.
 */
function blocksText(content) {
  const parts = []
  for (const block of content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block?.type === 'tool-call') parts.push(`[called tool ${String(block.name)}]`)
    else if (block?.type === 'image' || block?.type === 'file') parts.push('[attachment omitted]')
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
    turns.push(`${ROLE_LABELS[message.role] ?? message.role}: ${text}`)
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
export function createTranscriptTracker() {
  const seen = new Map()

  /**
   * A collision here means the tracker believes a warm thread already holds a
   * message it never saw, and the agent silently misses a turn — the one
   * failure this bundle must not have. So the fingerprint is sha-256, not a
   * cheap rolling hash; one digest per transcript entry is nothing next to
   * the agent round trip it guards.
   * @param turn - one rendered transcript entry.
   * @returns a stable, collision-free-in-practice fingerprint.
   */
  const fingerprint = (turn) => createHash('sha256').update(turn).digest('base64')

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

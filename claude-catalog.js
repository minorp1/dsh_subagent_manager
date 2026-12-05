/**
 * Live model catalogue of the local Claude Code CLI.
 *
 * The Agent SDK exposes `supportedModels()` on a query handle, so the subagent
 * page can offer the aliases this installation accepts instead of a guessed
 * list. A lookup opens one query in streaming-input mode without sending a
 * prompt, asks once, and aborts; results are cached for ten minutes.
 *
 * @module @local/dsh-subagent-manager/claude-catalog
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** How long a successful catalogue answer is reused. */
const TTL_MS = 600_000

/** Upper bound for one query round trip. */
const TIMEOUT_MS = 25_000

/** Last successful answer; an empty list means "never answered". */
let cached = { at: 0, ids: [] }

/**
 * Resolve the SDK module the installed Claude provider drives.
 * @param profileDir - profile directory whose node_modules holds the package.
 * @returns absolute path to the SDK entry.
 */
function resolveEntry(profileDir) {
  return createRequire(join(profileDir, 'package.json')).resolve('@anthropic-ai/claude-agent-sdk')
}

/**
 * Ask one short-lived query for its supported models.
 * @param entry - absolute SDK entry path.
 * @returns model aliases the CLI accepts.
 */
async function query(entry) {
  const sdk = await import(pathToFileURL(entry).href)
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, TIMEOUT_MS)
  /** Streaming input that never yields: the session opens without a prompt. */
  async function* idle() {
    await new Promise((resolve) => {
      if (controller.signal.aborted) resolve(undefined)
      else controller.signal.addEventListener('abort', () => { resolve(undefined) }, { once: true })
    })
  }
  try {
    const handle = sdk.query({
      prompt: idle(),
      options: {
        abortController: controller,
        cwd: homedir(),
        permissionMode: 'plan',
        settingSources: [],
      },
    })
    const models = await handle.supportedModels()
    const ids = []
    for (const model of models) {
      const value = typeof model?.value === 'string' ? model.value : ''
      // `default` restates the empty value's meaning; keep the field unambiguous.
      if (value === '' || value === 'default' || ids.includes(value)) continue
      ids.push(value)
    }
    return ids
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/**
 * Models the installed Claude Code CLI accepts.
 * @param ctx - host context of this plugin.
 * @returns cached model aliases; the previous answer when a lookup fails.
 */
export async function claudeModels(ctx) {
  if (Date.now() - cached.at < TTL_MS) return cached.ids
  const profileDir = ctx.get('profileContext')?.dir
  if (typeof profileDir !== 'string') return cached.ids
  let entry
  try {
    entry = resolveEntry(profileDir)
  } catch {
    return cached.ids
  }
  const ids = await query(entry).catch(() => undefined)
  // A failed lookup still backs off: retrying on every tick would respawn the CLI.
  cached = { at: Date.now(), ids: ids ?? cached.ids }
  return cached.ids
}

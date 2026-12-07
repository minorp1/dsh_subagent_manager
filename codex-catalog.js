/**
 * Live model catalogue of the local Codex CLI.
 *
 * The Codex app-server answers `model/list` with the models the signed-in
 * account may actually use, so the subagent page offers what the CLI would
 * accept instead of a hand-maintained list. Each lookup spawns a one-shot
 * `codex app-server --stdio`, performs the initialize/initialized handshake,
 * asks once, and exits; results are cached for ten minutes.
 *
 * @module @local/dsh-subagent-manager/codex-catalog
 */

import { spawn } from 'node:child_process'
import { gatewayModels, mergeCatalogue, resolveCodexGateway } from './codex-gateway.js'
import { createRequire } from 'node:module'
import { join } from 'node:path'

/** How long a successful catalogue answer is reused. */
const TTL_MS = 600_000

/** Upper bound for one app-server round trip. */
const TIMEOUT_MS = 20_000

/** Last successful answer; an empty list means "never answered". */
let cached = { at: 0, ids: [] }

/**
 * Resolve the CLI entry the installed Codex provider drives.
 * @param profileDir - profile directory whose node_modules holds the package.
 * @returns absolute path to the CLI entry.
 */
function resolveEntry(profileDir) {
  return createRequire(join(profileDir, 'package.json')).resolve('@openai/codex/bin/codex.js')
}

/**
 * Ask one freshly spawned app-server for the account's model list.
 * @param entry - absolute CLI entry path.
 * @returns model ids in catalogue order.
 */
function query(entry) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, 'app-server', '--stdio'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let settled = false
    /** @param error - failure to report. @param ids - accepted model ids. */
    const finish = (error, ids) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeAllListeners()
      child.stdin.destroy()
      child.kill()
      if (error === undefined) resolve(ids)
      else reject(error)
    }
    const timer = setTimeout(() => { finish(new Error('codex model/list timed out')) }, TIMEOUT_MS)
    /** @param message - JSON-RPC frame to write. */
    const send = (message) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        finish(new Error('codex app-server stdin closed'))
      }
    }
    child.on('error', error => { finish(error) })
    child.on('exit', () => { finish(new Error('codex app-server exited before answering')) })
    child.stdin.on('error', () => { finish(new Error('codex app-server stdin closed')) })
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line === '') continue
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id === 1 && message.result !== undefined) {
          send({ jsonrpc: '2.0', method: 'initialized' })
          send({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} })
          continue
        }
        if (message.id === 2) {
          const models = message.result?.data
          if (!Array.isArray(models)) {
            finish(new Error('codex model/list returned no data'))
            return
          }
          finish(undefined, models.flatMap(model => (
            typeof model?.id === 'string' && model.id !== '' ? [model.id] : []
          )))
        }
      }
    })
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.0.1' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
    })
  })
}

/**
 * Models the signed-in Codex account may use.
 * @param ctx - host context of this plugin.
 * @returns cached model ids; the previous answer when a lookup fails.
 */
export async function codexModels(ctx) {
  if (Date.now() - cached.at < TTL_MS) return cached.ids
  const profileDir = ctx.get('profileContext')?.dir
  if (typeof profileDir !== 'string') return cached.ids
  let entry
  try {
    entry = resolveEntry(profileDir)
  } catch {
    return cached.ids
  }
  const gateway = await resolveCodexGateway().catch(() => undefined)
  const listed = gateway === undefined
    ? []
    : await gatewayModels(gateway).catch(() => [])
  const ids = listed.length > 0
    ? mergeCatalogue(gateway, listed).map(model => model.id)
    : mergeCatalogue(gateway, await query(entry).catch(() => []).then(list => (list ?? []).map(id => ({ id, name: id })))).map(model => model.id)
  // A failed lookup still backs off: retrying on every tick would respawn the CLI.
  cached = { at: Date.now(), ids: ids.length > 0 ? ids : cached.ids }
  return cached.ids
}

/**
 * Live model catalogue of the local Codex CLI.
 *
 * Both halves that need the list — the model selector (`routes.js`) and the
 * manager page (`index.js`) — read it from here, so they can never disagree
 * about which models the account or gateway serves.
 *
 * The gateway's `/models` endpoint is authoritative while a gateway is active.
 * Otherwise one short-lived `codex app-server --stdio` answers `model/list`
 * with the models the signed-in account may actually use; the result is cached
 * for ten minutes, including a failed lookup, so a broken login cannot respawn
 * the CLI on every reconcile tick.
 *
 * @module @local/dsh-subagent-manager/codex-catalog
 */

import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gatewayModels, gatewaySpawn, mergeCatalogue, resolveCodexGateway } from './codex-gateway.js'

/** How long an answer is reused, successful or not. */
const TTL_MS = 600_000

/** Upper bound for one app-server round trip. */
const TIMEOUT_MS = 20_000

/** Bytes of stderr kept around to explain a failed probe. */
const STDERR_TAIL_BYTES = 2048

/**
 * Last answer: `{ id, name }` entries in catalogue order, plus the gateway
 * it was computed under, so a gateway that appears or disappears is noticed
 * before the TTL expires.
 */
let cached = { at: 0, models: [], baseUrl: undefined }

/**
 * Resolve the CLI entry the installed Codex provider drives.
 * @param profileDir - profile directory whose node_modules holds the package.
 * @returns absolute path to the CLI entry.
 */
function resolveEntry(profileDir) {
  return createRequire(join(profileDir, 'package.json')).resolve('@openai/codex/bin/codex.js')
}

/**
 * Ask one freshly spawned app-server for its model list.
 * @param entry - absolute CLI entry path.
 * @param gateway - live gateway, so the probe lists what the turns will use.
 * @returns `{ id, name }` entries in catalogue order.
 */
function query(entry, gateway) {
  return new Promise((resolve, reject) => {
    const plan = gateway === undefined ? { args: [], env: {} } : gatewaySpawn(gateway)
    const child = spawn(process.execPath, [entry, ...plan.args, 'app-server', '--stdio'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...plan.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let stderr = ''
    let settled = false
    /** @param error - failure to report. @param models - accepted models. */
    const finish = (error, models) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeAllListeners()
      child.stdin.destroy()
      child.kill()
      if (error === undefined) resolve(models)
      else {
        // A probe that died silently is undebuggable without this.
        if (stderr !== '' && error instanceof Error) error.message += `\nstderr: ${stderr.trim().slice(-STDERR_TAIL_BYTES)}`
        reject(error)
      }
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
    // `close`, not `exit`: the last stdout bytes can arrive after `exit`.
    child.on('close', () => { finish(new Error('codex app-server exited before answering')) })
    child.stdin.on('error', () => { finish(new Error('codex app-server stdin closed')) })
    // stderr must be drained or a chatty child blocks once the pipe fills.
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES) })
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
            typeof model?.id === 'string' && model.id !== ''
              ? [{ id: model.id, name: typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : model.id }]
              : []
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
 * Models the Codex route can run right now.
 *
 * A live gateway answers first. When it is active but lists nothing, the CLI
 * probe is spawned **through** that gateway, so the list describes the models
 * the turns will actually be sent to. One answer serves every caller for the
 * TTL, including a failed lookup, so a broken login cannot respawn the CLI.
 * @param entry - absolute CLI entry path, or a profile directory to resolve it from.
 * @param gateway - result of {@link resolveCodexGateway}, `null` when the caller
 *   already knows there is none, or omitted to detect one here.
 * @returns `{ id, name }` entries; the previous answer when the lookup fails.
 */
export async function codexModels(entry, gateway) {
  const live = gateway === null ? undefined : gateway ?? await resolveCodexGateway().catch(() => undefined)
  const fresh = Date.now() - cached.at < TTL_MS && cached.baseUrl === live?.baseUrl
  if (fresh && cached.models.length > 0) return mergeCatalogue(live, cached.models)
  let entryPath = entry
  if (entryPath !== undefined && !/\.m?js$/.test(entryPath)) {
    try {
      entryPath = resolveEntry(entryPath)
    } catch {
      entryPath = undefined
    }
  }
  const listed = live === undefined ? [] : await gatewayModels(live).catch(() => [])
  const probed = listed.length > 0 || entryPath === undefined ? [] : await query(entryPath, live).catch(() => [])
  const models = listed.length > 0 ? listed : probed
  // Keep the previous answer on failure; the timestamp still advances, which
  // is the backoff that stops a dead CLI from being respawned every tick.
  cached = { at: Date.now(), models: models.length > 0 ? models : cached.models, baseUrl: live?.baseUrl }
  return mergeCatalogue(live, cached.models)
}

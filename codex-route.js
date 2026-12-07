/**
 * Codex model catalogue for the manager page and the model selector.
 *
 * Turn execution lives in `codex-thread.js`, which keeps one warm app-server
 * thread per Session; this module only asks the signed-in account what models
 * it may use.
 *
 * @module @local/dsh-subagent-manager/codex-route
 */

import { spawn } from 'node:child_process'
import { gatewayModels, mergeCatalogue } from './codex-gateway.js'

/** Cached catalogue answer and the moment it was fetched. */
const catalogue = { at: 0, models: [] }

/**
 * Models the signed-in Codex account may use, for the model selector.
 * @param entry - absolute CLI entry path.
 * @returns `{ id, name }` entries in catalogue order.
 */
export async function codexModels(entry, gateway) {
  if (gateway !== undefined) {
    const listed = await gatewayModels(gateway).catch(() => [])
    if (listed.length > 0) return mergeCatalogue(gateway, listed)
  }
  if (Date.now() - catalogue.at < 600_000) return mergeCatalogue(gateway, catalogue.models)
  const child = spawn(process.execPath, [entry, 'app-server', '--stdio'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buffer = ''
  let settled = false
  const models = await new Promise((resolve) => {
    /** @param value - accepted catalogue. */
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeAllListeners()
      child.stdin.destroy()
      child.kill()
      resolve(value)
    }
    const timer = setTimeout(() => { done([]) }, 20_000)
    /** @param message - JSON-RPC frame. */
    const send = (message) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        done([])
      }
    }
    child.on('error', () => { done([]) })
    child.on('exit', () => { done([]) })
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
          const data = message.result?.data
          done(Array.isArray(data)
            ? data.flatMap(model => (typeof model?.id === 'string' && model.id !== ''
              ? [{ id: model.id, name: typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : model.id }]
              : []))
            : [])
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
  catalogue.at = Date.now()
  catalogue.models = models
  return mergeCatalogue(gateway, models)
}

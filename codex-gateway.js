/**
 * Local Codex gateway support.
 *
 * A Codex client that talks to a gateway (a local mirror or proxy) records the
 * address as `openai_base_url` in `~/.codex/config.toml` and keeps the bearer
 * token in `~/.codex/auth.json`. Recent CLI releases ignore that stale key, so
 * a plain `codex app-server` falls back to the ChatGPT account catalogue and
 * rejects models the gateway serves. Passing the address as a `model_providers`
 * entry restores the gateway, and that is what this module prepares.
 *
 * Detection is automatic and fail-safe: no config, no token, or an unreachable
 * gateway leaves the route on the account default.
 *
 * @module @local/dsh-subagent-manager/codex-gateway
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Client version sent when listing gateway models. */
const CLIENT_VERSION = '0.153.4'

/** How long a reachability answer is trusted. */
const PROBE_TTL_MS = 60_000

/** Cached reachability answer, keyed by address. */
const probes = new Map()

/**
 * @param path - absolute file to read.
 * @returns its text, or undefined when it is missing.
 */
function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * @param text - `config.toml` contents.
 * @returns the configured `openai_base_url`, when present.
 */
function baseUrlOf(text) {
  if (text === undefined) return undefined
  const match = /^\s*openai_base_url\s*=\s*"([^"]+)"\s*$/m.exec(text)
  return match?.[1]
}

/**
 * Decide whether the legacy `openai_base_url` key is really the active route.
 *
 * A machine that already declares its own `model_provider` table owns that
 * shape, and overriding it here would change behaviour the user configured
 * deliberately. Only the stock provider (or no provider key) is upgraded.
 * @param text - `config.toml` contents.
 * @returns true when the gateway override may take over.
 */
function mayOverrideProvider(text) {
  const match = /^\s*model_provider\s*=\s*"([^"]*)"\s*$/m.exec(text ?? '')
  return match === null || match[1] === 'openai' || match[1] === ''
}

/**
 * @param text - `auth.json` contents.
 * @returns the bearer token and account id the client uses.
 */
function credentialsOf(text) {
  if (text === undefined) return undefined
  try {
    const auth = JSON.parse(text)
    const token = auth?.tokens?.access_token
    if (typeof token !== 'string' || token === '') return undefined
    const accountId = typeof auth?.tokens?.account_id === 'string' ? auth.tokens.account_id : undefined
    return { token, accountId }
  } catch {
    return undefined
  }
}

/**
 * @param baseUrl - gateway address.
 * @param token - bearer token.
 * @returns true when the gateway answers a model listing.
 */
async function reachable(baseUrl, token) {
  const cached = probes.get(baseUrl)
  if (cached !== undefined && Date.now() - cached.at < PROBE_TTL_MS) return cached.ok
  let ok = false
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/models?client_version=${CLIENT_VERSION}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    })
    ok = response.ok
  } catch {
    ok = false
  }
  probes.set(baseUrl, { at: Date.now(), ok })
  return ok
}

/**
 * Read the gateway the local Codex client is configured for.
 * @param options - allow a caller to point at another home directory.
 * @returns the live gateway, or undefined to keep the account default.
 */
export async function resolveCodexGateway(options = {}) {
  const home = options.home ?? homedir()
  const config = readText(join(home, '.codex', 'config.toml'))
  if (!mayOverrideProvider(config)) return undefined
  const baseUrl = options.baseUrl ?? baseUrlOf(config)
  if (baseUrl === undefined || baseUrl === '') return undefined
  const credentials = credentialsOf(readText(join(home, '.codex', 'auth.json')))
  if (credentials === undefined) return undefined
  if (!await reachable(baseUrl, credentials.token)) return undefined
  return { baseUrl, ...credentials }
}

/**
 * Build the CLI arguments and environment that route a spawned app-server
 * through the gateway.
 * @param gateway - result of {@link resolveCodexGateway}.
 * @returns spawn additions; empty when no gateway is in play.
 */
export function gatewaySpawn(gateway) {
  if (gateway === undefined) return { args: [], env: {} }
  // `-c key=value` parses TOML, so the provider is an inline table. The base
  // URL comes from the user's own config.toml, but it is still escaped as a
  // TOML basic string so a quote or backslash in it cannot break the table.
  const provider = `{ name = "gateway", base_url = ${tomlString(gateway.baseUrl)}, env_key = "OPENAI_API_KEY", wire_api = "responses" }`
  return {
    args: [
      '-c', 'model_provider = "gateway"',
      '-c', `model_providers.gateway = ${provider}`,
    ],
    env: { OPENAI_API_KEY: gateway.token },
  }
}

/**
 * Quote a value as a TOML basic string.
 * @param value - raw text.
 * @returns the quoted, escaped literal.
 */
function tomlString(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Models the gateway accepts but does not advertise.
 *
 * The catalogue endpoint hides a few ids that the `/responses` route serves
 * anyway; they are offered only while a gateway is active, because the
 * ChatGPT account route rejects them. Overridable through the plugin's
 * config so a deployment is not stuck with the ids hardcoded here.
 */
export const DEFAULT_HIDDEN_MODELS = ['gpt-6.2-sol', 'gpt-6.2-astra']

/** Gateway ids that exist for internal automation and cannot hold a chat. */
const INTERNAL_MODELS = new Set(['codex-auto-review'])

/**
 * Advertised gateway models.
 * @param gateway - result of {@link resolveCodexGateway}.
 * @returns `{ id, name }` entries in catalogue order.
 */
export async function gatewayModels(gateway) {
  if (gateway === undefined) return []
  const response = await fetch(`${gateway.baseUrl.replace(/\/+$/, '')}/models?client_version=${CLIENT_VERSION}`, {
    headers: { authorization: `Bearer ${gateway.token}` },
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) return []
  const body = await response.json()
  const models = Array.isArray(body?.models) ? body.models : []
  return models.flatMap((model) => {
    const id = typeof model?.slug === 'string' ? model.slug : model?.id
    if (typeof id !== 'string' || id === '' || INTERNAL_MODELS.has(id)) return []
    const name = typeof model?.display_name === 'string' && model.display_name !== '' ? model.display_name : id
    return [{ id, name }]
  })
}

/**
 * Merge catalogues into one offerable list.
 * @param gateway - live gateway, or undefined when the route uses the account.
 * @param listed - models reported by the gateway or the app-server.
 * @param hidden - gateway-only ids to append when a gateway is active.
 * @returns deduplicated `{ id, name }` entries, hidden ids last.
 */
export function mergeCatalogue(gateway, listed, hidden = DEFAULT_HIDDEN_MODELS) {
  const seen = new Set()
  const merged = []
  for (const model of listed) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    merged.push(model)
  }
  if (gateway !== undefined) {
    for (const id of hidden) {
      if (seen.has(id)) continue
      seen.add(id)
      merged.push({ id, name: `${id} (gateway)` })
    }
  }
  return merged
}

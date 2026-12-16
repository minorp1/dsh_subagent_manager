/**
 * Per-Session mode records.
 *
 * The mode (`native`, `single`, `multi`) plus the chosen routes lives in a
 * plugin-owned storage domain, not in the Session log: it is host-side
 * companion state, it must survive a restart, and the model must never read
 * it. Every write waits for the backend to persist before it resolves.
 *
 * @module @local/dsh-subagent-manager/session-mode
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Domain name owned by this bundle. */
const DOMAIN = 'subagent_session_mode'

/**
 * Roots worth probing for the copies of bundled packages the running
 * installation uses. A linked bundle resolves from its workspace, so the bare
 * specifier normally fails and the installation copy is imported by absolute
 * URL instead.
 * @returns candidate directories, nearest first.
 */
export function installRoots() {
  const roots = []
  for (const arg of process.argv.slice(1, 6)) {
    if (typeof arg !== 'string' || !arg.startsWith('/')) continue
    let dir = /\.(?:mjs|cjs|js)$/.test(arg) ? dirname(arg) : arg
    for (let depth = 0; depth < 5; depth += 1) {
      roots.push(dir)
      const up = dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  return roots
}

/**
 * Resolve a package from the running installation.
 * @param specifier - bare package specifier.
 * @returns absolute file path, or undefined when absent.
 */
export function resolveFromInstall(specifier) {
  const local = createRequire(import.meta.url)
  try {
    return local.resolve(specifier)
  } catch {
    // Linked bundles resolve from their workspace; fall through to the install.
  }
  for (const root of installRoots()) {
    try {
      return createRequire(join(root, 'package.json')).resolve(specifier)
    } catch {
      // Try the next root.
    }
  }
  return undefined
}

/**
 * @param specifier - bare package specifier.
 * @returns the imported module.
 */
export function importFromInstall(specifier) {
  const resolved = resolveFromInstall(specifier)
  if (resolved === undefined) throw new Error(`cannot resolve ${specifier} from the running installation`)
  return import(pathToFileURL(resolved).href)
}

/**
 * Open the Session mode domain for this profile.
 * @param ctx - host context of this plugin.
 * @returns handle with synchronous reads and persistent writes.
 */
export async function openSessionModes(ctx) {
  const storageDomain = await importFromInstall('@deepseek-ai/dsh-storage-domain')
  const zod = await importFromInstall('zod')
  const z = zod.z ?? zod.default?.z ?? zod.default
  const spec = storageDomain.defineDomain({
    name: DOMAIN,
    version: 2,
    compatibleVersions: [1],
    tables: {
      sessions: storageDomain.domainTable(z.object({
        mode: z.enum(['native', 'single', 'multi']),
        routes: z.array(z.string()),
        model: z.string(),
        // Reasoning effort the single route runs with; empty = route default.
        reasoningEffort: z.string().optional(),
        // Snapshot taken before a single route took over, so native mode can
        // hand the Session back the model it had instead of the route.
        previousProvider: z.string().optional(),
        previousModel: z.string().optional(),
        previousReasoningEffort: z.string().optional(),
      })),
    },
  })
  // Cordis blocks service property access without an inject declaration;
  // ctx.get() is the explicit lookup this bundle can use from a plain plugin.
  const facility = ctx.get('storageDomain')
  if (facility === undefined) throw new Error('storageDomain service is not mounted in this profile')
  const domain = await facility.open(spec)
  const table = domain.table('sessions')
  return {
    /**
     * @param sessionId - Session whose mode is asked for.
     * @returns the stored record, or undefined when the Session kept the default.
     */
    get: sessionId => table.get(sessionId),
    /**
     * @param sessionId - Session being configured.
     * @param record - complete record to persist.
     */
    put: (sessionId, record) => table.put(sessionId, record),
    /** Release the domain handle. */
    close: () => domain.close(),
  }
}

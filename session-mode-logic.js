/**
 * Pure decision logic for `/agents`, split from `index.js` so it can be
 * tested without a host.
 *
 * Everything here is a function from (stored record, live selection, command
 * words, environment) to (what to persist, what to select, what to reply). No
 * ctx, no IO. `index.js` supplies the environment and performs the effects.
 *
 * @module @local/dsh-subagent-manager/session-mode-logic
 */

/**
 * Compare two model selections field by field, absent effort being its own value.
 * @param a - one selection, or undefined.
 * @param b - the other selection, or undefined.
 * @returns whether both name the same provider, model and effort.
 */
export function sameSelection(a, b) {
  return a?.provider === b?.provider
    && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort
}

/**
 * The selection a single-route record snapshotted before it took over.
 * @param current - stored record, or undefined.
 * @returns `{ provider, model, reasoningEffort? }`, or undefined when absent.
 */
export function storedSelectionOf(current) {
  if (current?.previousProvider === undefined) return undefined
  return {
    provider: current.previousProvider,
    model: current.previousModel ?? '',
    ...(current.previousReasoningEffort === undefined ? {} : { reasoningEffort: current.previousReasoningEffort }),
  }
}

/**
 * Decide whether the stored record still matches the live selection.
 *
 * `activeSingle`: the record says single and that route is still selected.
 * `requiresPrimary`: the record says multi but the model is missing or is
 * itself a route, so a primary has to be found before leaving multi.
 * @param current - stored record, or undefined.
 * @param actual - the Session's live model selection, or undefined.
 * @param routeNames - provider names that count as subagent routes.
 * @returns the two facts every caller of the mode logic needs.
 */
export function recordFacts(current, actual, routeNames) {
  const activeSingle = current?.mode === 'single' && actual !== undefined && current.routes[0] === actual.provider
  const requiresPrimary = current?.mode === 'multi'
    && (actual === undefined || routeNames.includes(actual.provider))
  return { activeSingle, requiresPrimary }
}

/**
 * Classify what the Session is effectively running.
 *
 * A record is only believed while the live selection still agrees with it:
 * `single` whose route is no longer selected, or `multi` whose model has
 * become a route, is a stale record and reads as `native` rather than as the
 * mode it claims.
 * @param current - stored record, or undefined.
 * @param actual - the Session's live model selection, or undefined.
 * @param routeNames - provider names that count as subagent routes.
 * @returns the user-facing `{ kind, route, model, effort, routes }`.
 */
export function modeStateOf(current, actual, routeNames) {
  const { activeSingle, requiresPrimary } = recordFacts(current, actual, routeNames)
  return activeSingle
    ? { kind: 'single', route: actual.provider, model: actual.model, effort: actual.reasoningEffort ?? '', routes: [] }
    : current?.mode === 'multi' && !requiresPrimary
      ? { kind: 'multi', route: '', model: '', effort: '', routes: current.routes }
      : { kind: 'native', route: '', model: '', effort: '', routes: [] }
}

/**
 * Decide what `/agents <words>` should do.
 *
 * Query words (`routes`, `singleRoutes`, `models`, `status`, empty) are
 * handled by the caller; this plans a mode *change*.
 * @param options - everything the decision needs.
 * @returns `{ ok: true, record, select?, text }` to apply, or `{ ok: false, text }`.
 */
export function planModeChange({ words, current, actual, routeNames, routable, delegates, defaultModel, modelOf }) {
  const stored = storedSelectionOf(current)
  const { activeSingle, requiresPrimary } = recordFacts(current, actual, routeNames)
  const mode = words[0]

  if (mode === 'single') {
    const route = words[1]
    if (!routeNames.includes(route) || !routable.has(route)) {
      return { ok: false, text: `No single route is available for "${route ?? ''}"` }
    }
    const model = words[2] ?? modelOf(route)
    const effort = words[3]
    // The restore point is Session-local on purpose: the shared default may
    // already be a route another Session's switch wrote, and restoring to it
    // would hand this Session to that agent on `/agents native`.
    const previous = activeSingle ? stored : actual
    if (model === '' || previous === undefined) return { ok: false, text: 'Choose a model for this session first' }
    const effortField = effort === undefined ? {} : { reasoningEffort: effort }
    return {
      ok: true,
      record: {
        mode: 'single', routes: [route], model, ...effortField,
        previousProvider: previous.provider,
        previousModel: previous.model,
        ...(previous.reasoningEffort === undefined ? {} : { previousReasoningEffort: previous.reasoningEffort }),
      },
      select: { provider: route, model, ...effortField },
      text: `mode=single:${route}:${model}${effort === undefined ? '' : `:${effort}`}`,
    }
  }

  if (mode !== 'native' && mode !== 'multi') {
    return { ok: false, text: `unknown mode "${mode}"; use native, single, or multi` }
  }
  const routes = mode === 'multi' ? [...new Set((words[1] ?? '').split(',').filter(Boolean))] : []
  if (mode === 'multi' && (routes.length === 0 || routes.some(route => !delegates.has(route)))) {
    return { ok: false, text: 'Choose installed delegation routes, such as multi codex,claude-code' }
  }

  // Leaving single replays its snapshot. Leaving multi (or a stale record)
  // has no snapshot, and the current model may be a route; then the primary
  // has to come from the shared default, which multi mode needs to
  // orchestrate with anyway.
  let restored = activeSingle ? stored : actual
  if (requiresPrimary && (restored === undefined || routeNames.includes(restored.provider))) {
    restored = defaultModel !== undefined && !routeNames.includes(defaultModel.provider) ? defaultModel : undefined
  }
  if (restored === undefined && (activeSingle || requiresPrimary || mode === 'multi')) {
    return {
      ok: false,
      text: activeSingle
        ? 'This single-route record has no restore point; pick a model in the session model selector first'
        : 'Choose a primary model in the session model selector first',
    }
  }
  return {
    ok: true,
    record: { mode, routes, model: '' },
    // `select: undefined` means "already there, only persist the record".
    select: sameSelection(restored, actual) ? undefined : restored,
    text: mode === 'multi' ? `mode=multi:${routes.join(',')}` : 'mode=native',
  }
}

/**
 * Format the reply for a bare `/agents` (no words).
 * @param status - result of {@link modeStateOf}.
 * @returns the `mode=…` text.
 */
export function formatMode(status) {
  if (status.kind === 'single') return `mode=single:${status.route}:${status.model}${status.effort === '' ? '' : `:${status.effort}`}`
  if (status.kind === 'multi') return `mode=multi:${status.routes.join(',')}`
  return 'mode=native'
}

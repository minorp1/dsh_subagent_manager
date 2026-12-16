/**
 * Reasoning-effort levels each single-route agent accepts.
 *
 * One table for all three readers: the route adapters advertise it on the LLM
 * seam (`reasoning.efforts`), the settings page offers it in the per-agent
 * card, and the tests assert the two never drift. Adding a route here is what
 * makes its effort selector appear; nothing else needs to change.
 *
 * @module @local/dsh-subagent-manager/efforts
 */

/** Effort ids per provider name, in the order the agent names them. */
export const EFFORTS = {
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
}

/**
 * Efforts a route advertises, in the LLM seam's `{ id, name }` shape.
 * @param provider - route name.
 * @returns the catalogue for `resolveModel`; empty for an unknown route, which
 *   the LLM seam reads as "no reasoning control" rather than a broken model.
 */
export const effortsOf = provider => (EFFORTS[provider] ?? []).map(id => ({ id, name: id }))

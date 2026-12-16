/**
 * Unit tests for the `/agents` decision logic in `session-mode-logic.js`.
 *
 * Every case is a pure function call; the host is faked as plain values.
 *
 * @module @local/dsh-subagent-manager/test/session-mode-logic
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatMode, modeStateOf, planModeChange, recordFacts, sameSelection, storedSelectionOf } from '../session-mode-logic.js'

/** Route names the environment knows. */
const ROUTES = ['codex', 'claude-code']
/** A primary (non-route) selection. */
const PRIMARY = { provider: 'deepseek', model: 'deepseek-v4' }
/** A single-route selection. */
const CODEX = { provider: 'codex', model: 'gpt-6-astra' }
/** Delegation routes installed for multi mode. */
const DELEGATES = new Set(['codex', 'claude-code'])

/** A stored single record that snapshotted PRIMARY before taking over. */
const SINGLE_RECORD = {
  mode: 'single', routes: ['codex'], model: 'gpt-6-astra',
  previousProvider: 'deepseek', previousModel: 'deepseek-v4', previousReasoningEffort: 'high',
}

/**
 * Build the environment every plan call needs.
 * @param overrides - fields to replace.
 * @returns the options object for planModeChange.
 */
const env = (overrides = {}) => ({
  words: [],
  current: undefined,
  actual: PRIMARY,
  routeNames: ROUTES,
  routable: new Set(ROUTES),
  delegates: DELEGATES,
  defaultModel: PRIMARY,
  modelOf: () => 'gpt-6-astra',
  ...overrides,
})

test('sameSelection: effort is part of identity', () => {
  assert.equal(sameSelection(CODEX, CODEX), true)
  assert.equal(sameSelection(CODEX, { ...CODEX, reasoningEffort: 'high' }), false)
  assert.equal(sameSelection(undefined, undefined), true)
  assert.equal(sameSelection(CODEX, undefined), false)
})

test('storedSelectionOf: reads the snapshot, effort optional', () => {
  assert.deepEqual(storedSelectionOf(SINGLE_RECORD), { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.deepEqual(storedSelectionOf({ mode: 'single', routes: ['codex'], model: 'm', previousProvider: 'p', previousModel: 'm' }),
    { provider: 'p', model: 'm' })
  assert.equal(storedSelectionOf({ mode: 'single', routes: ['codex'], model: 'm' }), undefined, 'v1 record without a snapshot')
  assert.equal(storedSelectionOf(undefined), undefined)
})

test('recordFacts / modeStateOf: a record is believed only while the selection agrees', () => {
  // single record, route still selected -> single
  assert.deepEqual(recordFacts(SINGLE_RECORD, CODEX, ROUTES), { activeSingle: true, requiresPrimary: false })
  assert.equal(modeStateOf(SINGLE_RECORD, CODEX, ROUTES).kind, 'single')
  // single record, user switched back by hand -> stale, reads native
  assert.equal(modeStateOf(SINGLE_RECORD, PRIMARY, ROUTES).kind, 'native')
  // multi record with a primary -> multi
  const MULTI = { mode: 'multi', routes: ['codex'], model: '' }
  assert.deepEqual(recordFacts(MULTI, PRIMARY, ROUTES), { activeSingle: false, requiresPrimary: false })
  assert.equal(modeStateOf(MULTI, PRIMARY, ROUTES).kind, 'multi')
  // multi record but the model is a route -> stale, needs a primary
  assert.deepEqual(recordFacts(MULTI, CODEX, ROUTES), { activeSingle: false, requiresPrimary: true })
  assert.equal(modeStateOf(MULTI, CODEX, ROUTES).kind, 'native')
  // multi record with no selection at all -> needs a primary
  assert.equal(recordFacts(MULTI, undefined, ROUTES).requiresPrimary, true)
})

test('plan single: snapshot the Session selection, not the shared default', () => {
  // The shared default says codex (polluted by another Session); the Session
  // itself is on the primary. The restore point must be the Session's.
  const plan = planModeChange(env({ words: ['single', 'codex'], defaultModel: CODEX }))
  assert.equal(plan.ok, true)
  assert.equal(plan.record.previousProvider, 'deepseek')
  assert.equal(plan.select.provider, 'codex')
  assert.equal(plan.text, 'mode=single:codex:gpt-6-astra')
})

test('plan single: single A -> single B keeps the original restore point', () => {
  const plan = planModeChange(env({ words: ['single', 'claude-code', 'opus'], current: SINGLE_RECORD, actual: CODEX }))
  assert.equal(plan.ok, true)
  assert.equal(plan.record.previousProvider, 'deepseek', 'must not become codex')
  assert.equal(plan.record.routes[0], 'claude-code')
})

test('plan single: effort rides along when given, omitted when not', () => {
  const withEffort = planModeChange(env({ words: ['single', 'codex', 'gpt-6-astra', 'high'] }))
  assert.equal(withEffort.record.reasoningEffort, 'high')
  assert.equal(withEffort.select.reasoningEffort, 'high')
  assert.equal(withEffort.text, 'mode=single:codex:gpt-6-astra:high')
  const without = planModeChange(env({ words: ['single', 'codex'] }))
  assert.equal('reasoningEffort' in without.record, false)
})

test('plan single: unknown or unroutable route is refused', () => {
  assert.equal(planModeChange(env({ words: ['single', 'nope'] })).ok, false)
  assert.equal(planModeChange(env({ words: ['single', 'codex'], routable: new Set() })).ok, false)
})

test('plan single: no Session selection and no snapshot is refused', () => {
  const plan = planModeChange(env({ words: ['single', 'codex'], actual: undefined }))
  assert.equal(plan.ok, false)
  assert.match(plan.text, /Choose a model/)
})

test('plan native from single: replays the snapshot and re-selects it', () => {
  const plan = planModeChange(env({ words: ['native'], current: SINGLE_RECORD, actual: CODEX }))
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.select, { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.deepEqual(plan.record, { mode: 'native', routes: [], model: '' })
  assert.equal(plan.text, 'mode=native')
})

test('plan native from single without a snapshot: refused with the specific message', () => {
  const v1 = { mode: 'single', routes: ['codex'], model: 'gpt-6-astra' }
  const plan = planModeChange(env({ words: ['native'], current: v1, actual: CODEX }))
  assert.equal(plan.ok, false)
  assert.match(plan.text, /no restore point/)
})

test('plan native from multi on a primary: no re-select, only the record changes', () => {
  const MULTI = { mode: 'multi', routes: ['codex'], model: '' }
  const plan = planModeChange(env({ words: ['native'], current: MULTI, actual: PRIMARY }))
  assert.equal(plan.ok, true)
  assert.equal(plan.select, undefined, 'already on the primary')
  assert.deepEqual(plan.record, { mode: 'native', routes: [], model: '' })
})

test('plan native from multi whose model is a route: primary comes from the shared default', () => {
  const MULTI = { mode: 'multi', routes: ['codex'], model: '' }
  const plan = planModeChange(env({ words: ['native'], current: MULTI, actual: CODEX, defaultModel: PRIMARY }))
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.select, PRIMARY)
  // and refused when the shared default is itself a route
  const stuck = planModeChange(env({ words: ['native'], current: MULTI, actual: CODEX, defaultModel: CODEX }))
  assert.equal(stuck.ok, false)
  assert.match(stuck.text, /primary model/)
})

test('plan multi: validates routes against installed delegates and dedupes', () => {
  const ok = planModeChange(env({ words: ['multi', 'codex,claude-code,codex'] }))
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.record, { mode: 'multi', routes: ['codex', 'claude-code'], model: '' })
  assert.equal(ok.select, undefined)
  assert.equal(ok.text, 'mode=multi:codex,claude-code')
  assert.equal(planModeChange(env({ words: ['multi', ''] })).ok, false)
  assert.equal(planModeChange(env({ words: ['multi', 'codex,smartwork'] })).ok, false)
})

test('plan multi from single: restores the snapshot first', () => {
  const plan = planModeChange(env({ words: ['multi', 'codex'], current: SINGLE_RECORD, actual: CODEX }))
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.select, { provider: 'deepseek', model: 'deepseek-v4', reasoningEffort: 'high' })
  assert.equal(plan.record.mode, 'multi')
})

test('plan: unknown mode is refused', () => {
  const plan = planModeChange(env({ words: ['team'] }))
  assert.equal(plan.ok, false)
  assert.match(plan.text, /unknown mode "team"/)
})

test('formatMode: single carries route, model and effort', () => {
  assert.equal(formatMode(modeStateOf(SINGLE_RECORD, CODEX, ROUTES)), 'mode=single:codex:gpt-6-astra')
  const withEffort = modeStateOf(SINGLE_RECORD, { ...CODEX, reasoningEffort: 'high' }, ROUTES)
  assert.equal(formatMode(withEffort), 'mode=single:codex:gpt-6-astra:high')
  assert.equal(formatMode({ kind: 'multi', routes: ['codex'] }), 'mode=multi:codex')
  assert.equal(formatMode({ kind: 'native' }), 'mode=native')
})

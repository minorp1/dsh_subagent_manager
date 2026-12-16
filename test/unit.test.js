/**
 * Unit tests for the pure parts of this bundle: the transcript tracker, the
 * Codex gateway helpers, and the effort catalogue the settings page promises.
 *
 * Run with `node --test test/`.
 *
 * @module @local/dsh-subagent-manager/test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTranscriptTracker, renderTurns } from '../render.js'
import { gatewaySpawn, mergeCatalogue, DEFAULT_HIDDEN_MODELS } from '../codex-gateway.js'

test('tracker.delta: a warm thread receives only the unread tail', () => {
  const tracker = createTranscriptTracker()
  const first = ['用户：one']
  const later = ['用户：one', '助手：reply', '用户：two']
  assert.equal(tracker.delta('s', later), undefined, 'nothing is committed yet, so nothing can be reused')
  tracker.commit('s', first)
  assert.equal(tracker.delta('s', later), '助手：reply\n\n用户：two')
})

test('tracker.delta: an edited or forked transcript is re-seeded, never half-read', () => {
  const tracker = createTranscriptTracker()
  tracker.commit('s', ['用户：one', '助手：reply'])
  assert.equal(tracker.delta('s', ['用户：ONE', '助手：reply', '用户：two']), undefined)
  assert.equal(tracker.delta('s', ['用户：one']), undefined, 'a shorter transcript means a branch')
})

test('tracker: fingerprints are per Session and forget() drops one key only', () => {
  const tracker = createTranscriptTracker()
  tracker.commit('a', ['用户：x'])
  tracker.commit('b', ['用户：y'])
  tracker.forget('a')
  assert.equal(tracker.delta('a', ['用户：x', '用户：z']), undefined)
  assert.equal(tracker.delta('b', ['用户：y', '用户：z']), '用户：z')
})

test('tracker: distinct turns that share length and a cheap-hash-like prefix stay distinct', () => {
  // The old 31-roll hash could be steered into collisions with same-length
  // inputs; sha-256 cannot in practice. Guard the property, not the hash.
  const tracker = createTranscriptTracker()
  const turnA = `用户：${'a'.repeat(64)}`
  const turnB = `用户：${'a'.repeat(63)}b`
  assert.notEqual(turnA, turnB)
  tracker.commit('s', [turnA])
  assert.equal(tracker.delta('s', [turnB, '用户：next']), undefined, 'a different turn must not pass as the committed one')
})

test('renderTurns: skips system and empty turns, labels the rest', () => {
  const turns = renderTurns([
    { role: 'system', content: [{ type: 'text', text: 'tools…' }] },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'tool-call', name: 'bash' }] },
    { role: 'user', content: [] },
  ])
  assert.deepEqual(turns, ['用户：hi', '助手：[调用工具 bash]'])
})

test('mergeCatalogue: dedupes in order and appends hidden ids only under a gateway', () => {
  const listed = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'a', name: 'A again' }]
  assert.deepEqual(mergeCatalogue(undefined, listed), [
    { id: 'a', name: 'A' }, { id: 'b', name: 'B' },
  ])
  const withGateway = mergeCatalogue({ baseUrl: 'http://x' }, listed)
  assert.equal(withGateway.length, 2 + DEFAULT_HIDDEN_MODELS.length)
  assert.ok(withGateway.slice(2).every(model => model.name.endsWith('(gateway)')))
})

test('mergeCatalogue: a hidden id the gateway already advertises is not doubled', () => {
  const hidden = DEFAULT_HIDDEN_MODELS[0]
  const merged = mergeCatalogue({ baseUrl: 'http://x' }, [{ id: hidden, name: hidden }], DEFAULT_HIDDEN_MODELS)
  assert.equal(merged.filter(model => model.id === hidden).length, 1)
})

test('gatewaySpawn: the base URL is escaped as a TOML basic string', () => {
  const hostile = 'http://host/" , name = "pwn'
  const { args, env } = gatewaySpawn({ baseUrl: hostile, token: 't' })
  const providerArg = args.find(arg => arg.startsWith('model_providers.gateway = '))
  assert.ok(providerArg.includes('base_url = "http://host/\\" , name = \\"pwn"'), providerArg)
  assert.equal(env.OPENAI_API_KEY, 't')
  assert.equal(gatewaySpawn(undefined).args.length, 0)
})

test('settings page effort list matches the effort catalogue each route advertises', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const efforts = (label) => {
    const block = client.slice(client.indexOf(`const ROUTE_EFFORTS = {`))
    const line = block.slice(0, block.indexOf('}')).split('\n').find(l => l.includes(label))
    return [...line.matchAll(/'([a-z]+)'/g)].map(m => m[1])
  }
  const routes = readFileSync(new URL('../routes.js', import.meta.url), 'utf8')
  const codexAdvertised = [...routes.match(/efforts: \[([^\]]+)\]/)[1].matchAll(/'([a-z]+)'/g)].map(m => m[1])
  assert.deepEqual(efforts('codex:'), codexAdvertised, 'client ROUTE_EFFORTS.codex must equal routes.js reasoning.efforts')
  const claude = readFileSync(new URL('../claude-route.js', import.meta.url), 'utf8')
  const claudeAdvertised = [...claude.match(/efforts: \[([^\]]+)\]/)[1].matchAll(/'([a-z]+)'/g)].map(m => m[1])
  assert.deepEqual(efforts("'claude-code':"), claudeAdvertised, 'client ROUTE_EFFORTS.claude-code must equal claude-route.js reasoning.efforts')
})

/**
 * One Codex app-server turn over stdio.
 *
 * Spawns the CLI the installed Codex provider already ships, performs the
 * initialize/initialized handshake, starts an ephemeral thread in the calling
 * Session's working directory, submits one text task, and streams the
 * assistant text back as it is produced.
 *
 * @module @local/dsh-subagent-manager/codex-route
 */

import { spawn } from 'node:child_process'

/** Upper bound for one turn. */
const TURN_TIMEOUT_MS = 30 * 60 * 1000

/** Handshake and thread setup budget. */
const SETUP_TIMEOUT_MS = 60 * 1000

/** Permission fields sent on `thread/start`, mirroring the Codex provider. */
const APPROVAL_MODES = {
  never: { approvalPolicy: 'never' },
  'approve-for-me': { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' },
  'dangerously-bypass': { approvalPolicy: 'never', sandbox: 'danger-full-access' },
}

/**
 * Answer an app-server request the way an unattended route must.
 * @param method - request method.
 * @param params - request parameters.
 * @returns the response body.
 */
function unattendedResponse(method, params) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: 'decline' }
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' }
    case 'item/tool/requestUserInput':
      return { answers: {} }
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null }
    default:
      // Unknown server requests must not hang the turn; the caller fails loud.
      throw new Error(`unsupported app-server request ${String(method)} ${JSON.stringify(params).slice(0, 120)}`)
  }
}

/**
 * Stream one Codex turn.
 * @param options - entry path, working directory, model, approval mode, prompt, and abort signal.
 * @returns assistant text events in order.
 */
export async function* codexTurn(options) {
  const { entry, cwd, model, approvalMode, prompt, signal } = options
  const child = spawn(process.execPath, [entry, 'app-server', '--stdio'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const queue = []
  let wake
  let closed = false
  let failure

  /** @param value - event to deliver. */
  const push = (value) => {
    if (closed) return
    queue.push(value)
    if (wake !== undefined) {
      const resume = wake
      wake = undefined
      resume()
    }
  }
  /** @param error - terminal failure. */
  const fail = (error) => {
    if (failure === undefined) failure = error
    push({ type: 'end' })
  }
  const finish = () => { push({ type: 'end' }) }

  const pending = new Map()
  let buffer = ''
  let threadId
  let sawDelta = false
  let finalText = ''

  /** @param message - JSON-RPC frame. */
  const send = (message) => {
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      fail(new Error('codex app-server stdin closed'))
    }
  }
  /**
   * @param id - request id.
   * @param method - request method.
   * @param params - request parameters.
   * @param budget - timeout in milliseconds.
   * @returns the response frame.
   */
  const request = (id, method, params, budget) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`codex ${method} timed out`))
    }, budget)
    pending.set(id, (frame) => {
      clearTimeout(timer)
      pending.delete(id)
      if (frame.error !== undefined) reject(new Error(`codex ${method} failed: ${JSON.stringify(frame.error).slice(0, 300)}`))
      else resolve(frame.result)
    })
    send({ jsonrpc: '2.0', id, method, params })
  })

  const timeout = setTimeout(() => { fail(new Error('codex turn timed out')) }, TURN_TIMEOUT_MS)
  const abort = () => { fail(new Error('codex turn aborted')) }
  signal?.addEventListener('abort', abort, { once: true })

  child.on('error', error => { fail(error) })
  child.on('exit', () => { finish() })
  child.stdin.on('error', () => { fail(new Error('codex app-server stdin closed')) })
  child.stderr.on('data', () => { /* the adapter reports nothing from stderr */ })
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
      if (message.id !== undefined && message.method === undefined) {
        pending.get(message.id)?.(message)
        continue
      }
      if (message.id !== undefined && message.method !== undefined) {
        try {
          send({ jsonrpc: '2.0', id: message.id, result: unattendedResponse(message.method, message.params) })
        } catch (error) {
          fail(error)
        }
        continue
      }
      const params = message.params ?? {}
      if (message.method === 'item/agentMessage/delta') {
        if (threadId !== undefined && params.threadId !== threadId) continue
        if (typeof params.delta !== 'string' || params.delta === '') continue
        sawDelta = true
        finalText += params.delta
        push({ type: 'text', text: params.delta })
        continue
      }
      if (message.method === 'item/completed') {
        const item = params.item
        if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text !== '') finalText = item.text
        continue
      }
      if (message.method === 'turn/completed') {
        finish()
      }
    }
  })

  try {
    await request(1, 'initialize', {
      clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.0.1' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    }, SETUP_TIMEOUT_MS)
    send({ jsonrpc: '2.0', method: 'initialized' })
    const thread = await request(2, 'thread/start', {
      cwd,
      ephemeral: true,
      ...(model === '' ? {} : { model }),
      ...(APPROVAL_MODES[approvalMode] ?? APPROVAL_MODES.never),
    }, SETUP_TIMEOUT_MS)
    threadId = thread?.thread?.id
    if (typeof threadId !== 'string' || threadId === '') throw new Error('codex thread/start returned no thread id')
    await request(3, 'turn/start', {
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    }, SETUP_TIMEOUT_MS)

    while (true) {
      if (queue.length === 0) {
        await new Promise((resolve) => { wake = resolve })
        continue
      }
      const event = queue.shift()
      if (event.type === 'end') break
      yield event
    }
    if (failure !== undefined) throw failure
    if (!sawDelta && finalText !== '') yield { type: 'text', text: finalText }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', abort)
    closed = true
    child.removeAllListeners()
    child.stdin.destroy()
    child.kill()
  }
}

/** Cached catalogue answer and the moment it was fetched. */
const catalogue = { at: 0, models: [] }

/**
 * Models the signed-in Codex account may use, for the model selector.
 * @param entry - absolute CLI entry path.
 * @returns `{ id, name }` entries in catalogue order.
 */
export async function codexModels(entry) {
  if (Date.now() - catalogue.at < 600_000) return catalogue.models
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
  return models
}

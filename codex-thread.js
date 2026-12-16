/**
 * A resident Codex app-server thread per Session.
 *
 * One process and one app-server thread stay warm for as long as a Session
 * keeps talking to this route, so a follow-up turn submits only the new user
 * message instead of the whole transcript. That is what keeps the token bill
 * close to the harness route: the agent already holds the earlier turns, and
 * the provider prefix cache sees an unchanged history.
 *
 * A thread is dropped and rebuilt with a full prompt when the Session switches
 * model, working directory, approval mode, or after it stays idle, because a
 * rebuilt thread must be re-seeded from the transcript.
 *
 * @module @local/dsh-subagent-manager/codex-thread
 */

import { appendFileSync } from 'node:fs'
import { spawn } from 'node:child_process'

/** Upper bound for one turn. */
const TURN_TIMEOUT_MS = 30 * 60 * 1000

/** Handshake and thread setup budget. */
const SETUP_TIMEOUT_MS = 60 * 1000

/** A warm thread is dropped after this long without a turn. */
const DEFAULT_IDLE_MS = 20 * 60 * 1000

/** Grace period between SIGTERM and SIGKILL when a thread is stopped. */
const KILL_GRACE_MS = 5000

/** Bytes of stderr kept to explain a failed start. */
const STDERR_TAIL_BYTES = 2048

/** Usage notifications are coalesced into one log line per this many ms. */
const USAGE_FLUSH_MS = 2000

/** Pending usage slice per thread, flushed on a timer or at turn end. */
const usageLines = new Map()
let usageTimer

/**
 * Write one usage line to the measurement log, off the notification path.
 * @param line - the formatted slice.
 */
function logUsage(line) {
  try {
    appendFileSync('/tmp/codex-usage.log', line)
  } catch {
    // Measurement is best effort.
  }
}

/**
 * Queue a usage line; many notifications within one turn coalesce into one write.
 * @param key - Session identity, for the log label.
 * @param line - the formatted slice.
 */
function queueUsage(key, line) {
  usageLines.set(key, line)
  usageTimer ??= setTimeout(() => {
    usageTimer = undefined
    for (const pending of usageLines.values()) logUsage(pending)
    usageLines.clear()
  }, USAGE_FLUSH_MS)
  usageTimer.unref?.()
}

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
      throw new Error(`unsupported app-server request ${String(method)} ${JSON.stringify(params).slice(0, 120)}`)
  }
}

/** One live app-server process and its single thread. */
class CodexThread {
  /**
   * @param options - CLI entry, working directory, model, and approval mode.
   */
  constructor(options) {
    this.key = options.key ?? ''
    this.entry = options.entry
    this.spawnPlan = options.spawn ?? { args: [], env: {} }
    this.cwd = options.cwd
    this.model = options.model
    this.approvalMode = options.approvalMode
    this.child = undefined
    this.threadId = undefined
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.turn = undefined
    this.dead = false
    this.idleTimer = undefined
    this.ready = false
    this.lastUsage = undefined
    this.stderr = ''
  }

  /** @returns true when this thread can answer another turn as-is. */
  get alive() {
    return !this.dead && this.threadId !== undefined && this.ready
  }

  /**
   * @param options - cwd, model, and approval mode of the incoming turn.
   * @returns true when the live thread still matches that shape.
   */
  matches(options) {
    return this.alive
      && this.cwd === options.cwd
      && this.model === options.model
      && this.approvalMode === options.approvalMode
  }

  /**
   * Spawn the process and perform the handshake.
   * @param fullPrompt - transcript that seeds the new thread.
   * @param signal - abort signal for the first turn.
   * @returns the first turn's event stream.
   */
  async * start(fullPrompt, signal, effort) {
    signal?.throwIfAborted()
    const plan = this.spawnPlan
    // `-c` overrides are global arguments, so they precede the subcommand.
    const child = spawn(process.execPath, [this.entry, ...plan.args, 'app-server', '--stdio'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...plan.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.on('error', (error) => { this.stop(error) })
    child.on('exit', () => { this.stop() })
    child.stdin.on('error', () => { this.stop() })
    // stderr is drained so the pipe never blocks, and its tail travels with
    // a failed handshake because that is the only place Codex says why.
    child.stderr.on('data', (chunk) => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES) })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { this.consume(chunk) })

    const turn = this.beginTurn(signal)
    try {
      await this.request('initialize', {
        clientInfo: { name: 'deepseek-harness', title: 'DeepSeek Harness', version: '0.0.1' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      }, SETUP_TIMEOUT_MS)
      this.write({ jsonrpc: '2.0', method: 'initialized' })
      const thread = await this.request('thread/start', {
        cwd: this.cwd,
        ephemeral: true,
        ...(this.model === '' ? {} : { model: this.model }),
        ...(APPROVAL_MODES[this.approvalMode] ?? APPROVAL_MODES.never),
      }, SETUP_TIMEOUT_MS)
      const id = thread?.thread?.id
      if (typeof id !== 'string' || id === '') throw new Error('codex thread/start returned no thread id')
      this.threadId = id
      this.ready = true
      yield* this.submit(turn, fullPrompt, effort)
    } catch (error) {
      if (this.stderr !== '') {
        // `failure` can be any thrown value; only enrich a real Error.
        if (error instanceof Error) error.message += `\nstderr: ${this.stderr.trim()}`
      }
      this.stop(error)
      this.turn = undefined
      throw error
    } finally {
      this.endTurn(turn)
    }
  }

  /**
   * Submit one more user message on the warm thread.
   * @param prompt - only the new message text.
   * @param signal - abort signal for this turn.
   * @returns this turn's event stream.
   */
  async * next(prompt, signal, effort) {
    signal?.throwIfAborted()
    const turn = this.beginTurn(signal)
    try {
      yield* this.submit(turn, prompt, effort)
    } catch (error) {
      // A failed turn can leave the thread mid-flight; rebuild it next time.
      this.stop(error)
      this.turn = undefined
      throw error
    } finally {
      this.endTurn(turn)
    }
  }

  /**
   * @param turn - the running turn record.
   * @param prompt - text submitted as the user message.
   * @returns the turn's events.
   */
  async * submit(turn, prompt, effort) {
    turn.notifications = []
    const started = await this.request('turn/start', {
      threadId: this.threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
      ...(effort === undefined ? {} : { effort }),
    }, SETUP_TIMEOUT_MS)
    if (typeof started?.turn?.id !== 'string' || started.turn.id === '') {
      throw new Error('codex turn/start returned no turn id')
    }
    turn.id = started.turn.id
    const buffered = turn.notifications
    turn.notifications = undefined
    for (const message of buffered) this.dispatch(message)
    while (true) {
      const event = await turn.take()
      if (event.type === 'end') break
      yield event
    }
    if (turn.failure !== undefined) throw turn.failure
    if (!turn.sawDelta && turn.finalText !== '') yield { type: 'text', text: turn.finalText }
  }

  /**
   * @param signal - abort signal of the turn.
   * @returns a fresh turn record that receives this thread's events.
   */
  beginTurn(signal) {
    if (this.turn !== undefined) throw new Error('codex thread already has an active turn')
    const turn = {
      signal,
      id: undefined,
      notifications: undefined,
      queue: [],
      wake: undefined,
      sawDelta: false,
      finalText: '',
      failure: undefined,
      closed: false,
      timer: undefined,
      abort: undefined,
      take: () => new Promise((resolve) => {
        if (turn.queue.length > 0) resolve(turn.queue.shift())
        else turn.wake = resolve
      }),
      push: (event) => {
        if (turn.closed) return
        turn.queue.push(event)
        if (turn.wake !== undefined) {
          const resume = turn.wake
          turn.wake = undefined
          resume(turn.queue.shift())
        }
      },
      fail: (error) => {
        if (turn.failure === undefined) turn.failure = error
        turn.push({ type: 'end' })
      },
    }
    turn.timer = setTimeout(() => { this.stop(new Error('codex turn timed out')) }, TURN_TIMEOUT_MS)
    turn.abort = () => { this.stop(new Error('codex turn aborted')) }
    signal?.addEventListener('abort', turn.abort, { once: true })
    this.turn = turn
    return turn
  }

  /**
   * @param turn - turn that just finished or failed.
   */
  endTurn(turn) {
    if (turn === undefined) return
    clearTimeout(turn.timer)
    turn.signal?.removeEventListener('abort', turn.abort)
    turn.closed = true
    if (this.turn === turn) this.turn = undefined
  }

  /**
   * @param message - JSON-RPC frame to write.
   */
  write(message) {
    try {
      this.child?.stdin.write(`${JSON.stringify(message)}\n`)
    } catch {
      this.stop(new Error('codex app-server stdin closed'))
    }
  }

  /**
   * @param method - request method.
   * @param params - request parameters.
   * @param budget - timeout in milliseconds.
   * @returns the response result.
   */
  request(method, params, budget) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      if (this.dead) {
        reject(new Error('codex app-server is not running'))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`codex ${method} timed out`))
      }, budget)
      this.pending.set(id, (frame) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (frame.error !== undefined) reject(new Error(`codex ${method} failed: ${JSON.stringify(frame.error).slice(0, 300)}`))
        else resolve(frame.result)
      })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /**
   * @param chunk - stdout text, possibly several frames.
   */
  consume(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      this.dispatch(message)
    }
  }

  /**
   * @param message - one decoded JSON-RPC frame.
   */
  dispatch(message) {
    if (message.id !== undefined && message.method === undefined) {
      this.pending.get(message.id)?.(message)
      return
    }
    if (message.id !== undefined && message.method !== undefined) {
      try {
        this.write({ jsonrpc: '2.0', id: message.id, result: unattendedResponse(message.method, message.params) })
      } catch (error) {
        this.turn?.fail(error)
        this.stop(error)
      }
      return
    }
    const turn = this.turn
    const params = message.params ?? {}
    if (turn === undefined || this.threadId === undefined || params.threadId !== this.threadId) return
    if (turn.id === undefined) {
      turn.notifications?.push(message)
      return
    }
    const turnId = message.method === 'turn/completed' ? params.turn?.id : params.turnId
    if (turnId !== turn.id) return
    if (message.method === 'item/agentMessage/delta') {
      if (typeof params.delta !== 'string' || params.delta === '') return
      turn.sawDelta = true
      turn.finalText += params.delta
      turn.push({ type: 'text', text: params.delta })
      return
    }
    if (message.method === 'item/completed') {
      const item = params.item
      if (item?.type === 'agentMessage' && typeof item.text === 'string' && item.text !== '') turn.finalText = item.text
      return
    }
    if (message.method === 'thread/tokenUsage/updated') {
      const total = params.tokenUsage?.total
      if (total !== undefined) {
        // Codex reports cumulative thread usage; log the turn's own slice so the
        // cache ratio describes this turn rather than the whole thread.
        const before = this.lastUsage ?? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
        const input = total.inputTokens - before.inputTokens
        const cached = total.cachedInputTokens - before.cachedInputTokens
        const output = total.outputTokens - before.outputTokens
        this.lastUsage = total
        const ratio = input <= 0 ? 0 : Math.round((cached / input) * 100)
        queueUsage(this.key,
          `${new Date().toISOString()} session=${this.key.slice(0, 8)} input=${input} cached=${cached} (${ratio}%) output=${output}\n`)
      }
      return
    }
    if (message.method === 'turn/completed') {
      if (params.turn.status === 'completed') turn.push({ type: 'end' })
      else turn.fail(new Error(params.turn.error?.message ?? `codex turn ${params.turn.status}`))
    }
  }

  /**
   * @param error - why the thread stopped, when it is a failure.
   */
  stop(error) {
    if (this.dead) return
    this.dead = true
    this.ready = false
    clearTimeout(this.idleTimer)
    for (const [, settle] of this.pending) settle({ error: { message: 'codex app-server stopped' } })
    this.pending.clear()
    this.turn?.fail(error ?? new Error('codex app-server stopped'))
    const child = this.child
    if (child !== undefined) {
      child.removeAllListeners()
      child.stdin.destroy()
      child.kill()
      // A hung app-server may ignore SIGTERM; make sure it cannot outlive us.
      if (child.exitCode === null) {
        const force = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* already gone */ } }, KILL_GRACE_MS)
        force.unref?.()
        child.once('exit', () => { clearTimeout(force) })
      }
    }
  }
}

/**
 * Registry of warm threads, one per Session.
 * @param options - CLI entry and the approval mode to use for new threads.
 * @returns the pool handle.
 */
export function createCodexPool(options) {
  const { entry, approvalMode: readApprovalMode, idleMs = DEFAULT_IDLE_MS, spawn: spawnPlan } = options
  const threads = new Map()

  /**
   * @param key - Session identity.
   * @param shape - cwd, model, and approval mode the turn needs.
   * @returns true when a warm thread already matches.
   */
  const warm = (key, shape) => {
    const thread = threads.get(key)
    if (thread === undefined) return false
    if (thread.matches(shape)) return true
    thread.stop()
    threads.delete(key)
    return false
  }

  /**
   * Drop the thread for one Session.
   * @param key - Session identity.
   */
  const drop = (key) => {
    const thread = threads.get(key)
    if (thread === undefined) return
    thread.stop()
    threads.delete(key)
  }

  return {
    warm,
    drop,
    /**
     * Stream one turn, warm or cold.
     * @param request - Session key, thread shape, prompt, and abort signal.
     * @returns assistant text events.
     */
    async * turn(request) {
      const { key, cwd, model, prompt, signal, effort } = request
      const approvalMode = request.approvalMode ?? readApprovalMode()
      const shape = { cwd, model, approvalMode }
      const existing = warm(key, shape) ? threads.get(key) : undefined
      if (existing !== undefined) {
        clearTimeout(existing.idleTimer)
        try {
          yield* existing.next(prompt, signal, effort)
          existing.idleTimer = setTimeout(() => { drop(key) }, idleMs)
          existing.idleTimer.unref?.()
          return
        } catch (error) {
          drop(key)
          throw error
        }
      }
      const plan = spawnPlan?.() ?? { args: [], env: {} }
      const thread = new CodexThread({ key, entry: request.entry ?? entry, cwd, model, approvalMode, spawn: plan })
      threads.set(key, thread)
      try {
        yield* thread.start(prompt, signal, effort)
        thread.idleTimer = setTimeout(() => { drop(key) }, idleMs)
        thread.idleTimer.unref?.()
      } catch (error) {
        drop(key)
        throw error
      }
    },
    /** Stop every warm thread. */
    dispose() {
      for (const thread of threads.values()) thread.stop()
      threads.clear()
      if (usageTimer !== undefined) {
        clearTimeout(usageTimer)
        usageTimer = undefined
        for (const pending of usageLines.values()) logUsage(pending)
        usageLines.clear()
      }
    },
  }
}

// geogebra-dsh · per-session command broker
//
// Ported from tiwe0/GeoChat plugins/deepseek-harness/src/native-broker.ts
// (Apache-2.0, © 2026 tiwe0) — see NOTICE.md. One lease per (session, stream):
// commands queue per session, execute strictly serially, and every interrupt
// path fails closed — an interrupted dispatched call is reported as "state
// unknown" instead of silently retried.

import { randomUUID } from 'node:crypto'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_QUEUE = 16
const DEFAULT_MAX_REQUEST_BYTES = 1024 * 1024
const DEFAULT_MAX_RESULT_BYTES = 16 * 1024 * 1024
const UNKNOWN_STATE_MESSAGE =
  'GeoGebra 画板操作在派发后被打断，结果状态未知。请先检查画板，不要自动重试写操作。'

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`)
  return value
}

function jsonSize(value, label) {
  let json
  try {
    json = JSON.stringify(value)
  } catch {
    throw new Error(`GeoGebra native canvas ${label} is not JSON serializable.`)
  }
  if (json === undefined) throw new Error(`GeoGebra native canvas ${label} is not JSON serializable.`)
  return { size: Buffer.byteLength(json), json }
}

function cloneArgs(args, maxBytes) {
  const encoded = jsonSize(args, 'request')
  if (encoded.size > maxBytes) throw new Error(`GeoGebra native canvas request exceeds ${maxBytes} bytes.`)
  const clone = JSON.parse(encoded.json)
  if (!clone || typeof clone !== 'object' || Array.isArray(clone)) {
    throw new Error('GeoGebra native canvas request must be an object.')
  }
  return clone
}

function safeClientError(value) {
  const normalized = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, 1_000)
  return normalized || 'The native canvas rejected the operation.'
}

function validateSessionId(sessionId) {
  if (!sessionId || sessionId.length > 256 || /[\u0000-\u001f\u007f]/.test(sessionId)) {
    throw new Error('Invalid native canvas session id.')
  }
}

function validateToolName(toolName) {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(toolName)) throw new Error('Invalid native canvas tool name.')
}

class Lease {
  constructor(sessionId, broker) {
    this.sessionId = sessionId
    this.broker = broker
    this.generation = randomUUID()
    this.ready = false
    this.closed = false
    this.drainThenClose = false
    this.outbound = []
    this.readers = []
  }

  [Symbol.asyncIterator]() {
    return this
  }

  next() {
    const command = this.outbound.shift()
    if (command) return Promise.resolve({ done: false, value: command })
    if (this.closed || this.drainThenClose) {
      this.closed = true
      return Promise.resolve({ done: true, value: undefined })
    }
    return new Promise((resolve) => this.readers.push({ resolve }))
  }

  return() {
    this.close('Native canvas stream ended.')
    return Promise.resolve({ done: true, value: undefined })
  }

  setReady() {
    if (this.closed || this.drainThenClose) throw new Error('Native canvas lease is closed.')
    if (!this.ready) {
      this.ready = true
      this.broker.markReady(this)
    }
  }

  reply(reply) {
    if (this.closed || this.drainThenClose) return false
    return this.broker.acceptReply(this, reply)
  }

  acknowledgeCancel(id) {
    return this.broker.acknowledgeCancel(this, id)
  }

  close(reason) {
    if (this.closed && !this.drainThenClose) return
    this.closed = true
    this.drainThenClose = false
    this.ready = false
    this.outbound.length = 0
    this.finishReaders()
    this.broker.detach(this, reason)
  }

  closeSettled(reason) {
    this.closed = true
    this.drainThenClose = false
    this.ready = false
    this.outbound.length = 0
    this.finishReaders()
    this.broker.detachSettled(this, reason)
  }

  isReady() {
    return this.ready && !this.closed && !this.drainThenClose
  }

  isOpen() {
    return !this.closed && !this.drainThenClose
  }

  send(command) {
    if (!this.isOpen()) return false
    const reader = this.readers.shift()
    if (reader) reader.resolve({ done: false, value: command })
    else this.outbound.push(command)
    return true
  }

  failClosedWithCancel(id) {
    if (!this.isOpen()) return
    this.ready = false
    this.drainThenClose = true
    const cancel = { type: 'cancel', id }
    const reader = this.readers.shift()
    if (reader) reader.resolve({ done: false, value: cancel })
    else this.outbound.push(cancel)
    // A Remote consumer is expected to have exactly one outstanding read. End
    // any accidental extra readers instead of allowing them to hang forever.
    this.finishReaders()
  }

  forceClosed() {
    this.ready = false
    this.closed = true
    this.drainThenClose = false
    this.outbound.length = 0
    this.finishReaders()
  }

  finishReaders() {
    for (const reader of this.readers.splice(0)) reader.resolve({ done: true, value: undefined })
  }
}

export class NativeBroker {
  constructor(options = {}) {
    this.timeoutMs = positiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs')
    this.maxQueue = positiveInteger(options.maxQueue ?? DEFAULT_MAX_QUEUE, 'maxQueue')
    this.maxRequestBytes = positiveInteger(options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES, 'maxRequestBytes')
    this.maxResultBytes = positiveInteger(options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES, 'maxResultBytes')
    this.sessions = new Map()
    this.disposed = false
  }

  attach(sessionId) {
    this.assertLive()
    validateSessionId(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) {
      // A lease that is no longer open is a corpse: its stream is gone, so nothing
      // can settle it any more. Replacing it is the only way back without a page
      // reload — and refusing here is how a transient disconnect used to cost the
      // session its canvas for the rest of the process's life.
      if (existing.lease.isOpen()) throw new Error('A native canvas is already attached to this session.')
      this.sessions.delete(sessionId)
    }
    const lease = new Lease(sessionId, this)
    this.sessions.set(sessionId, { lease, queue: [], draining: false })
    return lease
  }

  status(sessionId) {
    const state = this.sessions.get(sessionId)
    if (!state) return { connected: false, ready: false, busy: false, queued: 0 }
    return {
      connected: state.lease.isOpen(),
      ready: state.lease.isReady(),
      busy: state.active !== undefined,
      queued: state.queue.length,
    }
  }

  async run(sessionId, toolName, args, signal) {
    this.assertLive()
    validateSessionId(sessionId)
    validateToolName(toolName)
    const state = this.sessions.get(sessionId)
    if (!state?.lease.isOpen()) throw new Error('GeoGebra 画板未连接（当前会话没有已连接的浏览器端）。')
    if (!state.lease.isReady()) throw new Error('GeoGebra 画板尚未就绪。')
    if (signal?.aborted) throw new Error('GeoGebra native canvas request aborted before dispatch; it was not executed.')
    if (this.pendingCount(state) >= this.maxQueue) throw new Error('GeoGebra native canvas queue is full.')
    const safeArgs = cloneArgs(args, this.maxRequestBytes)

    return await new Promise((resolve, reject) => {
      const call = {
        id: randomUUID(),
        toolName,
        args: safeArgs,
        state: 'queued',
        resolve,
        reject,
        timer: setTimeout(() => this.cancelCall(state, call, 'timeout'), this.timeoutMs),
      }
      if (signal) {
        const onAbort = () => this.cancelCall(state, call, 'abort')
        signal.addEventListener('abort', onAbort, { once: true })
        call.removeAbort = () => signal.removeEventListener('abort', onAbort)
      }
      state.queue.push(call)
      this.pump(state)
    })
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    for (const state of [...this.sessions.values()]) {
      this.rejectState(state, new Error('GeoGebra native canvas broker is disposed.'), false)
      state.lease.forceClosed()
    }
    this.sessions.clear()
  }

  markReady(lease) {
    const state = this.currentState(lease)
    if (state) this.pump(state)
  }

  acceptReply(lease, reply) {
    const state = this.currentState(lease)
    const call = state?.active
    if (!state || !call || call.state !== 'dispatched' || call.id !== reply.id) return false

    if (reply.ok) {
      let encoded
      try {
        encoded = jsonSize(reply.result, 'result')
      } catch (error) {
        this.failProtocol(state, call, error)
        return false
      }
      if (encoded.size > this.maxResultBytes) {
        this.failProtocol(state, call, new Error(`GeoGebra native canvas result exceeds ${this.maxResultBytes} bytes.`))
        return false
      }
      this.settle(call, () => call.resolve(JSON.parse(encoded.json)))
    } else {
      this.settle(call, () => call.reject(new Error(`GeoGebra 画板操作失败。${safeClientError(reply.error)}`)))
    }
    state.active = undefined
    this.pump(state)
    return true
  }

  acknowledgeCancel(lease, id) {
    const state = this.currentState(lease)
    if (!state || state.drainingCancellationId !== id) return false
    state.draining = false
    state.drainingCancellationId = undefined
    this.sessions.delete(lease.sessionId)
    lease.forceClosed()
    return true
  }

  detach(lease, _reason) {
    const state = this.currentState(lease)
    if (!state) return
    if (state.draining || state.active) {
      state.draining = true
      this.rejectState(state, new Error('GeoGebra native canvas connection closed.'), true)
      // The stream this lease belongs to is over — `detach` is called from its
      // `finally`. The entry has to go with it: `acknowledgeCancel` is the only other
      // place that deletes it, and it needs a `cancel-settled` frame that a closed
      // stream can never send. Leaving the entry behind made every later `attach()`
      // answer "already attached", i.e. a closed pane cost that session its canvas
      // until DSH restarted.
      this.sessions.delete(lease.sessionId)
      lease.forceClosed()
      return
    }
    this.sessions.delete(lease.sessionId)
    this.rejectState(state, new Error('GeoGebra native canvas connection closed.'), true)
  }

  detachSettled(lease, _reason) {
    const state = this.currentState(lease)
    if (!state) return
    this.sessions.delete(lease.sessionId)
    this.rejectState(state, new Error('GeoGebra native canvas connection closed.'), true)
  }

  pump(state) {
    if (state.active || !state.lease.isReady()) return
    const call = state.queue.shift()
    if (!call) return
    call.state = 'dispatched'
    state.active = call
    if (!state.lease.send({ type: 'execute', id: call.id, toolName: call.toolName, args: call.args })) {
      state.active = undefined
      this.settle(call, () => call.reject(new Error('GeoGebra native canvas connection closed before dispatch.')))
      this.failLease(state, undefined)
    }
  }

  cancelCall(state, call, cause) {
    if (call.state === 'settled') return
    if (call.state === 'queued') {
      const index = state.queue.indexOf(call)
      if (index >= 0) state.queue.splice(index, 1)
      this.settle(call, () =>
        call.reject(
          new Error(
            cause === 'timeout'
              ? 'GeoGebra native canvas request timed out before dispatch; it was not executed.'
              : 'GeoGebra native canvas request aborted before dispatch; it was not executed.'
          )
        )
      )
      return
    }
    if (state.active !== call) return
    this.settle(call, () => call.reject(new Error(UNKNOWN_STATE_MESSAGE)))
    state.active = undefined
    state.draining = true
    state.drainingCancellationId = call.id
    state.lease.failClosedWithCancel(call.id)
    this.rejectQueued(state, new Error('GeoGebra native canvas connection closed.'))
  }

  failProtocol(state, call, error) {
    this.settle(call, () => call.reject(error))
    state.active = undefined
    this.failLease(state, new Error('GeoGebra native canvas connection closed.'))
  }

  failLease(state, queuedError) {
    this.sessions.delete(state.lease.sessionId)
    if (queuedError) this.rejectQueued(state, queuedError)
    state.lease.forceClosed()
  }

  rejectState(state, error, activeUnknown) {
    if (state.active) {
      const active = state.active
      state.active = undefined
      this.settle(active, () => active.reject(new Error(activeUnknown ? UNKNOWN_STATE_MESSAGE : error.message)))
    }
    this.rejectQueued(state, error)
  }

  rejectQueued(state, error) {
    for (const call of state.queue.splice(0)) this.settle(call, () => call.reject(new Error(error.message)))
  }

  settle(call, finish) {
    if (call.state === 'settled') return
    call.state = 'settled'
    clearTimeout(call.timer)
    call.removeAbort?.()
    finish()
  }

  pendingCount(state) {
    return state.queue.length + (state.active ? 1 : 0)
  }

  currentState(lease) {
    const state = this.sessions.get(lease.sessionId)
    return state?.lease === lease ? state : undefined
  }

  assertLive() {
    if (this.disposed) throw new Error('GeoGebra native canvas broker is disposed.')
  }
}

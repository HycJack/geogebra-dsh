// geogebra-dsh · native remote service
//
// Ported from tiwe0/GeoChat plugins/deepseek-harness/src/native-remote.ts
// (Apache-2.0, © 2026 tiwe0) — see NOTICE.md. Bridges the per-session broker to
// the Harness native Remote: the downlink generator yields queued commands and
// the invocation's uplink feeds replies back into the lease.
//
// The TypertRemoteService base is imported lazily inside registerNativeRemote:
// a plain-node test run has no profile shim, and the file must stay loadable
// without it.

import { CONNECT_DESCRIPTOR, CONNECT_UI_DESCRIPTOR, NATIVE_PACKAGE, NATIVE_SERVICE, NATIVE_NAMESPACE, NATIVE_PROTOCOL_VERSION, parseUplink, ReplyAssembler } from './native-protocol.js'

/** How long a cancelled call may stay unacknowledged before its stream is ended. */
const CANCEL_SETTLE_TIMEOUT_MS = 10_000

/** Bounded async queue: many writers, one consumer (the Remote carrier). */
class DownlinkQueue {
  constructor() {
    this.values = []
    this.readers = []
    this.ended = false
    this.failure = undefined
  }

  [Symbol.asyncIterator]() {
    return this
  }

  next() {
    const value = this.values.shift()
    if (value) return Promise.resolve({ done: false, value })
    if (this.failure) return Promise.reject(this.failure)
    if (this.ended) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve, reject) => this.readers.push({ resolve, reject }))
  }

  push(value) {
    if (this.ended || this.failure) return
    const reader = this.readers.shift()
    if (reader) reader.resolve({ done: false, value })
    else this.values.push(value)
  }

  close(error) {
    if (this.ended || this.failure) return
    if (error) this.failure = error
    else this.ended = true
    for (const reader of this.readers.splice(0)) {
      if (error) reader.reject(error)
      else reader.resolve({ done: true, value: undefined })
    }
  }
}

export async function* serveCanvasStream(broker, sessionId, uplink, signal, onAttach) {
  const lease = broker.attach(sessionId)
  const releaseOwner = onAttach?.()
  const assembler = new ReplyAssembler()
  const downlink = new DownlinkQueue()
  let ready = false
  let awaitingCancelSettlement
  let clientClosing = false
  // A cancelled call is released only by a `cancel-settled` frame. A hung or closed
  // window never sends one, and then the drain below would wait forever while the
  // broker kept the session attached-but-draining — the canvas was unusable until
  // the page reloaded. The deadline turns that into an ordinary stream end.
  let cancelDeadline
  const armCancelDeadline = () => {
    clearTimeout(cancelDeadline)
    cancelDeadline = setTimeout(() => {
      downlink.close(new Error('GeoGebra canvas did not acknowledge the cancellation.'))
    }, CANCEL_SETTLE_TIMEOUT_MS)
    cancelDeadline.unref?.()
  }
  const iterator = uplink[Symbol.asyncIterator]()
  const onAbort = () => {
    lease.close('Native canvas Remote was cancelled.')
    downlink.close()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  downlink.push({ type: 'hello', version: NATIVE_PROTOCOL_VERSION, generation: lease.generation })

  const commands = (async () => {
    try {
      for await (const command of lease) {
        if (command.type === 'cancel') {
          awaitingCancelSettlement = command.id
          armCancelDeadline()
        }
        downlink.push(withGeneration(command, lease.generation))
      }
      if (!awaitingCancelSettlement && !clientClosing) downlink.close()
    } catch (error) {
      downlink.close(error)
    }
  })()

  const pump = (async () => {
    try {
      while (!signal.aborted) {
        const next = await iterator.next()
        if (next.done) break
        const frame = parseUplink(next.value)
        if (frame.generation !== lease.generation) throw new TypeError('Native canvas generation mismatch.')
        if (!ready) {
          if (frame.type !== 'ready') throw new TypeError('Native canvas did not complete its ready handshake.')
          ready = true
          lease.setReady()
          continue
        }
        if (frame.type === 'ready') throw new TypeError('Duplicate native canvas ready frame.')
        if (frame.type === 'close-request') {
          if (clientClosing) throw new TypeError('Unexpected native canvas close request.')
          clientClosing = true
          lease.close('Native canvas client is closing.')
          continue
        }
        if (frame.type === 'close-settled') {
          if (!clientClosing) throw new TypeError('Unexpected native canvas close acknowledgement.')
          lease.closeSettled('Native canvas client closed after its operations settled.')
          downlink.close()
          continue
        }
        if (frame.type === 'cancel-settled') {
          // A late acknowledgement — the client settled after the broker had already
          // failed the lease — used to be thrown as a protocol error, which tore down
          // the whole stream. It is not a violation: the stream is simply finished
          // with that cancellation either way.
          if (awaitingCancelSettlement !== frame.id) continue
          awaitingCancelSettlement = undefined
          clearTimeout(cancelDeadline)
          lease.acknowledgeCancel(frame.id)
          downlink.close()
          continue
        }
        const reply = assembler.push(frame)
        if (frame.type === 'result-start') {
          downlink.push({ type: 'result-ack', generation: lease.generation, id: frame.id, nextIndex: 0 })
        } else if (frame.type === 'result-chunk') {
          downlink.push({
            type: 'result-ack',
            generation: lease.generation,
            id: frame.id,
            nextIndex: frame.index + 1,
          })
        } else if (reply) {
          lease.reply(reply)
        }
      }
    } catch (error) {
      lease.close('Native canvas uplink failed.')
      downlink.close(error)
      throw error
    } finally {
      if (!signal.aborted) lease.close('Native canvas uplink ended.')
    }
  })()

  try {
    for await (const item of downlink) yield item
  } finally {
    clearTimeout(cancelDeadline)
    signal.removeEventListener('abort', onAbort)
    lease.close('Native canvas Remote ended.')
    releaseOwner?.()
    await iterator.return?.()
    await Promise.allSettled([commands, pump])
  }
}

function withGeneration(command, generation) {
  return command.type === 'execute' ? { ...command, generation } : { type: 'cancel', generation, id: command.id }
}

/** The host-face Typert contribution: declares the service and both endpoints. */
export const HOST_CONTRIBUTION = {
  package: NATIVE_PACKAGE,
  face: 'host',
  schemas: [],
  invocations: [CONNECT_DESCRIPTOR, CONNECT_UI_DESCRIPTOR],
  model: {
    services: [
      {
        key: NATIVE_SERVICE,
        exportName: 'NativeCanvasRemote',
        summary: 'Session-isolated native Remote bridge to the GeoGebra board.',
        tags: [],
        members: [
          {
            kind: 'method',
            name: 'connect',
            signature: 'connect(agent: Agent, clientId: string, signal: AbortSignal): RemoteStream<Downlink, Uplink>',
          },
          {
            kind: 'method',
            name: 'connectUi',
            signature: 'connectUi(agent: Agent, clientId: string, signal: AbortSignal): RemoteStream<Downlink, Uplink>',
          },
        ],
        types: [],
      },
    ],
    events: [],
    objects: [],
  },
}

export async function registerNativeRemote(ctx, broker, opener) {
  const { TypertRemoteService } = await import('@deepseek-ai/dsh-typert-protocol')
  class NativeCanvasRemote extends TypertRemoteService {
    constructor(ctx2, broker2, opener2) {
      super(ctx2, NATIVE_SERVICE, { namespace: NATIVE_NAMESPACE })
      this.broker = broker2
      this.opener = opener2
    }

    connect(agent, clientId, signal) {
      const invocation = this.ctx.invocation
      if (!invocation) throw new Error('Native canvas Remote requires an active invocation.')
      return serveCanvasStream(this.broker, String(agent.id), invocation.uplink(), signal, () =>
        this.opener.registerCanvas(String(agent.id), clientId)
      )
    }

    connectUi(agent, clientId, signal) {
      const invocation = this.ctx.invocation
      if (!invocation) throw new Error('Native canvas UI Remote requires an active invocation.')
      const opener = this.opener
      const uplink = invocation.uplink()
      return (async function* () {
        const client = opener.register(String(agent.id), clientId)
        try {
          yield* serveCanvasStream(opener.requests, client.id, uplink, signal)
        } finally {
          client.dispose()
        }
      })()
    }
  }
  const service = new NativeCanvasRemote(ctx, broker, opener)
  ctx.typert.register(HOST_CONTRIBUTION)
  return service
}

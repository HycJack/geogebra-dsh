// geogebra-dsh · open-canvas semantics over the UI control channel
//
// Ported from tiwe0/GeoChat plugins/deepseek-harness/src/canvas-opener.ts
// (Apache-2.0, © 2026 tiwe0) — see NOTICE.md. UI subscriptions exist before an
// Applet mounts and never carry drawing commands; `open` waits for the board to
// be genuinely ready and refuses when another window owns the canvas.

import { setTimeout as delay } from 'node:timers/promises'

export class CanvasOpener {
  constructor(canvas, timeoutMs = 30_000) {
    this.canvas = canvas
    // Stored because `open` uses it twice: once for the request queue, once for the
    // deadline. It used to be passed only to the queue, so `AbortSignal.timeout`
    // below received `undefined` and threw before any work happened — which the tool
    // then swallowed as "no remote client" and quietly downgraded to the poll bridge.
    this.timeoutMs = timeoutMs
    this.requests = new canvas.constructor({ timeoutMs, maxQueue: 4 })
    this.clients = new Map()
    this.canvasOwners = new Map()
    this.lifetime = new AbortController()
  }

  register(sessionId, clientId) {
    this.assertLive()
    // A stream identity, not invocation.peer: Harness uses one operator peer for all windows.
    const id = crypto.randomUUID()
    let clients = this.clients.get(sessionId)
    if (clients === undefined) {
      clients = new Set()
      this.clients.set(sessionId, clients)
    }
    const client = { id, clientId }
    clients.add(client)
    return {
      id,
      dispose: () => {
        clients.delete(client)
        if (clients.size === 0 && this.clients.get(sessionId) === clients) this.clients.delete(sessionId)
      },
    }
  }

  registerCanvas(sessionId, clientId) {
    const owner = { clientId }
    this.canvasOwners.set(sessionId, owner)
    return () => {
      if (this.canvasOwners.get(sessionId) === owner) this.canvasOwners.delete(sessionId)
    }
  }

  async open(sessionId, signal) {
    this.assertLive()
    signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(this.timeoutMs)
    const combined = AbortSignal.any([this.lifetime.signal, deadline, ...(signal ? [signal] : [])])
    // Ownership by *client*, not by "whichever client is first in the set": the
    // canvas owner is recorded last-writer-wins, so asking `target()` for the owner
    // is what makes the two agree. A claim left by a window that has since gone away
    // is stale and must not refuse the only remaining window.
    let client
    const ownedByAnother = () => {
      const owner = this.canvasOwners.get(sessionId)
      if (owner === undefined) return false
      const clients = this.clients.get(sessionId)
      if (clients === undefined) return false
      const ownerClient = [...clients].find((candidate) => candidate.clientId === owner.clientId)
      if (ownerClient === undefined) return false
      return ownerClient !== client
    }
    const refuseOwner = () => {
      throw new Error('这个会话的画板属于另一个窗口。请先在那个窗口关闭画板，再在这里打开。')
    }
    const check = () => {
      combined.throwIfAborted()
      if (this.clients.get(sessionId)?.has(client) !== true) {
        throw new Error('GeoGebra UI disconnected or session changed while opening the canvas.')
      }
    }
    try {
      // Waiting for the client is inside the `try` on purpose: it is the part most
      // likely to hit the deadline, and outside it the caller got a bare `AbortError`
      // instead of the sentence that says what actually happened.
      for (;;) {
        combined.throwIfAborted()
        const clients = this.clients.get(sessionId)
        if (clients !== undefined && clients.size > 0) { client = this.target(sessionId); break }
        await delay(20, undefined, { signal: combined })
      }
      while (!this.requests.status(client.id).ready) {
        check()
        await delay(20, undefined, { signal: combined })
      }
      if (this.canvas.status(sessionId).connected && ownedByAnother()) refuseOwner()
      const acknowledgement = await this.requests.run(client.id, 'openCanvas', {}, combined)
      if (!acknowledgement || typeof acknowledgement !== 'object' || acknowledgement.opened !== true) {
        throw new Error('GeoGebra UI did not confirm opening the canvas.')
      }
      for (;;) {
        check()
        const status = this.canvas.status(sessionId)
        if (status.ready) {
          if (ownedByAnother()) refuseOwner()
          return { opened: true, ...status }
        }
        await delay(20, undefined, { signal: combined })
      }
    } catch (error) {
      if (deadline.aborted && !signal?.aborted && !this.lifetime.signal.aborted) {
        throw new Error('GeoGebra canvas was not ready before the opening deadline. Check the canvas loading state.')
      }
      throw error
    }
  }

  dispose() {
    if (this.lifetime.signal.aborted) return
    this.lifetime.abort(new Error('GeoGebra canvas opener is disposed.'))
    this.requests.dispose()
    this.clients.clear()
    this.canvasOwners.clear()
  }

  assertLive() {
    if (this.lifetime.signal.aborted) throw new Error('GeoGebra canvas opener is disposed.')
  }

  /**
   * The UI client to send an `openCanvas` request to.
   *
   * Prefers the client that recorded ownership for this session: ownership is
   * last-writer-wins, while insertion order is arbitrary, so "first client in the
   * set" could be the one window that is *not* showing this canvas — and the
   * ownership checks in `open` would then blame the window that actually owns it.
   */
  target(sessionId) {
    const clients = this.clients.get(sessionId)
    if (clients === undefined || clients.size === 0) {
      throw new Error('当前 Harness 会话没有显示中的 GeoGebra UI。请先打开这段对话。')
    }
    const owner = this.canvasOwners.get(sessionId)
    if (owner !== undefined) {
      for (const client of clients) {
        if (client.clientId === owner.clientId) return client
      }
    }
    return clients.values().next().value
  }
}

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
    const client = this.target(sessionId)
    const check = () => {
      combined.throwIfAborted()
      if (this.target(sessionId) !== client || !this.requests.status(client.id).connected) {
        throw new Error('GeoGebra UI disconnected or session changed while opening the canvas.')
      }
    }
    try {
      // Subscription hello and tool invocation can arrive in adjacent event-loop turns.
      while (!this.requests.status(client.id).ready) {
        check()
        await delay(20, undefined, { signal: combined })
      }
      if (this.canvas.status(sessionId).connected && this.canvasOwners.get(sessionId)?.clientId !== client.clientId) {
        throw new Error('这个会话的画板属于另一个窗口。请先在那个窗口关闭画板，再在这里打开。')
      }
      const acknowledgement = await this.requests.run(client.id, 'openCanvas', {}, combined)
      if (!acknowledgement || typeof acknowledgement !== 'object' || acknowledgement.opened !== true) {
        throw new Error('GeoGebra UI did not confirm opening the canvas.')
      }
      for (;;) {
        check()
        const status = this.canvas.status(sessionId)
        if (status.ready) {
          if (this.canvasOwners.get(sessionId)?.clientId !== client.clientId) {
            throw new Error('这个会话的画板属于另一个窗口。请先在那个窗口关闭画板，再在这里打开。')
          }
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

  target(sessionId) {
    const clients = this.clients.get(sessionId)
    if (clients === undefined || clients.size === 0) {
      throw new Error('当前 Harness 会话没有显示中的 GeoGebra UI。请先打开这段对话。')
    }
    return clients.values().next().value
  }
}

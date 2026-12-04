// A browser enough to load lib/client.js and drive its bridge, with no bundler,
// no jsdom and no HTTP: the shell's `__ModuleLoader__`, a React stub whose
// `createElement` records what was rendered, and a hook runtime that can run
// effects on demand. Everything the client touches outside itself is a global or
// a `ctx` service, so this is all the surface that has to exist.
//
// The point is not fidelity to React — the client never inspects a component
// tree — but to be able to say "poll once, with an applet that answers like
// GeoGebra, and check what reached the host".

const g = globalThis
const saved = new Map()
const save = (name) => { if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(g, name)) }

// -- fetches -----------------------------------------------------------------
/** Every POST the client makes, in order, as { endpoint, payload }. */
export const requests = []
let responder = () => ({ ok: true, value: { commands: [] } })

/** Install the reply for host endpoints. Receives (endpoint, payload). */
export function reply(fn) { responder = fn }
/** An alias for `reply`, kept for readability at call sites that answer every route. */
export const replies = reply
export function resetRequests() { requests.length = 0 }

// -- hooks -------------------------------------------------------------------
const pendingEffects = []
const cleanups = []
/** Run every effect the components registered since the last call. */
export async function flushEffects() {
  while (pendingEffects.length > 0) {
    const effect = pendingEffects.shift()
    const cleanup = effect()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  }
  await drain()
}
export async function runCleanups() {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    try { cleanup() } catch { /* a failing cleanup is not the test's business */ }
  }
  await drain()
}

const React = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'Fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: (fn) => { pendingEffects.push(fn) },
  useRef: (value) => ({ current: value }),
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
}

// -- timers ------------------------------------------------------------------
// The bridge schedules its next poll with setTimeout. Tests drive polling by
// hand, so timers are recorded instead of armed — and a stray one that would
// keep the process alive never gets the chance.
const timers = new Map()
let timerSeq = 0
/** Timers still armed: the test can fire them to simulate the next poll. */
export function armedTimers() { return [...timers.keys()] }

/** Whether the browser has anything scheduled at all. */
export function pendingTimerCount() { return timers.size }
export async function fireTimer(id) {
  const entry = timers.get(id)
  if (entry === undefined) return
  timers.delete(id)
  entry.fn()
  // A tick that awaits `sleep(300)` between attempts is still running when this
  // returns. Tests that care drive real time with `wait`; the rest must not be
  // raced by a half-finished poll, so give the microtask queue a chance here.
  await drain()
}

/**
 * Real time, for the delays the client cannot avoid (`sleep(300)` between
 * attempts). The browser's own timers are stubbed, so this keeps its own.
 */
export const realSetTimeout = globalThis.setTimeout.bind(globalThis)
export async function wait(ms) {
  await new Promise((resolve) => realSetTimeout(resolve, ms))
  await drain()
}

/** Let every resolved promise chain run: the bridge is several `await`s deep. */
export async function drain(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}

// -- globals -----------------------------------------------------------------
export const diagLog = []
export function install() {
  save('window'); save('document'); save('fetch'); save('__ModuleLoader__')
  save('setTimeout'); save('clearTimeout'); save('requestAnimationFrame')

  const win = g
  g.window = win
  g.fetch = async (url, options = {}) => {
    let body = {}
    try { body = JSON.parse(options.body ?? '{}') } catch { body = {} }
    const endpoint = String(body.endpoint ?? '')
    const payload = body.payload ?? {}
    requests.push({ endpoint, payload })
    const answer = responder(endpoint, payload)
    return { ok: true, status: 200, async json() { return answer } }
  }
  g.document = {
    createElement: (tag) => ({
      tagName: String(tag).toUpperCase(),
      dataset: {},
      style: {},
      textContent: '',
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {}, fillRect() {}, clearRect() {},
        set fillStyle(_v) {}, get fillStyle() { return '#000' },
      }),
    }),
    head: { appendChild() {}, removeChild() {} },
    body: { appendChild() {}, removeChild() {} },
    documentElement: { style: {} },
  }
  g.setTimeout = (fn, _ms) => { const id = ++timerSeq; timers.set(id, { fn }); return id }
  g.clearTimeout = (id) => { timers.delete(id) }
  g.requestAnimationFrame = (fn) => { const id = ++timerSeq; timers.set(id, { fn }); return id }
  g.__ModuleLoader__ = { load: (entry) => { loaded.entry = entry } }
}

export function uninstall() {
  for (const [name, descriptor] of saved) {
    if (descriptor === undefined) delete g[name]
    else Object.defineProperty(g, name, descriptor)
  }
  saved.clear()
  requests.length = 0
  pendingEffects.length = 0
  cleanups.length = 0
  timers.clear()
  loaded.entry = undefined
  loaded.module = undefined
}

const loaded = { entry: undefined, module: undefined }

/**
 * Load the real lib/client.js into this fake browser and return its module.
 * `source` is the file's text; `node:vm` is avoided so the file runs exactly as
 * a classic script would — in global scope, `window` included.
 */
export function loadClient(source) {
  install()
  // eslint-disable-next-line no-new-func
  const run = new Function(source)
  run()
  const entry = loaded.entry
  if (entry === undefined) throw new Error('client.js did not register a factory')
  if (entry.id !== 'geogebra-dsh') throw new Error(`unexpected bundle id: ${entry.id}`)
  const module = entry.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unstubbed require: ${name}`)
  })
  loaded.module = module
  return module
}

/**
 * A GeoGebra applet that behaves enough like the real one to exercise the bridge:
 * `evalCommand` records and reports success, `getXML` round-trips for the save
 * path, and a frame's `ggbApplet` is what the client reads to find it.
 */
export function fakeApplet(overrides = {}) {
  const state = { objects: new Map(), commands: [], xml: '', listeners: new Set() }
  return {
    __state: state,
    /** GeoGebra reports objects by index, so the name order is this Map's order. */
    getObjectNumber() { return state.objects.size },
    getObjectName(index) { return [...state.objects.keys()][index] ?? '' },
    evalCommand(command) {
      state.commands.push(command)
      const match = /^\s*([A-Za-z]\w*)\s*[=([]/.exec(command)
      if (match !== null && command.includes('=') && !command.startsWith('Set')) {
        state.objects.set(match[1], command.slice(command.indexOf('=') + 1).trim())
      }
      return true
    },
    getCommandString(name) { return state.objects.has(name) ? `${name}=${state.objects.get(name)}` : '' },
    getXML() { return state.xml },
    setXML(xml) { state.xml = xml; return true },
    getValueString(name) { return state.objects.get(name) ?? '' },
    getValue(name) { return Number(state.objects.get(name) ?? NaN) },
    getAllObjectNames() { return [...state.objects.keys()] },
    getObjectType() { return 'point' },
    getVisible() { return true },
    isDefined() { return true },
    getLabel() { return '' },
    getColor() { return '#000000' },
    getLineThickness() { return 5 },
    getPointSize() { return 5 },
    getFilling() { return 0 },
    setColor() { return true },
    deleteObject(name) { state.objects.delete(name); return true },
    setPerspective() { return true },
    getPerspectiveXML() { return '' },
    registerAddListener() { return true },
    unregisterAddListener() { return true },
    registerUpdateListener(fn) { state.listeners.add(fn); return true },
    unregisterUpdateListener(fn) { state.listeners.delete(fn); return true },
    unregisterObjectUpdateListener() { return true },
    registerObjectUpdateListener() { return true },
    getBase64() { return 'R0dC' },
    ...overrides,
  }
}

/** Register a mounted frame for `sessionId`, the way the pane's effect does. */
export function mountFrame(sessionId, api) {
  const frames = (g.__geogebraFrames ??= new Map())
  const owners = (g.__geogebraFrameSessions ??= new Map())
  const alive = (g.__geogebraLiveFrames ??= new Set())
  const frame = { contentWindow: { ggbApplet: api }, style: {}, appendChild() {}, removeChild() {} }
  frames.set(sessionId, frame)
  owners.set(frame, sessionId)
  alive.add(frame)
  g.__geogebraFrame = frame
  return frame
}
/** A `ctx` with the services the client asks for, all inert unless overridden. */
export function makeContext(overrides = {}) {
  const effects = []
  // `sidebarRight.mounted` is the Session the user is looking at — the client's
  // only way to answer "which board is on screen". Without it nothing routes.
  const state = { mounted: overrides.__mounted ?? null }
  const ctx = {
    effect(fn) { effects.push(fn); const off = fn(); if (typeof off === 'function') cleanups.push(off) },
    get: () => undefined,
    inject(_deps, cb) { cb(ctx) },
    slots: {
      inject(_slot, cb) { cb(); return () => {} },
      register: () => () => {},
    },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: {
      openTab: () => {},
      mounted: { getSnapshot: () => state.mounted },
    },
    layout: { panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} } },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    ...overrides,
  }
  // Flipping the on-screen Session looks exactly like the user switching tabs.
  ctx.__show = (sessionId) => { state.mounted = sessionId }
  ctx.__effects = effects
  return ctx
}

export { React }

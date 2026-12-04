// geogebra-dsh · host half
//
// Three jobs:
//
//  1. A tiny facts endpoint on the shared /api channel (`/api/geogebra-dsh`), the
//     same shape ds-bot uses — the browser authenticates with its session cookie.
//  2. A static route serving a local GeoGebra build, plus the embed page the pane
//     iframes. GeoGebra loads its own assets by *relative* URL, so the assets need
//     a whole prefix, not one exact path.
//  3. A bridge that lets the agent draw on that GeoGebra and hear what the user
//     changed by hand. The applet lives in the browser, so the host keeps a queue
//     of commands and a mirror of the construction; the browser half polls for
//     work and reports back. Tools are registered over that bridge.
//
// On the static route: `ctx.connection.fetch.register` matches exact pathnames
// only (`fetchRoutes.get(url.pathname)`), so it cannot serve a directory tree.
// `ctx.webServer.register` can: a `kind: 'prefix'` route is matched by longest
// prefix, which is exactly what a 440-file app tree needs.
//
// Plain JavaScript on purpose. DSH loads a bundle entry by importing the package's
// `main`; a `.ts` entry that lands in the profile's node_modules cannot be loaded,
// because Node refuses to strip types for files under node_modules:
//
//   Stripping types is currently unsupported for files under node_modules
//
// Shipping .js keeps the plugin loadable straight from node_modules, with no build
// step and no loader configuration.

import { appendFileSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  APP_PARAMETERS,
  COMMAND_COUNT,
  COMMAND_DOCS_BASE,
  FUNCTION_DOCS_URL,
  PERSPECTIVE_SYNTAX,
  RISKY_COMMANDS,
  STANDARD_PERSPECTIVES,
  VIEW_LETTERS,
  commandDocUrl,
  extractCommandNames,
  lookupName,
  riskyCommands,
  suggestCommand,
  validateCommands,
} from './catalog.js'
import { NativeBroker } from './native-broker.js'
import { CanvasOpener } from './canvas-opener.js'
import { registerNativeRemote } from './native-remote.js'

export const name = 'geogebra-dsh'
// `connection` serves the facts endpoint. `webServer` and `tools` are injected
// optionally below: both exist in the Web composition, but the plugin must not
// refuse to activate without them (see the ctx.inject calls in apply).
export const inject = ['connection']

const ROUTE = '/api/geogebra-dsh'
const GGB_PREFIX = '/geogebra-dsh-ggb'
const EMBED_PATH = '/geogebra-dsh-embed'
const GGB_ENTRY = 'HTML5/5.0/GeoGebra.html'

// The GeoGebra build the pane embeds, vendored inside this package so the plugin
// is self-contained. Resolved from this module rather than from the process cwd,
// because a plugin is loaded from wherever the host put it.
//
// Overridable per profile through `config.geogebraDir` — point it at another
// build (a newer one, or a tree that also has `web3d`/`webSimple`) without
// touching this file.
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEFAULT_GGB_DIR = join(PACKAGE_ROOT, 'vendor', 'GeoGebra')

// A poll this recent means a browser half is listening right now.
const CLIENT_ALIVE_MS = 6000
// Long enough for the pane to open, boot GeoGebra on a cold start, and run.
const COMMAND_TIMEOUT_MS = 40000
// Kept per session; older user edits are dropped.
const MAX_CHANGES = 300
// Saved constructions, one per Session. Bounded so a long-lived host cannot grow
// without limit; the oldest Session's drawing is the one dropped.
const MAX_CONSTRUCTIONS = 20
const MAX_CONSTRUCTION_BYTES = 2 * 1024 * 1024
// Objects mirrored per batch. A teaching construction is orders of magnitude below
// this; the cap exists so a runaway applet cannot grow host memory through `report`.
const MAX_OBJECTS = 4000

/**
 * Where the GeoGebra guidance sits in the system prompt.
 *
 * After the first-party tool sections (which run to 3100 with MCP) and well before
 * the SDK layer at 5000, so it lands next to the other tool guidance rather than
 * buried at the end. `SystemPrompt.getSectionOrder` has no slot for a plugin's own
 * guidance, so the number is chosen against the published table.
 */
const PROMPT_ORDER = 3200

/**
 * The one thing a tool schema cannot say.
 *
 * A schema can describe `geogebra_do`; it cannot tell the model to read the problem
 * before drawing, or to send the whole construction in one call. Without that the
 * model dribbles out one command per round trip and each round trip costs a settle
 * delay — slow, and easy to misjudge halfway through.
 *
 * Kept in Chinese to match the rest of this plugin's model-facing text. No backticks
 * anywhere: sections are interpolated, and a stray backtick is a real hazard when
 * this text ever moves inside a template literal.
 */
const PROMPT_TEXT = `## GeoGebra 作图

DSH 右侧栏有一块 GeoGebra 面板（每个会话一块）。你用工具操作它：
geogebra_state 读当前作图与存档诊断、geogebra_open 确保画板就绪、geogebra_do 执行指令、
geogebra_verify 核验数学条件、geogebra_screenshot 截图自查、geogebra_view 切换视角、
geogebra_check 离线校验指令名、geogebra_params 查 App 参数与视角语法、
geogebra_changes 读用户手动改了什么、geogebra_export 导出 .ggb 文件。

**先读懂题，再作图。** 用户给的是题目，不是指令。动手前先从题目里提取：要画哪些对象、
它们之间是什么关系、题目要求什么结论。把条件翻译成几何关系 ——「AB 是直径」要画成以 AB 为
直径的圆，「P 在直线 l 上」要让 P 真的约束在 l 上，而不是凑一组看着像的坐标。
缺关键信息就直接问，别用猜的数字画一张似是而非的图。

**一次给全，别一条一条试。** 先在心里把整张图规划完，再用一次 geogebra_do 调用提交全部指令。
逐条提交既慢（每条之间要等 GeoGebra 应用）又容易在中间状态上判断失误。对象之间的依赖用顺序表达：
先定义点，再画依赖它的对象。坐标自己选合适的，让图形铺满视野、比例正常。

**看结果，再修。** 返回值里每条命令都带 GeoGebra 自己的判定「[GeoGebra 接受] / [GeoGebra 拒绝]」：
- 全部接受 → 用 geogebra_state 确认对象确实建出来了，再向用户说明你画了什么、对应题目里的哪个条件。
- 有 ✗ → 按返回的说明只重发出错的那几条，不要整批重来。
- 样式指令（SetColor、SetLineThickness 等）即使工具说「GeoGebra 接受」或带着说明，也都算数 ——
  它们有时返回值是 false，但图形已经改了，工具会标出来，不要因为那个 false 反复重发。

指令名拼错会在执行前被拦下，并给出最接近的写法与官方文档链接，照那个改即可。
用户自己也会在面板上改图，geogebra_changes 能告诉你他改了什么；改动不必回滚，除非用户要求。

**画完要自查，两条路都用。**
- geogebra_screenshot 截一张画板现状回来看：执行成功 ≠ 视觉验收通过 —— 图形挤在一起、标签重叠、
  视野不合适，只有看图才知道。大改动、样式调整之后必看；不满意就调视野或改样式再截。
- geogebra_verify 逐条核验题目条件：把每个已知条件写成表达式（必须引用作图里的对象），
  expected 从题设**先算后写**、独立推导，不许照抄上一轮观测结果。三态结果 passed / failed / unverified：
  unverified 不是通过，是证据不足。两条都过了才算画完；都过不了就修图，而不是改期望值凑通过。`

// Only these extensions occur in the GeoGebra build (fonts ship as .js), but the
// map stays broader so a different build still serves correctly.
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
}

// GeoGebra.html pulls Google Analytics from geogebra.org. This build is embedded
// offline inside the DSH UI, so the tag is dropped on the way out; everything
// else is served verbatim.
const ANALYTICS_TAG = /<script[^>]*id="fbase"[^>]*>\s*<\/script>/gi

/** Resolve a request path inside `root`, refusing anything that escapes it. */
function resolveInside(root, relative) {
  let decoded
  try { decoded = decodeURIComponent(relative) } catch { return undefined }
  if (decoded.includes('\0')) return undefined
  const full = normalize(join(root, decoded))
  const guard = root.endsWith(sep) ? root : root + sep
  if (full !== root && !full.startsWith(guard)) return undefined
  return full
}

/** Serve one file from the GeoGebra build. Owns the whole response lifecycle. */
function serveAsset(root, req, res) {
  const url = new URL(req.url, 'http://localhost')
  let relative = url.pathname.slice(GGB_PREFIX.length)
  if (relative === '' || relative === '/') relative = `/${GGB_ENTRY}`
  else if (relative.endsWith('/')) relative += 'index.html'

  const file = resolveInside(root, relative)
  if (file === undefined) { res.writeHead(403).end('forbidden'); return }

  let stat
  try { stat = statSync(file) } catch { res.writeHead(404).end('not found'); return }
  if (!stat.isFile()) { res.writeHead(404).end('not found'); return }

  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  // The entry document must stay fresh (it names the rest of the tree); the
  // hashed GWT chunks are content-addressed and safe to cache hard.
  const immutable = stat.size > 0 && /\.cache\.js$/.test(file)
  const headers = {
    'content-type': type,
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
  }

  // The one served document that is rewritten rather than streamed.
  if (type.startsWith('text/html')) {
    let body
    try { body = readFileSync(file, 'utf8').replace(ANALYTICS_TAG, '') } catch { res.writeHead(500).end('read failed'); return }
    headers['content-length'] = Buffer.byteLength(body)
    res.writeHead(200, headers)
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }

  headers['content-length'] = stat.size
  res.writeHead(200, headers)
  if (req.method === 'HEAD') { res.end(); return }
  const stream = createReadStream(file)
  stream.on('error', () => res.destroy())
  res.on('close', () => stream.destroy())
  stream.pipe(res)
}

/** The page the DSH pane iframes: loads deployggb.js and boots the applet. */
function embedPage() {
  const config = JSON.stringify({ loader: `${GGB_PREFIX}/deployggb.js`, codebase: `${GGB_PREFIX}/HTML5/5.0/` })
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>GeoGebra</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #fff; }
  #applet { width: 100%; height: 100%; }
  #status { position: absolute; inset: 0; display: flex; align-items: center;
    justify-content: center; font: 13px system-ui, sans-serif; color: #444;
    background: #fff; text-align: center; padding: 24px; }
  #status[hidden] { display: none; }
</style>
</head>
<body>
<div id="applet"></div>
<div id="status">Loading GeoGebra…</div>
<script>window.__SIDE_JUMP_GGB__ = ${config};</script>
<script>window.__GGB_BOOT_ID = (Date.now().toString(36) + Math.random().toString(36).slice(2, 8));</script>
<script>
(function () {
  var cfg = window.__SIDE_JUMP_GGB__;
  var status = document.getElementById('status');

  function fail(message) {
    status.hidden = false;
    status.textContent = message;
  }

  function boot() {
    if (!window.GGBApplet) { fail('GeoGebra loader did not initialise.'); return; }
    var params = {
      appName: 'classic',
      width: window.innerWidth,
      height: window.innerHeight,
      // Everything the applet can show, on. The defaults leave most of the chrome
      // off (zoom buttons, fullscreen, tool help, style bar, file features), which
      // reads as a crippled GeoGebra rather than an embedded one.
      showToolBar: true,
      showToolBarHelp: true,
      showAlgebraInput: true,
      showMenuBar: true,
      perspective: '1',
      allowStyleBar: true,
      showResetIcon: true,
      showZoomButtons: true,
      showFullscreenButton: true,
      showSuggestionButtons: true,
      showAnimationButton: true,
      enableLabelDrags: true,
      enableShiftDragZoom: true,
      enableRightClick: true,
      enableUndoRedo: true,
      enableFileFeatures: true,
      // No error popups. A dialog is modal and blocks the pane, and the agent's
      // failures already reach it through the return value of evalCommand — a popup
      // adds nothing a tool result cannot say better.
      //
      // Trade-off: this also silences the *manual* input bar's error dialogs. Set
      // it back to true if you would rather keep those; the agent is unaffected
      // either way, and the pane still reads any dialog that appears regardless.
      errorDialogsActive: false,
      showLogging: false,
      useBrowserForJS: false,
      codebase: cfg.codebase,
      appletOnLoad: function (api) {
        // Same origin as the DSH page, so the pane reaches this directly.
        window.ggbApplet = api;
        status.hidden = true;
      }
    };
    try {
      new window.GGBApplet(params, true).inject('applet');
    } catch (error) {
      fail('GeoGebra failed to start: ' + (error && error.message ? error.message : error));
    }
  }

  var script = document.createElement('script');
  script.src = cfg.loader;
  script.onload = boot;
  script.onerror = function () { fail('Could not load ' + cfg.loader); };
  document.head.appendChild(script);

  window.addEventListener('resize', function () {
    if (window.ggbApplet) window.ggbApplet.setSize(window.innerWidth, window.innerHeight);
  });
})();
</script>
</body>
</html>
`
}

// ---------------------------------------------------------------------------
// GeoGebra bridge

/**
 * The host end of the browser exchange. The applet cannot be driven from here, so
 * a tool's command is queued until the browser polls for it, and the promise
 * settles on the report that comes back. Everything the browser last told us —
 * the construction and the user's own edits — is mirrored here for the read-only
 * tools, so they answer instantly instead of waiting for a round trip.
 */
function createBridge() {
  let seq = 0
  // Identity of this host process. Rides every poll response; a page that sees
  // it change (host restarted, new code) reloads itself instead of continuing
  // as a zombie poller against a bridge whose state it never saw.
  const bootId = `${process.pid}-${Date.now()}`
  const waiting = new Map()
  let queue = []
  let lastPollAt = 0
  let objects = []
  let changes = []
  let changeSeq = 0
  /** What the browser's construction persistence last did; empty until it reports. */
  let persist = []
  /** Which Session the browser last acted on — the answer to "which panel got this?". */
  let lastSession = null
  /** The session a batch was addressed to, when the caller's agent named one. */
  let lastTarget = null
  /** Which Session the sidebar said was on screen at that moment. Must match. */
  let lastOnScreen = null
  /** Sessions with a live pane, as the browser last reported them. */
  let paneSessions = new Set()
  /** Why the last prompt assembly did or did not get the guidance. */
  let promptNote = null
  /** Session key -> the last construction the browser reported for it. */
  const constructions = new Map()
  /** Which live window last claimed each session's board: session -> windowId -> last poll. */
  const windowClaims = new Map()

  const attached = () => lastPollAt !== 0 && Date.now() - lastPollAt < CLIENT_ALIVE_MS
  const touch = () => { lastPollAt = Date.now() }

  /**
   * Sessions whose board is being polled by two or more live windows right now.
   *
   * The queue is process-global: two pages polling one session would each
   * receive every batch and execute it on their own board — a double draw with
   * one report. Rather than silently picking a winner, a contested session
   * refuses work until the person closes the extra window.
   */
  function contestedSessions() {
    const now = Date.now()
    const contested = []
    for (const [id, claims] of windowClaims) {
      let live = 0
      for (const at of claims.values()) {
        if (now - at < CLIENT_ALIVE_MS * 2) live += 1
      }
      if (live >= 2) contested.push(id)
    }
    return contested
  }

  /**
   * Queue a batch and resolve when the browser reports it finished.
   *
   * `targetSession` addresses the batch: only a window whose poll claims that
   * session will receive it. Without it the batch rides with whichever window
   * polls first — two windows running different sessions would each execute
   * the other's commands on their own board.
   */
  function enqueue(commands, extra, targetSession) {
    const contested = contestedSessions()
    if (contested.length > 0) {
      return Promise.resolve({
        ok: false,
        error: `检测到多个窗口同时打开着这些会话的画板：${contested.join(', ')}。同一批命令会在两个画板各执行一次，已拒绝执行 —— 请关闭多余的窗口后重试。`,
        results: [],
        objects,
      })
    }
    const id = `c${++seq}`
    return new Promise((resolve) => {
      const settle = (value) => {
        const entry = waiting.get(id)
        if (entry === undefined) return
        waiting.delete(id)
        clearTimeout(entry.timer)
        resolve(value)
      }
      const timer = setTimeout(() => {
        // Drop it from the queue as well. A batch held for another window (see
        // `poll`) would otherwise be delivered after its command was already
        // reported as timed out — the mutation happens, the model has been told it
        // did not, and the construction no longer matches what anyone believes.
        queue = queue.filter((batch) => batch.id !== id)
        const missing = targetSession !== undefined && !paneSessions.has(targetSession)
        settle({
          ok: false,
          error: attached()
          ? missing
            ? `目标会话（${String(targetSession).slice(0, 13)}…）的画板没有打开 —— 请在该会话里打开 GeoGebra 面板后重试`
            : '浏览器没有在超时前回报结果（GeoGebra 可能仍在加载，或该 pane 已被关闭）'
          : '没有连上浏览器：GeoGebra pane 从未打开过',
          results: [],
          objects,
        })
      }, COMMAND_TIMEOUT_MS)
      waiting.set(id, { timer, settle, targetSession })
      queue.push({ id, commands, targetSession, ...extra === undefined ? {} : extra })
    })
  }

  /** Hand the browser everything queued since its last poll. */
  function poll(payload) {
    touch()
    // Which Sessions currently have a GeoGebra pane alive. The browser knows; the
    // host needs it to keep this plugin's system-prompt guidance out of Sessions
    // that never opened the pane.
    if (Array.isArray(payload?.sessions)) {
      paneSessions = new Set(payload.sessions.filter((id) => typeof id === 'string' && id !== ''))
    }
    // Record which window claims which session, and prune stale claims. Two
    // live claimants on one session is the double-execution hazard; see
    // contestedSessions and the guard in enqueue.
    if (typeof payload?.window === 'string' && payload.window !== '' && Array.isArray(payload?.sessions)) {
      const at = Date.now()
      for (const id of payload.sessions) {
        if (typeof id !== 'string' || id === '') continue
        let claims = windowClaims.get(id)
        if (claims === undefined) {
          claims = new Map()
          windowClaims.set(id, claims)
        }
        claims.set(payload.window, at)
      }
      for (const [id, claims] of windowClaims) {
        for (const [windowId, seen] of claims) {
          if (at - seen >= CLIENT_ALIVE_MS * 2) claims.delete(windowId)
        }
        if (claims.size === 0) windowClaims.delete(id)
      }
    }
    // Hold a batch back only when we are demonstrably the WRONG window for it: some
    // other live window is drawing that Session right now. Handing the whole queue
    // to whoever polls first is what put an addressed batch in the wrong place — it
    // was drained (the owning window never saw it) and the command then died at the
    // timeout with "浏览器没有在超时前回报结果", or ran on a board nobody was looking
    // at.
    //
    // The rule is deliberately "claimed by someone else", not "not claimed by me":
    // before a Session's pane exists — the first `geogebra_open`, precisely — no
    // window can claim it, and a stricter rule would hold that batch forever.
    const claimedByAnother = (sessionId) => {
      const claims = windowClaims.get(sessionId)
      if (claims === undefined) return false
      const now = Date.now()
      for (const [windowId, at] of claims) {
        if (windowId === payload?.window) continue
        if (now - at < CLIENT_ALIVE_MS * 2) return true
      }
      return false
    }
    const deliver = []
    const held = []
    for (const batch of queue) {
      if (batch.targetSession !== undefined && claimedByAnother(batch.targetSession)) held.push(batch)
      else deliver.push(batch)
    }
    queue = held
    // The boot id lets stale pages (pre-restart) reload themselves instead of
    // turning into zombie pollers against a bridge whose state they never saw.
    return { commands: deliver, boot: bootId }
  }

  /** Diagnostics from the browser: a render loop must not fill the disk. */
  function diag(payload) {
    return noteDiag(payload)
  }

  /** Take one batch's outcome, plus the construction it left behind. */
  function report(payload) {
    touch()
    // Bounded, because this mirror is rewritten on every batch: an applet that
    // reports a pathological construction must not grow host memory without limit.
    if (Array.isArray(payload?.objects)) objects = payload.objects.slice(0, MAX_OBJECTS)
    if (Array.isArray(payload?.persist)) persist = payload.persist
    if (typeof payload?.session === 'string' && payload.session !== '') lastSession = payload.session
    if (payload?.onScreen !== undefined) lastOnScreen = payload.onScreen
    const id = payload?.id
    if (id !== undefined) {
      const entry = waiting.get(id)
      if (entry !== undefined) {
        if (entry.targetSession !== undefined) lastTarget = entry.targetSession
        entry.settle({
          ok: payload?.error === undefined || payload.error === null,
          error: payload?.error ?? undefined,
          results: Array.isArray(payload?.results) ? payload.results : [],
          objects,
          ...entry.targetSession === undefined ? {} : { targetSession: entry.targetSession },
          ...payload?.view === undefined ? {} : { view: payload.view },
          ...payload?.export === undefined ? {} : { export: payload.export },
          ...payload?.capture === undefined ? {} : { capture: payload.capture },
          ...payload?.verify === undefined ? {} : { verify: payload.verify },
          ...payload?.open === undefined ? {} : { open: payload.open },
        })
      }
    }
    return { ok: true }
  }

  /** Record edits the browser attributes to the user. */
  function noteChanges(list) {
    touch()
    if (Array.isArray(list)) {
      for (const change of list) {
        if (change === null || typeof change !== 'object') continue
        changes.push({ ...change, at: Date.now(), seq: ++changeSeq })
      }
    }
    if (changes.length > MAX_CHANGES) changes = changes.slice(-MAX_CHANGES)
    return { ok: true, count: changes.length }
  }

  /**
   * Save the construction for one Session.
   *
   * The applet lives inside the pane, so the pane's lifetime bounds the drawing's
   * — closing its tab tears the applet down. Keeping the XML here outlives the
   * pane: closing and reopening restores the drawing, and so does a page reload,
   * for as long as this host process lives.
   */
  function saveConstruction(key, xml, perspective) {
    if (typeof xml !== 'string' || xml === '') return { ok: false, reason: '空状态' }
    if (xml.length > MAX_CONSTRUCTION_BYTES) {
      return { ok: false, reason: `状态过大（${Math.round(xml.length / 1024)}KB > ${Math.round(MAX_CONSTRUCTION_BYTES / 1024)}KB），未保存` }
    }
    const previous = constructions.get(key)
    // Re-insert to refresh its place in the eviction order.
    constructions.delete(key)
    constructions.set(key, {
      xml,
      perspective: typeof perspective === 'string' && perspective !== ''
        ? perspective
        : previous?.perspective ?? null,
      at: Date.now(),
    })
    while (constructions.size > MAX_CONSTRUCTIONS) {
      const oldest = constructions.keys().next().value
      constructions.delete(oldest)
    }
    return { ok: true, bytes: xml.length, sessions: constructions.size }
  }

  /** The saved construction for one Session, or null. */
  function construction(key) {
    return constructions.get(key) ?? null
  }

  /**
   * Drop a Session's saved construction.
   *
   * Needed because an empty applet is deliberately never saved — that rule stops a
   * closed pane from erasing a good drawing, but it also means "the user cleared
   * everything" would otherwise be undone the next time the pane opened.
   */
  function forgetConstruction(key) {
    return { ok: true, forgotten: constructions.delete(key) }
  }

  return {
    enqueue,
    contestedSessions,
    poll,
    report,
    noteChanges,
    diag,
    attached,
    saveConstruction,
    construction,
    forgetConstruction,
    getObjects: () => objects,
    getPersist: () => persist,
    getSession: () => lastSession,
    getOnScreen: () => lastOnScreen,
    getLastTarget: () => lastTarget,
    /**
     * Refresh the browser mirror from a remote-path report.
     *
     * The poll path mirrors through `report`; the Typert path returns values
     * straight to the tool, so without this the read-only tools (and the
     * verify preflight's known-object set) would read a stale mirror — the
     * anti-tautology guard would silently go blind in remote mode.
     */
    noteMirror: (nextObjects, session, onScreen, nextPersist) => {
      if (Array.isArray(nextObjects)) objects = nextObjects
      if (typeof session === 'string' && session !== '') lastSession = session
      if (onScreen !== undefined) lastOnScreen = onScreen
      if (Array.isArray(nextPersist)) persist = nextPersist
    },
    getPaneSessions: () => [...paneSessions],
    /**
     * Whether this Session has a GeoGebra pane open right now.
     *
     * Requires a live browser: if polling stopped, the last report is stale and the
     * host must not keep claiming a pane it can no longer see.
     */
    hasPane: (sessionId) => attached() && paneSessions.has(String(sessionId)),
    /** Whether this Session has a drawing the host is holding. */
    hasConstruction: (sessionId) => constructions.has(String(sessionId)),
    notePrompt: (note) => { promptNote = { ...note, at: Date.now() } },
    getPromptNote: () => promptNote,
    /** Which Sessions the host is holding a drawing for. */
    savedKeys: () => [...constructions.keys()],
    getChanges: () => changes,
    clearChanges: () => { const n = changes.length; changes = []; return n },
  }
}

/**
 * Which Session the last operation acted on, and whether that is the one on screen.
 *
 * A mismatch is the cross-Session bug in its purest form: the command went to a
 * pane the user was not looking at. Printed as a warning rather than two innocent
 * lines, because the two lines look fine on their own.
 */
function describeRouting(bridge) {
  const target = bridge.getSession()
  const onScreen = bridge.getOnScreen()
  const addressed = bridge.getLastTarget()
  if (target === null || target === undefined) return '最近一次操作：尚未执行过'
  if (onScreen === null || onScreen === undefined) {
    return `最近一次操作作用于会话：${target}（屏幕上的会话当时未知）`
  }
  if (String(target) === String(onScreen)) return `最近一次操作作用于会话：${target}（与屏幕一致）`
  // Addressed batches land on the calling session by design, even while the
  // person is looking at another one — that is what keeps both sides coupled.
  if (addressed !== null && String(addressed) === String(target)) {
    return `最近一次操作作用于会话：${target}（按目标会话路由；屏幕上是 ${onScreen}）`
  }
  return `⚠ 串会话：命令打到了 ${target}，但屏幕上是 ${onScreen}`
}

/**
 * Whether the GeoGebra guidance made it into the last assembled system prompt.
 *
 * Worth showing because the failure is silent in both directions: guidance that
 * should be there and is not looks exactly like a model that ignored it.
 */
function describePromptNote(note) {
  if (note === null || note === undefined) {
    return `系统提示词：尚未装配过（guidance ${PROMPT_TEXT.length} 字，仅在开着 pane 的会话里注入）`
  }
  if (note.advised) {
    return note.reason === 'pane'
      ? '系统提示词：已注入 GeoGebra 指引（本会话开着 pane）'
      : '系统提示词：已注入 GeoGebra 指引（本会话有存档的作图，pane 虽关仍在）'
  }
  if (note.sessionId === null) {
    return '系统提示词：未注入 —— 装配上下文里取不到会话 id（失败时宁可不注入）'
  }
  return `系统提示词：未注入 —— 本会话（${note.sessionId}）既没开 pane，也没有存档的作图`
}

/**
 * One persistence event as a line. Persistence fails silently by nature — the
 * drawing is simply not there — so the caller gets to see what it actually did.
 */
function describePersist(entry) {
  const time = new Date(entry.at ?? Date.now()).toLocaleTimeString()
  const what = entry.what === 'save' ? '保存' : '恢复'
  const key = entry.key === undefined ? '' : `  key=${entry.key}`
  if (entry.ok !== true) return `${time}  ${what} 未完成${key}  —— ${entry.reason ?? '未知原因'}`
  if (entry.skipped !== undefined) return `${time}  ${what} 跳过${key}  —— ${entry.skipped}`
  const size = entry.bytes === undefined ? '' : `  ${entry.bytes} 字节`
  const count = entry.objects === undefined ? '' : `  ${entry.objects} 个对象`
  return `${time}  ${what} 成功${key}${size}${count}`
}

/** One change record as a line a person (or the model) can read. */
function describeChange(change) {
  const time = new Date(change.at).toLocaleTimeString()
  const name = change.name ?? '(未命名)'
  if (change.kind === 'added') return `${time}  新增 ${name}${change.definition ? `  = ${change.definition}` : ''}`
  if (change.kind === 'removed') return `${time}  删除 ${name}`
  const parts = []
  if (change.from !== undefined && change.from !== change.to) parts.push(`${change.from} → ${change.to}`)
  else if (change.definition) parts.push(change.definition)
  return `${time}  修改 ${name}${parts.length > 0 ? `  ${parts.join('  ')}` : ''}`
}

function describeObjects(objects) {
  if (!Array.isArray(objects) || objects.length === 0) return '当前 GeoGebra 上没有任何对象。'
  return [
    `当前共 ${objects.length} 个对象：`,
    ...objects.map((o) => `- ${o.name}${o.definition ? `  = ${o.definition}` : ''}${o.value ? `   [${o.value}]` : ''}`),
  ].join('\n')
}

// Assembled once per request: cheap enough, and always current.
function snapshot(ctx, ggb, bridge) {
  const pkg = readPackage()
  const sessions = ctx.get('sessions')
  const list = sessions?.list?.getSnapshot?.()
  const byId = list?.byId ?? {}
  const ids = Object.keys(byId)

  const running = ids.filter(id => byId[id]?.running === true).length
  const archived = ids.filter(id => byId[id]?.archived === true).length
  const blanks = ids.filter(id => byId[id]?.blank === true).length

  return {
    plugin: {
      name: pkg.name ?? 'geogebra-dsh',
      version: pkg.version ?? '0.0.0',
      description: pkg.description ?? '',
    },
    host: {
      pid: process.pid,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      uptimeSeconds: Math.round(process.uptime()),
      home: process.env.DSH_HOME ?? null,
      cwd: safeCwd(),
    },
    sessions: {
      total: ids.length,
      running,
      archived,
      blank: blanks,
    },
    geogebra: { ...ggb, attached: bridge.attached() },
    checkedAt: Date.now(),
  }
}

function readPackage() {
  try {
    // This file lives at src/host/, so the manifest is two levels up.
    const here = new URL('../../package.json', import.meta.url)
    return JSON.parse(readFileSync(here, 'utf8'))
  } catch {
    return {}
  }
}

function safeCwd() {
  try { return process.cwd() } catch { return null }
}

/**
 * GeoGebra view presets.
 *
 * The digits are the standard perspectives and the letters are single views, both
 * exactly as the SetPerspective manual page defines them — which the App
 * Parameters reference names as the authority for the `perspective` parameter.
 *
 * Note `probability` is the digit 6 (or the letter `B`): `P` is the *Properties*
 * panel, which is an easy and silent mistake to make.
 *
 * GeoGebra accepts an unknown perspective in silence, so every switch is verified
 * by the browser half, which reports which views are actually on screen.
 */
const VIEW_PRESETS = {
  '2d': { perspective: '1', label: '代数 & 图形（标准 2D）' },
  function: { perspective: '1', label: '代数 & 图形（函数作图）' },
  '3d': { perspective: '5', label: '3D 绘图' },
  geometry: { perspective: '2', label: '几何' },
  spreadsheet: { perspective: '3', label: '表格' },
  cas: { perspective: '4', label: 'CAS' },
  probability: { perspective: '6', label: '概率' },
  graphics: { perspective: 'G', label: '仅绘图区' },
  graphics2: { perspective: 'D', label: '绘图区 2' },
  algebra: { perspective: 'A', label: '仅代数（函数在此输入）' },
  '3d-only': { perspective: 'T', label: '仅 3D 绘图区' },
  construction: { perspective: 'L', label: '作图过程' },
  properties: { perspective: 'P', label: '属性面板' },
}

function describeView(name, preset, answer) {
  const view = answer.view
  const lines = [`已请求视角「${name}」${preset === undefined ? '' : `（${preset.label}）`}`]
  if (view === undefined) {
    lines.push('浏览器没有回报视图状态，无法确认是否切换成功。')
    return lines.join('\n')
  }
  lines.push(`perspective = ${JSON.stringify(view.perspective)}`)
  if (view.error !== undefined) lines.push(`GeoGebra 抛出：${view.error}`)
  if (view.before === null || view.after === null) {
    lines.push('读不到 GeoGebra 的视图 DOM，无法自动确认 —— 请看界面实际是否变化。')
  } else if (view.changed) {
    lines.push(`视图已切换：${view.before || '(无)'} → ${view.after || '(无)'}`)
  } else {
    lines.push(`视图没有变化（仍是 ${view.after || '(无)'}）—— 该 perspective 可能不被这个 build 接受。`)
    lines.push('可以换一个 view 名，或用 perspective 直接传 GeoGebra 的视角字符串。')
  }
  return lines.join('\n')
}

/**
 * The names already in the construction, as the browser last reported them. A
 * user-defined object or function is a legitimate callee the catalog has never
 * heard of, so these count as known.
 */
function knownObjectNames(bridge) {
  return (bridge.getObjects() ?? []).map((object) => object.name).filter(Boolean)
}

/** `geogebra-20261012-183045`, the default export name. */
function timestampName() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `geogebra-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * Turn a requested name into a plain file name.
 *
 * Exports land in the user's filesystem, so separators, traversal and stray
 * extensions are all stripped rather than trusted.
 */
function exportFileName(requested) {
  const raw = typeof requested === 'string' ? requested.trim() : ''
  const fallback = timestampName()
  if (raw === '') return fallback
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '-')
    // No leading dot or dash: `../..` must not become a hidden file, and a
    // leading dash reads as a command-line flag in a shell.
    .replace(/^[.\-\s]+/, '')
    // Trim before stripping the extension, not after: `"foo.ggb "` used to keep its
    // extension, and the caller then appended a second one (`foo.ggb.ggb`).
    .trim()
    .replace(/\.(ggb|xml)$/i, '')
    // Windows strips trailing dots and spaces from names, so a name that is only
    // those would arrive empty; and `CON`/`NUL`/`COM1` cannot be created at all.
    .replace(/[.\s]+$/, '')
    .slice(0, 80)
  const base = cleaned.split('.')[0].toUpperCase()
  const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)
  return cleaned === '' || reserved ? `${fallback}${cleaned === '' ? '' : `-${cleaned}`}` : cleaned
}

/** Where an export goes when the caller names no directory. */
function exportDirectory(requested) {
  if (typeof requested === 'string' && requested.trim() !== '') return resolve(requested.trim())
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'geogebra-dsh', 'exports')
}

/** One unknown name, its nearest catalog matches, and where to read up. */
function describeUnknownCommands(unknown) {
  const lines = []
  for (const entry of unknown) {
    const suggestions = suggestCommand(entry.name, 4)
    lines.push(`✗ ${entry.name} —— 不在 GeoGebra 的 ${COMMAND_COUNT} 个指令里`)
    if (suggestions.length > 0) {
      lines.push(`   最接近：${suggestions.join(' / ')}`)
      lines.push(`   用法：${commandDocUrl(suggestions[0])}`)
    } else {
      lines.push(`   没有相近的指令，指令索引见 ${COMMAND_DOCS_BASE}`)
    }
    lines.push(`   出现在：${entry.lines.join('  |  ')}`)
  }
  return lines.join('\n')
}

/**
 * The Session one prompt assembly belongs to.
 *
 * `assembleContextFor(agent, signal)` puts the Agent (and its scope) into the
 * context, so the Agent's live Session names itself here. Read defensively: a
 * diagnostics assembly has no Agent, and the id has moved between fields across
 * versions.
 */
function promptSessionId(context) {
  const session = context?.agent?.session
  for (const candidate of [session?.id, session?.sessionId, context?.agent?.sessionId]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

/**
 * Contribute the GeoGebra working method — but only where it applies.
 *
 * The section is registered globally, which would otherwise put ~800 characters of
 * GeoGebra guidance into *every* Session's prompt, including ones that never touch
 * a drawing. `text` may be a provider evaluated per assembly, and an empty string
 * drops the section, so the guidance follows the pane instead of the process.
 *
 * The tools stay registered everywhere on purpose: they are how a Session
 * discovers GeoGebra in the first place. This is the follow-up guidance, and it
 * arrives once the pane is actually open.
 *
 * Fails closed: an assembly whose Session cannot be identified gets nothing. The
 * cost of that is a missing hint; the cost of guessing is guidance in the wrong
 * Session.
 */
function registerPrompt(scope, bridge) {
  // `inject` already withholds the callback when the service is absent; this keeps
  // the function total anyway, so its contract does not depend on the caller.
  if (scope?.systemPrompt === undefined) return
  scope.effect(() => scope.systemPrompt.section({
    name: 'geogebra-dsh:guidance',
    order: PROMPT_ORDER,
    text: (context) => {
      const sessionId = promptSessionId(context)
      const pane = sessionId !== undefined && bridge.hasPane(sessionId)
      // A closed pane is not the end of the work: the host still holds the drawing,
      // and the next request about it needs the same guidance. So a Session that has
      // ever produced a construction keeps its guidance even with the pane shut.
      const drawing = sessionId !== undefined && bridge.hasConstruction(sessionId)
      const advised = pane || drawing
      bridge.notePrompt({
        sessionId: sessionId ?? null,
        advised,
        reason: pane ? 'pane' : drawing ? 'drawing' : 'none',
        panes: bridge.getPaneSessions(),
        drawings: bridge.savedKeys(),
      })
      return advised ? PROMPT_TEXT : ''
    },
  }), 'geogebra-dsh: geogebra prompt')
}

/**
 * Register the agent-facing tools. Registered through the registry's own shape
 * (name + output { schema, render } + parameters as JSON Schema) rather than
 * `defineTool`, so the plugin needs no `@deepseek-ai/dsh-tools` import and stays
 * loadable and testable on its own.
 */
/**
 * Route one browser-bound tool call.
 *
 * 'poll' rides the proven HTTP round trip; 'remote' pushes through the
 * per-session broker and leaves the poll loop for persistence mirroring. Both
 * return the same canonical value shape, so tool bodies do not fork.
 */
async function driveBrowser(bridge, routing, exec, toolName, extra = {}) {
  // Address the batch to the calling agent's session: whichever window polls,
  // whichever session is on screen, the work lands on the caller's own board.
  const targetSession = exec?.agent?.id !== undefined ? String(exec.agent.id) : undefined
  if (routing?.transport === 'remote' && routing.broker !== null && routing.opener !== null
    && targetSession !== undefined) {
    try {
      if (toolName === 'geogebra_open') {
        let remoteFailure
        try {
          const opened = await routing.opener.open(targetSession)
          return { ok: true, open: { opened: true, ready: opened.ready ?? true }, objects: [] }
        } catch (error) {
          // Keep the reason. The fallback used to be completely silent, and that is
          // how the opener's own `TypeError: ... delay ... undefined` stayed invisible
          // for as long as it did: every open "worked", just not through this path.
          remoteFailure = String(error?.message ?? error)
        }
        // No connectUi client yet (the v1 client mounts only the canvas channel), or
        // the pane really failed to come up: fall back to the poll bridge, whose open
        // path waits for the board and refuses when the screen shows another session.
        const answer = await bridge.enqueue([], { open: {} }, targetSession)
        if (answer !== null && typeof answer === 'object') answer.remoteOpenError = remoteFailure
        return answer
      }
      const result = await routing.broker.run(targetSession, toolName, extra)
      const value = { ok: true, ...(result && typeof result === 'object' ? result : {}) }
      if (result && typeof result === 'object') {
        bridge.noteMirror(result.objects, result.session, result.onScreen, result.persist)
      }
      return value
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error), results: [], objects: (bridge.getObjects() ?? []) }
    }
  }
  return extra.commands === undefined
    ? bridge.enqueue([], extra, targetSession)
    : bridge.enqueue(extra.commands, {}, targetSession)
}

function registerTools(scope, bridge, attachments, routing) {
  // `attachments` is a getter for the attachment store: the tools run long after
  // registration, and the store may mount between the two.
  const text = (value) => [{ type: 'text', text: String(value) }]
  const output = { schema: { type: 'string' }, render: (_args, value) => text(value) }

  /**
   * Read an `expected` value as the number or boolean it denotes.
   *
   * Models quote numbers constantly — `"expected": "1.4142"` — and a quoted number
   * IS that number. Judging the shape instead of the value turned an honest check
   * into 证据不足, which reads as "the drawing may not satisfy this" when nothing was
   * ever compared. Returns undefined only for shapes that carry no value at all.
   */
  const coerceExpected = (value) => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
    if (typeof value === 'boolean') return value
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    if (trimmed === 'true') return true
    if (trimmed === 'false') return false
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : undefined
  }

  /** Say what was actually received, so a bad shape is fixable from the message. */
  const describeValue = (value) => {
    if (value === null) return 'null'
    if (Array.isArray(value)) return 'array'
    if (typeof value === 'string') return `字符串 "${value}"`
    return typeof value
  }

  const tools = [
    {
      name: 'geogebra_do',
      description: [
        // The working style lives here rather than only in the system-prompt section
        // for a reason: the section only appears once the pane is open, but the very
        // first drawing is exactly the moment this matters. Tool descriptions are
        // always in context, so this is the one surface that reaches a session
        // before it has touched GeoGebra.
        '**先读懂题目，再一次性提交整张图的指令。** 说清要画哪些对象、条件之间是什么关系、题目要求什么结论，',
        '把条件翻译成几何关系（「AB 是直径」就画成以 AB 为直径的圆，而不是凑一组像的坐标），',
        '依赖用顺序表达（先定义点，再画依赖它的对象）。不要一条一条试：每条命令之间都要等 GeoGebra 应用，',
        '逐条提交既慢又容易在中间状态上判断失误。缺关键信息就直接问，别用猜的数字画一张似是而非的图。',
        '',
        '在 DSH 右侧栏的 GeoGebra 上作图或修改。命令语法就是 GeoGebra 输入栏的语法，',
        '例如 "A=(1,2)"、"Circle(A,3)"、"f(x)=x^2"、"SetColor(A, \\"red\\")"。',
        '执行前会先用内置的 GeoGebra 指令表（549 条）校验指令名；发现不存在的指令会**拒绝执行**并给出最接近的名字与文档链接，',
        '因为 GeoGebra 自己对这些错误完全不报错，与其跑一趟拿回一个含糊的结果，不如先挡住。',
        '每条结果带 GeoGebra 自己的判定 [GeoGebra 接受/拒绝] —— 来自 evalCommand 的布尔返回值。',
        '注意它**不是无条件的**：样式类指令（SetColor、SetLineThickness、SetPointSize、SetFilling、ZoomIn 等）',
        'GeoGebra 会返回 false，但改动其实生效了（已用导出的 XML 核实）。所以工具还会比对执行前后的对象快照',
        '（含颜色、线宽、点径、填充），只要确有改动就算成功，并注明「返回值说 false 但图形确实变了」。',
        '错误弹窗已关闭（它会挡住面板），所以失败时看到的是判定而不是 GeoGebra 的错误原文；',
        '真正失败时会说「没有任何效果」—— 那才是语法有问题。',
        '看到 ✗ 就说明写法有问题，改正后**只重发出错的那几条**，不要整批重来。',
        '若 GeoGebra pane 尚未打开，会自动打开（需要屏幕上有一个会话）。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          commands: {
            type: 'array',
            items: { type: 'string' },
            description: 'GeoGebra 命令列表，按顺序执行。',
          },
          allowUnknown: {
            type: 'boolean',
            description: '为 true 时跳过指令名校验直接执行。仅在你确定某个名字是自己定义的对象/函数、而校验误判时才用。',
          },
        },
        required: ['commands'],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        const commands = (Array.isArray(args?.commands) ? args.commands : [])
          .map((c) => String(c ?? '').trim())
          .filter((c) => c !== '')
        if (commands.length === 0) return '没有给出任何命令。'

        // Script execution runs inside the applet and turns text into further
        // command invocations, so a crafted batch could do more than the person
        // asked for. Refused outright; `allowUnknown` does not lift this — the
        // model asking on its own behalf is exactly the threat.
        const risky = riskyCommands(commands.flatMap((line) => extractCommandNames(line)))
        if (risky.length > 0) {
          return [
            '没有执行：这些指令会在画板里执行脚本或动态求值命令，属于注入面，本工具一律拒绝。',
            '',
            `涉及：${[...new Set(risky)].join('、')}`,
            '',
            '想要的效果请直接用静态指令表达（逐条列出真正要执行的命令），而不是让画板替你执行文本。',
          ].join('\n')
        }

        // Refuse before spending a round trip. GeoGebra answers a bad command
        // with silence, so the only honest check is the catalog — and a name that
        // is not in it cannot start working by being sent.
        if (args?.allowUnknown !== true) {
          const { unknown } = validateCommands(commands, knownObjectNames(bridge))
          if (unknown.length > 0) {
            return [
              '没有执行：这些指令名不在 GeoGebra 的指令表里。',
              '',
              describeUnknownCommands(unknown),
              '',
              '改正后重试。若其中某个名字确实是你自己定义的对象或函数，确认它已在作图里，',
              '或用 allowUnknown=true 跳过这项校验。',
            ].join('\n')
          }
          // A name with no near neighbour in the command table is passed through:
          // refusing it would block the user's own objects and functions, and a
          // genuinely wrong name is caught by the per-command verdict below.
        }

        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_do', { commands })
        const lines = []
        if (answer.error !== undefined) lines.push(`执行未完成：${answer.error}`)
        for (const result of answer.results) {
          const created = result.labels ? `  → 创建 ${result.labels}` : ''
          // GeoGebra's own verdict, when the build gave one. Worth showing even on
          // success: it is the only signal that does not depend on side effects.
          const verdict = result.accepted === undefined ? '' : `  [GeoGebra ${result.accepted ? '接受' : '拒绝'}]`
          const plus = result.note === undefined ? '' : `  —— ${result.note}`
          lines.push(`${result.ok === false ? '✗' : '✓'} ${result.command}${created}${verdict}${plus}${result.error ? `  — ${result.error}` : ''}`)
        }
        // Call the failures out on their own line: the model must not read a
        // batch that half-failed as a success.
        const failed = answer.results.filter((r) => r.ok === false)
        if (failed.length > 0) {
          lines.push('', `有 ${failed.length} 条命令没有生效，请检查它们的语法后重试：${failed.map((r) => r.command).join('、')}`)
        }
        lines.push('', describeObjects(answer.objects))
        return lines.join('\n')
      },
    },
    {
      name: 'geogebra_state',
      description: [
        '读取当前 GeoGebra 上的作图内容：每个对象的定义与当前值。会先向浏览器要一次最新快照。',
        '同时会带出「作图状态的保存/恢复」最近发生了什么 —— 关掉面板再打开却看不到图形时，看这一段。',
      ].join(''),
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      async execute(_args, exec) {
        // An empty batch is a snapshot request: the browser reports its objects.
        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_state', {})
        const saved = bridge.savedKeys()
        const pane = bridge.getPaneSessions()
        const persist = [
          '',
          describeRouting(bridge),
          `开着 GeoGebra pane 的会话：${pane.length === 0 ? '（无）' : pane.join(', ')}`,
          describePromptNote(bridge.getPromptNote()),
          `宿主持有的存档：${saved.length === 0 ? '（无）' : saved.join(', ')}`,
          ...bridge.getPersist().map(describePersist),
        ]
        if (answer.error !== undefined && answer.objects.length === 0) {
          return [`读取失败：${answer.error}`, ...persist].join('\n')
        }
        return [describeObjects(answer.objects), ...persist].join('\n')
      },
    },
    {
      name: 'geogebra_open',
      description: [
        '打开并就绪当前会话的 GeoGebra 画板：返回 opened:true, ready:true —— 返回前已等待画板真正就绪（pane 展开且 applet 挂载完成）。',
        '使用：开始作图或读图前显式确保画板可用；重复调用只展开/聚焦，不清空已有作图。',
        '边界：不创建任何对象、不切换其它会话、不返回截图；当前会话不在屏幕上或加载超时时报错。',
        '多窗口：检测到同一会话被多个窗口同时打开时，所有画板命令都会被宿主拒绝 —— 先关闭多余窗口。',
      ].join(''),
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output,
      async execute(_args, exec) {
        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_open', { open: {} })
        const open = answer.open
        if (open?.opened === true) {
          const lines = ['GeoGebra 画板已打开并就绪（opened:true, ready:true）。']
          // A downgrade that says nothing is indistinguishable from success on the
          // path it skipped — say it out loud, once.
          if (answer.remoteOpenError !== undefined) lines.push(`（原生通道这次没用上，已回落到轮询通道：${answer.remoteOpenError}）`)
          const count = (answer.objects ?? []).length
          if (count > 0) lines.push(`当前作图 ${count} 个对象 —— 直接在其上继续，不必重画。`)
          return lines.join('\n')
        }
        return [
          `打开未完成：${open?.error ?? answer.error ?? '未知原因'}`,
          ...answer.remoteOpenError !== undefined ? [`原生通道：${answer.remoteOpenError}`] : [],
          '',
          '确认当前会话在屏幕上、右侧栏可以打开，然后重试。也可以先调 geogebra_state 看存档诊断。',
        ].join('\n')
      },
    },
    {
      name: 'geogebra_screenshot',
      description: [
        '截取当前画板的一帧，作为图片直接返回 —— 用来看图判断视觉效果：图形是否挤在一起、标签是否重叠、视野是否合适。',
        '命令全部 ✓ 不等于视觉验收通过：大改动、样式调整之后建议截一张看。',
        '这是当前帧的像素，不证明数学正确性（数学条件用 geogebra_verify 核验）；截图前可先调好视野。',
        'pane 未打开时会自动打开。个别 build 不支持截图时如实报错，不伪造图片。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          transparent: { type: 'boolean', description: '截图是否透明底，默认 false（白底）。' },
          exportScale: { type: 'number', description: '导出缩放，默认 1。0.25 只够布局粗看。' },
        },
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            ok: { type: 'boolean' },
            error: { type: 'string' },
            image: {
              type: 'object',
              properties: {
                attachment: { type: 'object' },
                width: { type: 'number' },
                height: { type: 'number' },
                bytes: { type: 'number' },
                method: { type: 'string' },
              },
              required: ['attachment', 'width', 'height'],
            },
            objects: { type: 'number' },
          },
          required: ['ok'],
        },
        render: (_args, value) => {
          const image = value?.image
          if (value?.ok === true && image?.attachment !== undefined && image?.attachment !== null) {
            return [
              { type: 'text', text: `画板截图 ${image.width}x${image.height}px（${image.method ?? 'png'}，画板共 ${value.objects ?? 0} 个对象）。图片在下方 —— 先看图再描述或修正。` },
              { type: 'image', attachment: image.attachment },
            ]
          }
          return [{ type: 'text', text: `截图未完成：${value?.error ?? '未知原因'}。画板内容不受影响。` }]
        },
      },
      async execute(args, exec) {
        const transparent = args?.transparent === true
        const scaleRaw = Number(args?.exportScale)
        const exportScale = Number.isFinite(scaleRaw) && scaleRaw > 0 && scaleRaw <= 4 ? scaleRaw : 1
        const store = attachments()
        if (store === null || store === undefined) {
          return { ok: false, error: 'attachments 服务不可用（当前宿主组合没有图片附件存储），截图无法回传' }
        }
        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_screenshot', { capture: { transparent, exportScale } })
        if (answer.error !== undefined) return { ok: false, error: answer.error }
        const capture = answer.capture
        if (!capture || typeof capture.data !== 'string' || capture.data === '') {
          return { ok: false, error: capture?.error ?? '浏览器没有返回图片数据' }
        }
        const bytes = Buffer.from(capture.data, 'base64')
        if (bytes.length === 0) return { ok: false, error: '截图数据解码为空' }
        let ref
        try {
          [ref] = await store.saveImages([{ data: new Uint8Array(bytes), mediaType: 'image/png', name: 'geogebra-canvas.png' }])
        } catch (error) {
          return { ok: false, error: `附件服务拒绝了截图：${error?.message ?? error}` }
        }
        return {
          ok: true,
          image: { attachment: ref, width: ref.width, height: ref.height, bytes: ref.bytes, method: capture.method ?? 'png' },
          objects: (answer.objects ?? []).length,
        }
      },
    },
    {
      name: 'geogebra_verify',
      description: [
        '核验画出的图是否满足条件：把每个条件写成 GeoGebra 表达式（必须引用已有对象），在画板上求值并与期望值对比，返回三态结果。',
        'passed（满足）/ failed（不满足）/ unverified（证据不足：表达式未定义、求值失败、或偏差落在置信带中间 —— unverified 不是通过）。',
        '**期望值必须先算后写**：从题设独立推导，不许照抄上一轮观测或画板现值 —— 拿画板自己的输出当期望值是套套逻辑，永远「通过」却什么都没证明。',
        '纯常量表达式（不引用任何作图对象）会被直接拒判为 unverified。',
        '本工具判定「画出的图满足你声称的条件」，不判定原题解出；无采样扫描，不构成一般性证明。数值容差默认 1e-6（相对）。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          checks: {
            type: 'array',
            description: '条件列表，每条对应题干里的一个已知条件或要求。',
            items: {
              type: 'object',
              properties: {
                label: { type: 'string', description: '这条检查对应题干里的哪个条件（简短）。' },
                expression: { type: 'string', description: 'GeoGebra 表达式，必须引用已有对象，求值为数值或布尔。' },
                expected: { description: '期望值：数值或布尔，从题设独立推导（先算后写）。' },
                tolerance: { type: 'number', description: '相对容差，默认 1e-6。' },
              },
              required: ['expression', 'expected'],
            },
          },
        },
        required: ['checks'],
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            results: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  expression: { type: 'string' },
                  expected: {},
                  actual: {},
                  status: { type: 'string' },
                  note: { type: 'string' },
                },
                required: ['expression', 'status'],
              },
            },
            passed: { type: 'number' },
            failed: { type: 'number' },
            unverified: { type: 'number' },
            objects: { type: 'array', items: { type: 'object' } },
          },
          required: ['results'],
        },
        render: (_args, value) => {
          const results = Array.isArray(value?.results) ? value.results : []
          const mark = { passed: '✓', failed: '✗', unverified: '?' }
          const lines = results.map((r) => {
            const actual = r.actual === undefined || r.actual === null ? '(未得值)' : String(r.actual)
            return `${mark[r.status] ?? '?'} [${r.status}] ${r.label ? `${r.label}：` : ''}${r.expression} → ${actual}（期望 ${String(r.expected)}）${r.note ? `  —— ${r.note}` : ''}`
          })
          if (lines.length === 0) lines.push('（没有可核验的检查项）')
          lines.push('', `通过 ${value?.passed ?? 0} · 不满足 ${value?.failed ?? 0} · 证据不足 ${value?.unverified ?? 0}`)
          if ((value?.failed ?? 0) + (value?.unverified ?? 0) > 0) {
            lines.push('✗ 是画错了要修图；? 是证据不足要补证据 —— 都不要靠改期望值来「通过」。')
          }
          lines.push('', describeObjects(value?.objects))
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      async execute(args, exec) {
        const raw = Array.isArray(args?.checks) ? args.checks : []
        const known = knownObjectNames(bridge)
        const knownSet = new Set(known)
        const results = []
        const forward = []
        for (const [index, item] of raw.entries()) {
          const check = item && typeof item === 'object' ? item : {}
          const label = typeof check.label === 'string' ? check.label : `check ${index + 1}`
          const expression = String(check.expression ?? '').trim()
          const expected = coerceExpected(check.expected)
          if (expected === undefined) {
            results.push({ label, expression, expected: check.expected, status: 'unverified', note: `expected 必须是 number 或 boolean（实际收到 ${describeValue(check.expected)}）` })
            continue
          }
          if (expression === '') {
            results.push({ label, expression, expected, status: 'unverified', note: '缺 expression' })
            continue
          }
          // Anti-tautology: an expression that names none of the drawn objects
          // verifies the model's arithmetic, not the drawing.
          const tokens = expression.match(/[A-Za-z\u0370-\u03ff][A-Za-z0-9_']*/gu) ?? []
          const refers = tokens.some((token) => knownSet.has(token))
          // A pure constant needs no object list to disqualify: it is arithmetic, and
          // checking it proves nothing about the board. This branch used to be skipped
          // whenever the object mirror happened to be empty (`known.length > 0 &&`),
          // so the one case the tool description promises to reject went through.
          if (tokens.length === 0) {
            results.push({ label, expression, expected, status: 'unverified', note: '表达式不含任何标识符（纯常量）—— 它在验证算式，不在验证画出的图' })
            continue
          }
          if (known.length > 0 && !refers) {
            results.push({ label, expression, expected, status: 'unverified', note: '表达式没有引用任何作图对象 —— 疑似套套逻辑：检查应作用在画出的对象上，期望值应从题设推导' })
            continue
          }
          const tolerance = Number(check.tolerance)
          forward.push({
            label,
            expression,
            expected,
            ...Number.isFinite(tolerance) && tolerance > 0 ? { tolerance } : {},
          })
        }
        let executed = []
        let objectsReported = []
        if (forward.length > 0) {
          const answer = await driveBrowser(bridge, routing, exec, 'geogebra_verify', { verify: { checks: forward } })
          objectsReported = Array.isArray(answer.objects) ? answer.objects : (bridge.getObjects() ?? [])
          if (answer.error !== undefined) {
            for (const check of forward) {
              results.push({ label: check.label, expression: check.expression, expected: check.expected, status: 'unverified', note: answer.error })
            }
          } else {
            executed = Array.isArray(answer.verify?.results) ? answer.verify.results : []
          }
        } else {
          objectsReported = bridge.getObjects() ?? []
        }
        const all = [...results, ...executed]
        const count = (status) => all.filter((r) => r.status === status).length
        return { results: all, passed: count('passed'), failed: count('failed'), unverified: count('unverified'), objects: objectsReported }
      },
    },
    {
      name: 'geogebra_changes',
      description: [
        '读取用户在 GeoGebra 上**手动**做的改动（拖动、输入命令、增删对象等），以及这些改动之后的状态。',
        '只报告用户造成的改动，agent 自己通过 geogebra_do 做的改动不会出现在这里。',
        '默认读取后清空，避免重复报告；需要只看不清空时传 clear=false。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          clear: {
            type: 'boolean',
            description: '读取后是否清空记录，默认 true。',
          },
        },
        additionalProperties: false,
      },
      output,
      async execute(args) {
        const entries = bridge.getChanges()
        const clear = args?.clear !== false
        if (entries.length === 0) {
          return bridge.attached()
            ? '用户还没有手动改动过。'
            : '还没有连上浏览器：GeoGebra pane 尚未打开过，因此没有记录到任何改动。'
        }
        const lines = [`用户手动改动 ${entries.length} 处：`, ...entries.map(describeChange)]
        if (clear) {
          bridge.clearChanges()
          lines.push('', '（已清空记录）')
        }
        return lines.join('\n')
      },
    },
    {
      name: 'geogebra_view',
      description: [
        '切换 GeoGebra 的视角：2d / 3d / function / geometry / spreadsheet / cas / probability / graphics / graphics2 / algebra / 3d-only / construction / properties。',
        '用 view 选预设，或用 perspective 直接传视角字符串（会覆盖 view）。字符串语法见 geogebra_params 的 perspective 主题：',
        '并列是横排（"AGS"），斜杠是上下分（"S/G"），括号分组（"S/(GA)"），前缀 +/- 增减单个视图（"+D" 加绘图区 2），',
        '数字 1–6 是标准视角。注意 P 是属性面板，概率是 B 或数字 6。',
        'GeoGebra 对不认识的视角**不报错**，所以本工具会读取切换后实际可见的视图，',
        '并据此判断是否真的切成了；如果回报「视图没有变化」，说明该字符串不被接受，换一个再试。',
        '切换视角不会影响已经画好的对象。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: Object.keys(VIEW_PRESETS),
            description: '预设视角名。function 与 2d 目前都指向「代数 & 图形」。',
          },
          perspective: {
            type: 'string',
            description: 'GeoGebra 视角字符串，例如 "1"、"5"、"G"、"A"、"AG"。给了它就忽略 view。',
          },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        const raw = typeof args?.perspective === 'string' ? args.perspective.trim() : ''
        const name = typeof args?.view === 'string' ? args.view.trim() : ''
        const preset = VIEW_PRESETS[name]
        const perspective = raw !== '' ? raw : preset?.perspective
        if (perspective === undefined) {
          return `请给出 view（${Object.keys(VIEW_PRESETS).join(' / ')}）或 perspective。`
        }

        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_view', { view: { perspective } })
        if (answer.error !== undefined) return `切换视角未完成：${answer.error}`
        const lines = [describeView(raw !== '' ? `perspective=${raw}` : name, raw !== '' ? undefined : preset, answer)]
        const count = (answer.objects ?? []).length
        if (count > 0) lines.push('', `作图内容未受影响（仍 ${count} 个对象）。`)
        return lines.join('\n')
      },
    },
    {
      name: 'geogebra_export',
      description: [
        '把当前 GeoGebra 作图导出成 .ggb 文件（GeoGebra 原生格式，双击即可打开）或 XML，写到磁盘并返回绝对路径。',
        '.ggb 走 getBase64，连带视图与界面设置；XML 只有作图本身，适合再导入或做文本处理。',
        '默认写到 <DSH_HOME>/geogebra-dsh/exports/，可用 dir 指定其它目录；文件名用 name 指定（不含扩展名）。',
        '拿到路径后可以用 present 工具把它作为文件交给用户。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '文件名，不含扩展名。默认 geogebra-<时间戳>。' },
          dir: { type: 'string', description: '写入目录（绝对路径；相对路径按宿主进程的工作目录解析）。默认 <DSH_HOME>/geogebra-dsh/exports。' },
          format: { type: 'string', enum: ['ggb', 'xml'], description: '导出格式，默认 ggb。' },
        },
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        const format = args?.format === 'xml' ? 'xml' : 'ggb'
        const answer = await driveBrowser(bridge, routing, exec, 'geogebra_export', { export: { format } })
        if (answer.error !== undefined) return `导出未完成：${answer.error}`
        const payload = answer.export
        if (payload?.error !== undefined) return `导出失败：${payload.error}`
        const data = payload?.data
        if (typeof data !== 'string' || data === '') return '导出失败：浏览器没有返回内容。'

        const bytes = format === 'ggb' ? Buffer.from(data, 'base64') : Buffer.from(data, 'utf8')
        const directory = exportDirectory(args?.dir)
        const file = join(directory, `${exportFileName(args?.name)}.${format}`)
        try {
          mkdirSync(directory, { recursive: true })
          writeFileSync(file, bytes)
        } catch (error) {
          return `写入失败：${error?.message ?? error}`
        }
        return [
          `已导出：${file}`,
          `  格式：${format}`,
          `  大小：${bytes.length} 字节`,
          `  对象：${(answer.objects ?? []).length} 个`,
          '',
          '可以把上面的路径用 present 工具交给用户，或直接双击用 GeoGebra 打开。',
        ].join('\n')
      },
    },
    {
      name: 'geogebra_check',
      description: [
        '校验 GeoGebra 指令：逐条提取指令名，对照内置的 ' + String(COMMAND_COUNT) + ' 条官方指令表，',
        '报出**不存在**的指令，并给出最接近的名字与官方文档链接。不执行任何东西，纯离线。',
        '写命令前先跑一遍，可以避免 GeoGebra「静默不生效」这种最难查的失败。',
        '注意这是启发式识别：函数定义（f(x)=… 这类）和作图里已有的对象名会被正确跳过。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          commands: {
            type: 'array',
            items: { type: 'string' },
            description: '要校验的 GeoGebra 命令或命令片段。',
          },
          name: {
            type: 'string',
            description: '只查一个指令名：返回它在指令表中的写法与文档链接，不做批量校验。',
          },
        },
        additionalProperties: false,
      },
      output,
      async execute(args) {
        const single = typeof args?.name === 'string' ? args.name.trim() : ''
        if (single !== '' && !Array.isArray(args?.commands)) {
          // Ask both catalogs. Consulting only the command table answered "not one of
          // the 549 commands" for `sqrt`, `abs` and `nCr` — names every drawing uses —
          // and then linked the manual page of a near-miss (`Sort`), which is worse
          // than saying nothing.
          const found = lookupName(single)
          if (found?.kind === 'command') {
            return [
              `✓ ${found.name} 是 GeoGebra 的指令。`,
              '',
              `文档：${commandDocUrl(found.name)}`,
            ].join('\n')
          }
          if (found?.kind === 'function') {
            return [
              `✓ ${found.name} 是 GeoGebra 的内置函数（不是指令，不会出现在指令表里）。`,
              '',
              `文档：${FUNCTION_DOCS_URL}`,
            ].join('\n')
          }
          const suggestions = suggestCommand(single, 6)
          // Point at the name we are suggesting, not at the typo: the typo's own
          // page does not exist, so that URL would be a dead end.
          return [
            `✗ ${single} 不在 GeoGebra 的 ${COMMAND_COUNT} 个指令里，也不是内置函数。`,
            suggestions.length > 0 ? `相近的指令：${suggestions.join(' / ')}` : '没有相近的指令。',
            '',
            suggestions.length > 0
              ? `文档（按最接近的 ${suggestions[0]}）：${commandDocUrl(suggestions[0])}`
              : `全部指令索引：${COMMAND_DOCS_BASE}`,
          ].join('\n')
        }

        const commands = (Array.isArray(args?.commands) ? args.commands : [])
          .map((c) => String(c ?? '').trim())
          .filter((c) => c !== '')
        if (commands.length === 0) return '请给出 commands（要校验的命令）或 name（要查的指令名）。'

        const { lines, unknown, uncertain } = validateCommands(commands, knownObjectNames(bridge))
        const report = lines.map((line) => {
          const names = line.names.length > 0 ? `  [${line.names.join(', ')}]` : '  [无指令调用]'
          const mark = line.unknown.length > 0 ? '✗' : line.uncertain.length > 0 ? '?' : '✓'
          return `${mark} ${line.command}${names}`
        })
        const risky = riskyCommands(lines.flatMap((line) => line.names))
        if (risky.length > 0) {
          report.push('', `⚠ 脚本执行类指令（${[...new Set(risky)].join('、')}）：geogebra_do 会直接拒绝它们 —— 这类指令在画板里执行脚本或动态求值命令，属于注入面。`)
        }
        if (unknown.length > 0) {
          report.push('', `发现 ${unknown.length} 个不存在的指令：`, '', describeUnknownCommands(unknown))
        }
        if (uncertain.length > 0) {
          report.push('', `另有 ${uncertain.length} 个名字不在指令表里，但没有相近的指令 —— 大概是自定义对象，会放行：`,
            '', describeUnknownCommands(uncertain))
        }
        if (unknown.length === 0 && uncertain.length === 0) {
          report.push('', '全部指令名都在指令表里。注意：名字合法不代表参数写法正确 —— 参数错误时 GeoGebra 同样静默不生效。')
        } else if (unknown.length === 0) {
          report.push('', '注意：名字合法不代表参数写法正确 —— 参数错误时 GeoGebra 同样静默不生效。')
        }
        return report.join('\n')
      },
    },
    {
      name: 'geogebra_params',
      description: [
        '查询 GeoGebra App 参数（GGBApplet 的创建参数）与视角语法。离线查表，来自官方 Reference。',
        '参数是**创建 applet 时**生效的，运行期改不了；本工具用来查它们的取值与默认值，以便判断某个设置能不能做、怎么做。',
        '查视角时返回字母与数字两种写法 —— 注意 P 是属性面板，概率是 B（或数字 6），这是最容易记错的一个。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '参数名（如 perspective、showToolBar）。不给则返回全部参数的清单。',
          },
          topic: {
            type: 'string',
            enum: ['parameters', 'perspective', 'all'],
            description: '要查的主题，默认 all。',
          },
        },
        additionalProperties: false,
      },
      output,
      async execute(args) {
        const wanted = typeof args?.name === 'string' ? args.name.trim() : ''
        const topic = typeof args?.topic === 'string' ? args.topic : 'all'

        if (wanted !== '') {
          const key = Object.keys(APP_PARAMETERS).find((name) => name.toLowerCase() === wanted.toLowerCase())
          if (key === undefined) {
            return `没有名为 ${wanted} 的 App 参数。用 geogebra_params 不带 name 可以看到全部清单。`
          }
          const [value, description, since] = APP_PARAMETERS[key]
          return [
            `${key}`,
            `  取值：${value}`,
            `  说明：${description}`,
            since === '' ? '' : `  始于：${since}`,
            '',
            `官方文档：https://geogebra.github.io/docs/reference/en/GeoGebra_App_Parameters/`,
          ].filter((line) => line !== '').join('\n')
        }

        const sections = []
        if (topic === 'parameters' || topic === 'all') {
          sections.push(
            `GeoGebra App 参数（${Object.keys(APP_PARAMETERS).length} 个）—— 创建 applet 时生效：`,
            ...Object.entries(APP_PARAMETERS).map(([name, [value, description]]) => `- ${name}  ${value}  ${description}`),
          )
        }
        if (topic === 'perspective' || topic === 'all') {
          sections.push(
            '',
            '视角语法（perspective 参数 / SetPerspective 指令）：',
            ...PERSPECTIVE_SYNTAX.map((line) => `- ${line}`),
            '',
            '字母：',
            ...Object.entries(VIEW_LETTERS).map(([letter, entry]) => `- ${letter} = ${entry.label}${entry.note ? `（${entry.note}）` : ''}`),
            '',
            '数字（标准视角）：',
            ...Object.entries(STANDARD_PERSPECTIVES).map(([digit, entry]) => `- "${digit}" = ${entry.label}（约等于 "${entry.equivalent}"）`),
          )
        }
        return sections.join('\n')
      },
    },
  ]

  for (const tool of tools) scope.effect(() => scope.tools.register(tool), `geogebra-dsh: tool ${tool.name}`)
}

export function apply(ctx, config = {}) {
  const route = config.route ?? ROUTE
  const ggbDir = config.geogebraDir ?? DEFAULT_GGB_DIR
  const ggbPresent = existsSync(join(ggbDir, GGB_ENTRY))
  const bridge = createBridge()
  // Command transport. 'poll' is the proven HTTP round trip; 'remote' routes
  // tool dispatch through the native Typert Remote (push, real cancellation).
  // The channels coexist by design: the browser keeps its poll loop for
  // persistence and change mirroring either way.
  const routing = {
    transport: config.transport === 'remote' ? 'remote' : 'poll',
    broker: null,
    opener: null,
  }
  // Screenshot returns need the attachment store. It mounts per composition, so
  // the tools read it through this getter at call time instead of capturing a
  // possibly-still-absent reference at registration time.
  let attachmentStore = null

  // The native Remote needs the typert registry; absent there, 'remote'
  // silently degrades to 'poll' instead of refusing to load.
  ctx.inject(['typert'], (scope) => {
    if (scope.typert === undefined || typeof scope.typert.register !== 'function') return
    const broker = new NativeBroker({ timeoutMs: COMMAND_TIMEOUT_MS })
    const opener = new CanvasOpener(broker, COMMAND_TIMEOUT_MS)
    ctx.effect(() => () => {
      broker.dispose()
      opener.dispose()
    }, 'geogebra-dsh: native broker')
    void registerNativeRemote(scope, broker, opener).then(() => {
      routing.broker = broker
      routing.opener = opener
      noteDiag({ event: 'native-remote-registered', detail: { namespace: 'geogebraCanvas' } })
    }).catch((error) => {
      noteDiag({ event: 'native-remote-failed', detail: { message: String(error?.message ?? error) } })
    })
  })

  // Client-side diagnostics, appended one JSON line per event. A slot
  // registration can fail where nothing is visible — the entry is simply not
  // rendered — so "the panel did not appear" has to be answerable from a file.
  // Capped: a render loop must not fill the disk.
  const DIAG_LIMIT = 400
  let diagWrites = 0
  function noteDiag(payload) {
    if (diagWrites >= DIAG_LIMIT) return { writes: diagWrites, capped: true }
    const file = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'geogebra-dsh', 'diag.log')
    // The cap is per process; the file outlives restarts and is only appended to, so
    // it grows by up to DIAG_LIMIT lines per restart forever. One stat per process,
    // on the first write, is enough to start over once it is no longer readable.
    if (diagWrites === 0) {
      try {
        if (statSync(file).size > 1_000_000) writeFileSync(file, '')
      } catch { /* no file yet, or not ours to truncate */ }
    }
    diagWrites += 1
    try {
      mkdirSync(dirname(file), { recursive: true })
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...payload })}\n`)
      return { writes: diagWrites, file }
    } catch (error) {
      return { writes: diagWrites, error: String(error?.message ?? error) }
    }
  }

  const ggb = {
    available: ggbPresent,
    dir: ggbDir,
    embedPath: EMBED_PATH,
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: route,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body = {}
      try { body = await request.json() } catch { /* an empty body asks for the default view */ }
      const endpoint = String(body?.endpoint ?? 'info')
      const payload = body?.payload ?? {}

      // The browser half's channel. `poll`/`report`/`changes` carry the applet
      // exchange, `save-state`/`load-state` the construction that outlives the
      // pane, and `info` stays what the pane reads for its own diagnostics.
      //
      // `diag` exists because a slot registration can fail where no one can see
      // it: the client writes one line per event here, so "the panel did not
      // appear" can be answered from a file instead of from guesswork.
      const answer = endpoint === 'info' ? { ok: true, value: snapshot(ctx, ggb, bridge) }
        : endpoint === 'diag' ? { ok: true, value: noteDiag(payload) }
        : endpoint === 'poll' ? { ok: true, value: bridge.poll(payload) }
        : endpoint === 'report' ? { ok: true, value: bridge.report(payload) }
        : endpoint === 'changes' ? { ok: true, value: bridge.noteChanges(payload?.changes) }
        : endpoint === 'save-state' ? { ok: true, value: bridge.saveConstruction(String(payload?.key ?? ''), payload?.xml, payload?.perspective) }
        : endpoint === 'load-state' ? { ok: true, value: bridge.construction(String(payload?.key ?? '')) }
        : endpoint === 'clear-state' ? { ok: true, value: bridge.forgetConstruction(String(payload?.key ?? '')) }
        : { ok: false, error: { code: 'geogebra-dsh/not-found', message: `Unknown endpoint ${endpoint}` } }

      return new Response(JSON.stringify(answer), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  }), 'geogebra-dsh: api route')

  // Optional activation: the GeoGebra pane needs the Web composition's server,
  // but the facts endpoint and the tools work without it.
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: EMBED_PATH,
      handler: (req, res) => {
        try {
          if (!ggbPresent) { res.writeHead(503).end(`GeoGebra build not found at ${ggbDir}`); return }
          const body = Buffer.from(embedPage(), 'utf8')
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-length': body.length,
            // Never cache the shell that names the applet's codebase.
            'cache-control': 'no-store',
          })
          res.end(req.method === 'HEAD' ? undefined : body)
        } catch (error) {
          res.writeHead(500).end(String(error?.message ?? error))
        }
      },
    }), 'geogebra-dsh: geogebra embed page')

    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: GGB_PREFIX,
      handler: (req, res) => {
        try { serveAsset(ggbDir, req, res) } catch (error) {
          if (!res.headersSent) res.writeHead(500)
          res.end(String(error?.message ?? error))
        }
      },
    }), 'geogebra-dsh: geogebra assets')
  })

  // The agent-facing tools. Optional for the same reason as the routes above.
  ctx.inject(['attachments'], (scope) => {
    attachmentStore = scope.attachments
    // Without this the store survives the plugin's unload and the next activation
    // keeps handing screenshots to a service instance that is already gone.
    return scope.effect(() => () => {
      if (attachmentStore === scope.attachments) attachmentStore = null
    })
  })
  ctx.inject(['tools'], (scope) => registerTools(scope, bridge, () => attachmentStore, routing))

  // How to work with those tools. A tool schema says what a tool does; it cannot
  // say "understand the problem first, then send the whole construction at once" —
  // and without that the model dribbles out one command per round trip.
  ctx.inject(['systemPrompt'], (scope) => registerPrompt(scope, bridge))
}

export default { name, inject, apply }
export { registerPrompt, promptSessionId, PROMPT_TEXT, PROMPT_ORDER, createBridge }

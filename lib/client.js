// geogebra-dsh · browser half
//
// A classic script that hands one factory to `window.__ModuleLoader__`, the shape
// ds-bot's built client.js has. `require` resolves the platform modules the shell
// seeds (react, ...), so those stay external. No bundler is involved.
//
// What it registers:
//   sidebar.panellist      · 'geogebra-dsh'     the icon in the global panel row
//   main                   · 'geogebra-dsh'     an empty seat for that icon (see below)
//   sidebarRightTabs       · tab type        the GeoGebra pane the icon opens
//   sidebar.right.pane.tab · <tab type id>   that pane's body
//
// The GeoGebra pane is a real tab in the shell's right sidebar, not an overlay:
// the column, its tab strip, docking and fullscreen stay the shell's business.
// The applet itself runs inside an iframe served by this plugin's host half (see
// src/host/index.js), so nothing here touches GeoGebra's API directly.
//
// The panel icon is a two-step trick: that row's click belongs to the sidebar
// (`selectPanel(id)`), so the icon is paired with an empty `main` panel and an
// effect bounces the selection straight back, opening the right-hand pane instead.
//
// `id` MUST be the exact npm package name. The module system keys every bundle by
// it, so a mismatch (say the host entry id) leaves the bundle untracked and the
// shell loads it again, which throws "duplicate factory registration".
console.log('[geogebra-dsh] client.js loaded')

window.__ModuleLoader__.load({
  id: 'geogebra-dsh',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef } = React

    // The footer button's slot cell id. Distinct from the tab type id below.
    const PANEL_ID = 'geogebra-dsh'
    // The panel-icon row: the RSS reader sits at 15, so this lands right after it.
    const PANEL_ORDER = 20
    // Tab types are keyed by `id` in a registry that rejects duplicates, and the
    // body slot is dispatched with that same id — the package name keeps both
    // unmistakably ours (ui-sidebar-terminal does the same).
    const TAB_ID = 'geogebra-dsh'
    const TAB_KIND = 'geogebra'
    const INFO_ROUTE = '/api/geogebra-dsh'
    const DEFAULT_EMBED = '/geogebra-dsh-embed'
    const DIAG_DELAY_MS = 9000
    // This page's identity. Every poll carries it; the host uses it to notice
    // two windows claiming the same session's board — the polling bridge is
    // process-global, and two pollers would execute every batch twice
    // (GeoChat's "canvas belongs to another window" guard, bridge edition).
    const PAGE_ID = window.crypto?.randomUUID?.()
      ?? `w-${Date.now()}-${Math.floor(Math.random() * 1e6)}`

    // -- icon -------------------------------------------------------------
    function GeoGebraIcon(props) {
      const size = props?.size ?? 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      },
        h('path', { d: 'M3 20h18' }),
        h('path', { d: 'M3 20V4' }),
        h('path', { d: 'M4 16c3 0 4-9 7-9s3 6 6 6 3-3 3-3' }),
        h('circle', { cx: 11, cy: 7, r: 1.4, fill: 'currentColor', stroke: 'none' }),
      )
    }

    // -- host bridge ------------------------------------------------------
    async function callHost(endpoint) {
      const response = await fetch(INFO_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint }),
      })
      const answer = await response.json()
      if (answer?.ok !== true) throw new Error(answer?.error?.message ?? 'geogebra-dsh: host refused the request')
      return answer.value
    }

    // -- styles -----------------------------------------------------------
    const CSS = `
.ggb-pane { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; }
.ggb-tools { flex: none; display: flex; align-items: center; gap: 6px; padding: 5px 8px; flex-wrap: wrap;
  border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent); }
.ggb-tool { font: inherit; font-size: 11px; padding: 3px 9px; border-radius: 6px; cursor: pointer;
  color: inherit; background: none;
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
.ggb-tool:hover { background: color-mix(in srgb, currentColor 10%, transparent); }
.ggb-danger { color: #c0392b; border-color: #c0392b; }
.ggb-sep { width: 1px; align-self: stretch; margin: 0 2px;
  background: color-mix(in srgb, currentColor 15%, transparent); }
.ggb-spacer { flex: 1 1 auto; }
.ggb-file { display: none; }
.ggb-frame { flex: 1; min-height: 0; width: 100%; border: 0; background: #fff; display: block; }
.ggb-note { display: flex; flex-direction: column; align-items: center; justify-content: center;
  flex: 1; gap: 8px; padding: 24px; text-align: center; font-size: 13px; opacity: .75; }
.ggb-note code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px;
  overflow-wrap: anywhere; opacity: .8; }
.ggb-diag { flex: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px; line-height: 1.5; padding: 8px 12px; overflow-wrap: anywhere;
  border-top: 1px solid color-mix(in srgb, currentColor 12%, transparent);
  background: color-mix(in srgb, #f59e0b 14%, transparent); }
`

    // The docked board (shell.overlay overlay pinning the board beside the
    // Conversation) was retired with the DSH 0.2.2 panel-semantics change: its
    // slot stopped handing the body a session id, which left the board's applet
    // unreachable by the bridge (diag `sid: null`). The right-sidebar pane is
    // the single surface now; the retired code lives in git history
    // (bb9fca0 and earlier) should it ever be revived.

    function installStyles(text, key) {
      const style = document.createElement('style')
      style.dataset.sideJump = key
      style.textContent = text
      document.head.appendChild(style)
      return style
    }

    // -- blank-frame diagnostics ------------------------------------------
    // The embed page is same-origin, so when the pane comes up empty this reads
    // the frame's own document and reports what it found. A white rectangle says
    // nothing; this says where GeoGebra stopped.
    function inspectFrame(frame) {
      if (!frame) return '未找到 iframe 元素'
      let doc
      try { doc = frame.contentDocument } catch (error) { return `无法访问 iframe 文档（跨源？）: ${error.message}` }
      if (!doc) return 'iframe 尚未加载（contentDocument 为空）'
      const out = []
      out.push(`title=${JSON.stringify(doc.title || '')}`)
      const status = doc.getElementById('status')
      if (status) {
        out.push(`提示=${JSON.stringify((status.textContent || '').trim().slice(0, 120))}`)
        out.push(`提示隐藏=${status.hidden === true}`)
      } else {
        out.push('提示元素=缺失')
      }
      const view = (() => { try { return doc.defaultView } catch { return null } })()
      out.push(`deployggb=${view && view.GGBApplet ? '已加载' : '未加载'}`)
      out.push(`ggbApplet=${view && view.ggbApplet ? '就绪' : '未就绪'}`)
      const inner = doc.querySelector('#applet iframe')
      // Absent is the NORMAL case in current builds: deployGGB renders the applet
      // straight into the page, so `ggbApplet` on the window is the real proof the
      // board is up. Worded so a healthy board is not reported as a missing piece.
      out.push(inner ? 'applet-iframe=已创建' : 'applet-iframe=无（当前版本页内直渲，非故障）')
      if (inner) {
        let idoc = null
        try { idoc = inner.contentDocument } catch (error) { out.push(`applet文档不可读: ${error.message}`) }
        if (idoc && idoc.body) out.push(`applet-body长度=${idoc.body.innerHTML.length}`)
      }
      return out.join(' | ')
    }

    /**
     * The pane's view buttons.
     *
     * Same three perspectives the reference front end works in, and the same ids
     * the SetPerspective page documents: 1 = Algebra & Graphics (where functions
     * are entered), 2 = Geometry, 5 = 3D Graphics.
     */
    const PANE_VIEWS = [
      { id: '2d', label: '2D', perspective: '2', title: '切换到 2D 平面几何' },
      { id: '3d', label: '3D', perspective: '5', title: '切换到 3D 立体几何' },
      { id: 'function', label: '函数', perspective: '1', title: '切换到函数视图（代数 & 图形）' },
    ]

    // -- the pane body ----------------------------------------------------
    // Mounted by the right sidebar for every tab of our kind. The iframe is
    // mounted with it, so GeoGebra boots when the tab opens and is torn down when
    // the tab closes or is hidden (`keepMounted` is left false).
    // `sessionId` comes from the slot's `inject` function; it names the Session
    // this tab belongs to, which is how the bridge finds the right applet.
    function GeogebraTab(props) {
      const [info, setInfo] = useState(null)
      const [diag, setDiag] = useState(null)
      const [confirmClear, setConfirmClear] = useState(false)
      const frameRef = useRef(null)
      const fileRef = useRef(null)

      /** The applet behind this pane's own iframe. */
      const appletNow = () => {
        try { return frameRef.current?.contentWindow?.ggbApplet ?? null } catch { return null }
      }

      useEffect(() => {
        let live = true
        callHost('info')
          .then((value) => { if (live) setInfo(value) })
          .catch(() => { if (live) setInfo({ geogebra: { available: true, embedPath: DEFAULT_EMBED } }) })
        return () => { live = false }
      }, [])

      useEffect(() => {
        // Explain a BLANK board — and only a blank one. This used to run
        // unconditionally: nine seconds after mount it recorded a snapshot and the
        // line stayed under the board forever, so a perfectly healthy pane carried
        // what looked like a fault report (`applet-iframe=未创建` reads as an error
        // but is just how current builds render). A cold start is also slow — the
        // remote opener missed its own deadline here — so one look at 9s would
        // blame the board for being young. Re-check a few times before speaking.
        let cancelled = false
        const timers = []
        const probe = (attempt) => {
          timers.push(setTimeout(() => {
            if (cancelled) return
            if (appletNow() !== null) {
              // Up. Say nothing: the pane is just GeoGebra.
              setDiag('')
              return
            }
            if (attempt < 3) {
              probe(attempt + 1)
              return
            }
            setDiag(inspectFrame(frameRef.current))
          }, DIAG_DELAY_MS))
        }
        probe(0)
        return () => {
          cancelled = true
          for (const timer of timers) clearTimeout(timer)
        }
      }, [])

      // Publish the frame so the bridge (which lives outside React) can reach the
      // applet one iframe down. Same origin, so `contentWindow.ggbApplet` is ours.
      //
      // Keyed by Session because the pane is kept mounted (see the tab type):
      // several Sessions' panes can be alive at once, each with its own applet,
      // and the bridge must drive the one belonging to the Session on screen.
      useEffect(() => {
        const frame = frameRef.current
        const sessionId = props?.sessionId
        const frames = window.__geogebraFrames ?? (window.__geogebraFrames = new Map())
        // The frame itself remembers its Session. The bridge keys saved drawings by
        // this rather than by asking a service which Session is on screen, because
        // that answer can be missing or differ at the moment a tab closes — and a
        // key mismatch here loses the drawing without a word.
        const owners = window.__geogebraFrameSessions ?? (window.__geogebraFrameSessions = new Map())
        // Every applet alive right now, in mount order. Two seats can hold an
        // applet for the SAME Session at once — the right-hand pane and the docked
        // board — and `frames` holds only one of them per Session, so this set is
        // what lets a survivor take the key back when the winner goes away.
        // Without it, retracting the board would leave the bridge pointing at a
        // torn-down applet while the pane's applet sits there unaddressed.
        const alive = window.__geogebraLiveFrames ?? (window.__geogebraLiveFrames = new Set())
        if (sessionId !== undefined) frames.set(sessionId, frame)
        owners.set(frame, sessionId ?? null)
        alive.add(frame)
        window.__geogebraFrame = frame
        if (sessionId !== undefined && sessionId !== null) ensureNativeConnection(sessionId)
        return () => {
          // Capture before the frame leaves: closing this tab destroys the applet.
          // Hand over *this* frame's applet: by the time a Session switch runs this
          // cleanup, "the applet of the Session on screen" is already the new pane and
          // the drawing that is going away would never be written.
          let leaving = null
          try { leaving = frame.contentWindow?.ggbApplet ?? null } catch { leaving = null }
          void window.__geogebraFlushState?.(leaving)
          if (sessionId !== undefined && sessionId !== null) disposeNativeConnection(sessionId)
          alive.delete(frame)
          owners.delete(frame)
          if (window.__geogebraFrame === frame) delete window.__geogebraFrame
          if (sessionId !== undefined && frames.get(sessionId) === frame) {
            frames.delete(sessionId)
            for (const other of alive) {
              if (owners.get(other) !== sessionId) continue
              frames.set(sessionId, other)
              window.__geogebraFrame = other
              break
            }
          }
        }
      }, [props?.sessionId])

      const ggb = info?.geogebra
      const embedPath = ggb?.embedPath ?? DEFAULT_EMBED
      const missing = ggb !== undefined && ggb.available === false

      // Download straight from the pane: a person wanting the file should not
      // have to ask the agent for it. `getBase64` is the same export the tool uses.
      const download = () => {
        const api = appletNow()
        if (!api) return
        void exportBase64(api).then((data) => {
          if (typeof data !== 'string' || data === '') return
          const link = document.createElement('a')
          link.href = `data:application/vnd.geogebra.file;base64,${data}`
          link.download = `${exportStamp()}.ggb`
          document.body.appendChild(link)
          link.click()
          document.body.removeChild(link)
        })
      }

      const setView = (perspective) => {
        const api = appletNow()
        if (!api) return
        // GeoGebra ignores a perspective it does not know, so there is nothing to
        // report here; the tool path verifies the switch, the button just asks.
        try { api.setPerspective(perspective) } catch { /* leave the view as it was */ }
      }

      // Two steps rather than a `confirm()`: this is destructive, and a modal is
      // exactly what the pane was just freed of.
      const clearAll = () => {
        const api = appletNow()
        if (!api) return
        if (!confirmClear) {
          setConfirmClear(true)
          setTimeout(() => setConfirmClear(false), 3000)
          return
        }
        setConfirmClear(false)
        try { api.newConstruction() } catch { /* nothing to clear */ }
        // The saved drawing has to go with it, or reopening would bring it back.
        // Pass our own applet: the pane knows exactly which one it just cleared.
        void window.__geogebraForgetState?.(api)
      }

      const openFile = (event) => {
        const file = event?.target?.files?.[0]
        // Clear the input so picking the same file twice still fires a change.
        if (event?.target) event.target.value = ''
        if (!file) return
        const reader = new FileReader()
        reader.onload = () => {
          const api = appletNow()
          if (!api) return
          const text = String(reader.result ?? '')
          // readAsDataURL gives `data:...;base64,XXXX`; setBase64 wants the tail.
          const comma = text.indexOf(',')
          const base64 = comma === -1 ? text : text.slice(comma + 1)
          if (base64 === '') return
          try { api.setBase64(base64) } catch (error) { console.warn('[geogebra-dsh] open file', error) }
        }
        reader.readAsDataURL(file)
      }

      return h('div', { className: 'ggb-pane' },
        missing
          ? null
          : h('div', { className: 'ggb-tools' },
            ...PANE_VIEWS.map((view) => h('button', {
              key: view.id,
              type: 'button',
              className: 'ggb-tool',
              onClick: () => setView(view.perspective),
              title: view.title,
            }, view.label)),
            h('span', { className: 'ggb-sep' }),
            h('button', { type: 'button', className: 'ggb-tool', onClick: () => fileRef.current?.click(), title: '打开 .ggb 文件' }, '打开文件'),
            h('input', { ref: fileRef, type: 'file', accept: '.ggb,application/vnd.geogebra.file', className: 'ggb-file', onChange: openFile }),
            h('button', {
              type: 'button',
              className: confirmClear ? 'ggb-tool ggb-danger' : 'ggb-tool',
              onClick: clearAll,
              title: '删除所有元素',
            }, confirmClear ? '确认删除？' : '删除所有元素'),
            h('span', { className: 'ggb-spacer' }),
            h('button', { type: 'button', className: 'ggb-tool', onClick: download, title: '下载 .ggb 文件' }, '⤓ 下载 .ggb'),
          ),
        missing
          ? h('div', { className: 'ggb-note' },
            h('div', null, '未找到本地 GeoGebra 资源。'),
            h('code', null, ggb.dir),
          )
          : h('iframe', { ref: frameRef, className: 'ggb-frame', src: embedPath, title: 'GeoGebra' }),
        // Only present when the frame stayed empty long enough to be worth
        // explaining; normally the pane is just GeoGebra.
        diag ? h('div', { className: 'ggb-diag' }, `诊断（${window.location.origin}）：${diag}`) : null,
      )
    }

    // GeoGebra's own views, as the DOM names them. Read from the applet's
    // document (same origin), so "did the perspective actually change?" has a real
    // answer — `setPerspective` reports nothing and, like `evalCommand`, stays
    // silent about a perspective it does not recognise.
    const VIEW_CLASSES = [
      ['algebra', 'algebraView'],
      ['graphics', 'graphicsView'],
      ['graphics2d', 'euclidianView'],
      ['graphics3d', 'euclidianView3D'],
      ['spreadsheet', 'spreadsheetView'],
      ['cas', 'casView'],
      ['probability', 'probabilityCalculator'],
    ]

    /** Every pane frame currently mounted; with `keepMounted` that can be several. */
    function mountedFrames() {
      const map = window.__geogebraFrames
      if (map !== undefined && map.size > 0) return [...map.values()]
      return window.__geogebraFrame ? [window.__geogebraFrame] : []
    }

    /** The GeoGebra document behind one applet handle, matched by identity. */
    function documentOf(api) {
      for (const frame of mountedFrames()) {
        try {
          const inner = frame.contentDocument?.querySelector('#applet iframe')
          if (inner && inner.contentWindow?.ggbApplet === api) return inner.contentDocument
        } catch { /* a detached or unreadable frame: try the next */ }
      }
      return null
    }

    /**
     * Read the error dialog GeoGebra puts on screen when a command fails.
     *
     * The applet API has no error channel: of its 2120 exported methods, the only
     * two names that touch errors are `setErrorDialogsActive` (a setter) and
     * `getFileLoadingError` (files only). There is no getter for the last error.
     *
     * The dialog is real though, and the applet is same-origin, so it can be read
     * off the DOM. The markup is stable enough to match on: GeoGebra builds every
     * dialog around a `dialogContent` panel and splits the message on newlines into
     * one label per line, so `textContent` reconstructs the message.
     */
    function watchErrors(api) {
      // Never let interception break execution: no observer, no interception.
      try {
        const doc = documentOf(api)
        if (doc?.body === null || doc?.body === undefined) return null
        // Take the constructor from the applet's own window — the observer must
        // belong to the document it watches, not to the DSH page above it.
        const Observer = doc.defaultView?.MutationObserver ?? window.MutationObserver
        if (typeof Observer !== 'function') return null

        const captured = []
        const observer = new Observer((records) => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node?.nodeType !== 1) continue
              const panel = node.classList?.contains('dialogContent')
                ? node
                : node.querySelector?.('.dialogContent')
              if (panel === null || panel === undefined) continue
              const text = String(panel.textContent ?? '').trim()
              if (text === '') continue
              captured.push(text)
              // Dismiss it. The message is on its way to the caller, and a modal
              // left standing would block the pane for every later command.
              try {
                const button = node.querySelector?.('.gwt-Button') ?? panel.querySelector?.('.gwt-Button')
                button?.click?.()
              } catch { /* an undismissable dialog beats a lost message */ }
            }
          }
        })
        observer.observe(doc.body, { childList: true, subtree: true })
        return { captured, stop: () => observer.disconnect() }
      } catch (error) {
        console.warn('[geogebra-dsh] error watcher unavailable', error)
        return null
      }
    }

    /**
     * Which views are actually on screen, as a sorted list. Null when the applet
     * document cannot be read — the caller must not read that as "no views".
     */
    function viewSignature(api) {
      const doc = documentOf(api)
      if (!doc) return null
      const visible = []
      for (const [label, className] of VIEW_CLASSES) {
        let seen = false
        for (const element of doc.querySelectorAll(`.${className}`)) {
          const box = element.getBoundingClientRect()
          if (box.width > 20 && box.height > 20) { seen = true; break }
        }
        if (seen) visible.push(label)
      }
      return visible.join('+')
    }

    /** `geogebra-20261012-183045`, matching the host tool's default name. */
    function exportStamp() {
      const now = new Date()
      const pad = (value) => String(value).padStart(2, '0')
      return `geogebra-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
        + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    }

    /**
     * The whole applet as a `.ggb`, base64-encoded.
     *
     * `getBase64` has several shapes; the two-argument one returns synchronously
     * (`b === false` / `b === true` take the sync branch, only a function argument
     * goes through the callback). `true` is the variant the reference project
     * downloads — it carries the views as well as the construction — so that is
     * tried first, and the callback form stays as a fallback for other builds.
     */
    async function exportBase64(api) {
      const attempts = [
        () => api.getBase64(undefined, true),
        () => api.getBase64(),
        () => api.getBase64(undefined, false),
      ]
      for (const attempt of attempts) {
        try {
          const value = attempt()
          if (typeof value === 'string' && value.length > 0) return value
        } catch { /* this build does not answer that way */ }
      }
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), EXPORT_TIMEOUT_MS)
        try {
          api.getBase64((data) => {
            clearTimeout(timer)
            resolve(typeof data === 'string' && data.length > 0 ? data : null)
          })
        } catch {
          clearTimeout(timer)
          resolve(null)
        }
      })
    }

    // -- the applet bridge -------------------------------------------------
    // The agent reaches GeoGebra through the host: a tool queues commands, this
    // half polls for them, runs them on the applet, and reports the result. Edits
    // the user makes by hand travel the same way, told apart from the agent's own
    // work by a depth guard held around every command batch.
    const POLL_MS = 1200
    const SETTLE_MS = 500
    // Each command gets its own settle so the per-command diff attributes the
    // change to the right command; the batch-level settle then catches stragglers.
    const PER_COMMAND_SETTLE_MS = 220
    // A perspective change rebuilds view canvases, so it needs longer than a command.
    const VIEW_SETTLE_MS = 900
    // Saving walks the whole construction to XML, so coalesce bursts of edits.
    const SAVE_DEBOUNCE_MS = 900
    // Building a .ggb zips the whole applet; give a slow machine room.
    const EXPORT_TIMEOUT_MS = 20000
    const DETECT_DEBOUNCE_MS = 400
    // How many unattributed hand edits to keep while a POST is failing. Bounded
    // because the retry path must not grow without limit either.
    const MAX_PENDING_CHANGES = 200

    function postHost(endpoint, payload) {
      return fetch(INFO_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ endpoint, payload }),
      }).then((r) => r.json()).catch(() => null)
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function createBridge(opener, currentSessionId) {
      let aiDepth = 0
      let lastJson = ''
      let boundTo = null
      let pendingChanges = []
      let stopping = false
      let pollTimer = null
      let settleTimer = null

      // The applet lives one iframe down; same origin, so it is reachable. With
      // the pane kept mounted, several Sessions' panes can be alive at once, so
      // this resolves the one belonging to the Session on screen — and returns
      // null (rather than another Session's applet) when that Session has none
      // open yet, letting ensureApplet open one.
      function applet() {
        const map = window.__geogebraFrames
        const handle = (frame) => {
          if (!frame) return null
          try { return frame.contentWindow?.ggbApplet ?? null } catch { return null }
        }
        // Before the pane registry exists there is nothing to route by and nothing
        // mounted, so the single-pane fallback is safe.
        if (map === undefined || map.size === 0) return handle(window.__geogebraFrame)

        // With several panes alive (`keepMounted`) the on-screen Session is the only
        // correct key. `mounted` is `undefined` in three documented cases — no Session
        // on screen, its store not yet minted, or before its first open — and the
        // last two are exactly what a Session switch looks like. Picking "some mounted
        // pane" there is how a command lands on the Session the user just left.
        //
        // So no answer means no applet, which makes `ensureApplet` open the right one.
        // The sidebar's own public face refuses the same way rather than writing into
        // a surface nobody is drawing.
        const wanted = currentSessionId?.()
        if (wanted === undefined || wanted === null) return null
        return handle(map.get(wanted))
      }

      // -- construction persistence ---------------------------------------
      // The applet lives inside the pane, so closing the pane's tab tears it down
      // and takes the drawing with it. The host keeps the last XML per Session, so
      // reopening — or reloading the page — restores what was there.
      const restored = new WeakSet()
      /** Applets with a restore in flight, so the same one is not loaded twice. */
      const restoring = new WeakSet()
      let lastPerspective = null
      let saveTimer = null
      /** What persistence did, newest last: the only way a silent failure shows. */
      const persistLog = []
      function notePersist(entry) {
        persistLog.push({ ...entry, at: Date.now() })
        if (persistLog.length > 12) persistLog.shift()
      }

      /**
       * Which Session's drawing this is.
       *
       * Taken from the frame that owns this applet, because the pane knows its own
       * Session for certain. Asking a service "which Session is on screen" can
       * answer differently at save time and at restore time, and that mismatch
       * costs the drawing silently — which is exactly the bug this replaced.
       */
      const stateKeyFor = (api) => {
        const owners = window.__geogebraFrameSessions
        if (owners !== undefined) {
          for (const frame of mountedFrames()) {
            try {
              if (frame.contentWindow?.ggbApplet === api) {
                const owner = owners.get(frame)
                if (owner !== undefined && owner !== null) return String(owner)
                break
              }
            } catch { /* a detached frame: keep looking */ }
          }
        }
        const wanted = currentSessionId?.()
        return wanted === undefined || wanted === null ? 'global' : String(wanted)
      }

      function captureState(api) {
        try {
          const xml = api.getXML?.()
          return typeof xml === 'string' && xml.length > 0 ? xml : null
        } catch { return null }
      }

      function scheduleSave() {
        clearTimeout(saveTimer)
        saveTimer = setTimeout(() => { void saveNow() }, SAVE_DEBOUNCE_MS)
      }

      /**
       * Write the construction now. Also the pane's last act before it unmounts.
       *
       * `explicit` is the caller's own applet. The unmount path passes it because by
       * then "the applet of the Session on screen" may already be a different pane —
       * or none at all — and saving the wrong one is silently wrong: the drawing that
       * is going away is exactly the one that needs writing.
       */
      async function saveNow(explicit) {
        clearTimeout(saveTimer)
        const refuse = (reason) => {
          notePersist({ what: 'save', ok: false, reason })
          return { ok: false, reason }
        }
        // `null` must stay "no applet": the unmount path passes null when its frame
        // is already torn down, and falling back to `applet()` there would save a
        // *different* pane's drawing under this Session's key.
        const api = explicit === undefined ? applet() : explicit
        if (api === null || api === undefined) return refuse('没有 applet')
        const xml = captureState(api)
        if (xml === null) return refuse('没有可保存的作画')
        // A drawing that is only a view change still has objects; nothing to say
        // about an empty one, and saving it would erase a good earlier state.
        let count = 0
        try { count = api.getObjectNumber() || 0 } catch { count = 0 }
        if (count === 0) return refuse('作图是空的，保留上一次的状态')
        const key = stateKeyFor(api)
        const answer = await postHost('save-state', { key, xml, perspective: lastPerspective })
        const value = answer?.value
        const ok = value?.ok === true
        notePersist({ what: 'save', key, ok, bytes: xml.length, objects: count, ...ok ? {} : { reason: value?.reason ?? answer?.error?.message ?? '宿主没有接受' } })
        if (!ok) console.warn('[geogebra-dsh] save rejected', key, value ?? answer)
        return { ok, key, value }
      }

      /**
       * Drop this Session's saved drawing.
       *
       * Separate from saving an empty construction, which is refused on purpose:
       * that rule protects a good drawing from a closed pane, so an explicit clear
       * has to say so in its own words.
       */
      async function forget(explicit) {
        clearTimeout(saveTimer)
        // The caller passes its own applet when it has one: the button knows which
        // pane it belongs to, so there is no reason to ask "which is on screen".
        const api = explicit ?? applet()
        if (api === null || api === undefined) return { ok: false, reason: '没有 applet' }
        const key = stateKeyFor(api)
        const answer = await postHost('clear-state', { key })
        const ok = answer?.value?.ok === true
        notePersist({ what: 'forget', key, ok, ...ok ? {} : { reason: '宿主没有接受' } })
        return { ok, key }
      }

      /**
       * Put back what the host remembers, once per applet instance.
       *
       * Only into an empty applet: a live drawing is the truth, and a stale save
       * must never overwrite it.
       */
      async function restoreIfNeeded(api) {
        if (restored.has(api) || restoring.has(api)) return
        // Two separate sets on purpose. `restoring` is the re-entrance guard, and
        // `restored` is the "this decision is final" marker. Marking the decision
        // final before the host had answered meant an unanswered or failed load was
        // never retried — the pane stayed empty until the page was reloaded.
        restoring.add(api)
        try {
          let count = 0
          try { count = api.getObjectNumber() || 0 } catch { count = 0 }
          if (count > 0) {
            restored.add(api)
            notePersist({ what: 'restore', ok: true, skipped: `applet 里已有 ${count} 个对象，不覆盖` })
            return
          }
          const key = stateKeyFor(api)
          const answer = await postHost('load-state', { key })
          const saved = answer?.value
          if (saved === null || saved === undefined) {
            // No host answer at all (`answer === null`) means the endpoint is missing
            // or the host is restarting: leave it unmarked so the next poll retries.
            if (answer !== null) restored.add(api)
            notePersist({ what: 'restore', key, ok: false, reason: answer === null ? '宿主没有响应（端点不存在？需要重启 DSH）' : '宿主里没有这个会话的存档' })
            return
          }
          if (typeof saved.xml !== 'string' || saved.xml === '') {
            restored.add(api)
            notePersist({ what: 'restore', key, ok: false, reason: '存档是空的' })
            return
          }
          aiDepth += 1
          try {
            api.setXML(saved.xml)
            if (typeof saved.perspective === 'string' && saved.perspective !== '') {
              try { api.setPerspective(saved.perspective) } catch { /* the layout may be gone */ }
              lastPerspective = saved.perspective
            }
            await sleep(VIEW_SETTLE_MS)
            // Re-baseline: a restore is not something the user did.
            lastJson = JSON.stringify(snapshotOf(api))
            restored.add(api)
            notePersist({ what: 'restore', key, ok: true, bytes: saved.xml.length, objects: (snapshotOf(api) ?? []).length })
          } catch (error) {
            notePersist({ what: 'restore', key, ok: false, reason: String(error?.message ?? error) })
            console.warn('[geogebra-dsh] restore construction', error)
          } finally {
            aiDepth -= 1
          }
        } finally {
          restoring.delete(api)
        }
      }

      function snapshotOf(api) {
        let count = 0
        try { count = api.getObjectNumber() || 0 } catch { count = 0 }
        const out = []
        for (let index = 0; index < count; index += 1) {
          let name = ''
          try { name = api.getObjectName(index) || '' } catch { name = '' }
          if (!name) continue
          let definition = ''
          let value = ''
          // Not every build exposes both; an absent reader is not a failure.
          try { definition = api.getCommandString(name) || '' } catch { definition = '' }
          try { value = api.getValueString(name) || '' } catch { value = '' }
          // Style lives outside definition/value. `SetColor`, `SetLineThickness`,
          // `SetPointSize` and `SetFilling` change nothing else, so without these
          // a style command that worked leaves the fingerprint identical — and the
          // verdict below would have nothing to fall back on.
          let style = ''
          try {
            style = [
              api.getColor?.(name), api.getLineThickness?.(name),
              api.getPointSize?.(name), api.getFilling?.(name),
            ].join(',')
          } catch { style = '' }
          out.push({ name, definition, value, style })
        }
        return out
      }

      function diff(previous, next) {
        const before = new Map(previous.map((o) => [o.name, o]))
        const after = new Map(next.map((o) => [o.name, o]))
        const changes = []
        for (const [name, object] of after) {
          const old = before.get(name)
          if (old === undefined) changes.push({ kind: 'added', name, definition: object.definition })
          else if (old.definition !== object.definition || old.value !== object.value) {
            changes.push({ kind: 'updated', name, from: old.value, to: object.value, definition: object.definition })
          }
        }
        for (const [name, object] of before) {
          if (!after.has(name)) changes.push({ kind: 'removed', name, definition: object.definition })
        }
        return changes
      }

      async function flushChanges() {
        if (pendingChanges.length === 0) return
        const batch = pendingChanges
        pendingChanges = []
        const answer = await postHost('changes', { changes: batch })
        // Put them back when the host did not take them: the batch was cleared
        // optimistically, so a failed POST used to lose the user's edits silently —
        // exactly the edits the agent is told to look at with `geogebra_changes`.
        if (answer === null || answer?.ok !== true) {
          pendingChanges = [...batch, ...pendingChanges].slice(0, MAX_PENDING_CHANGES)
        }
      }

      /** Compare the construction against the last baseline, attributing the delta to the user. */
      function checkUserChanges() {
        if (stopping || aiDepth > 0) return
        const api = applet()
        if (api === null) return
        let next
        try { next = snapshotOf(api) } catch { return }
        const json = JSON.stringify(next)
        if (json === lastJson) return
        let previous = []
        try { previous = JSON.parse(lastJson || '[]') } catch { previous = [] }
        lastJson = json
        const changes = diff(previous, next)
        if (changes.length === 0) return
        pendingChanges.push(...changes)
        void flushChanges()
        // A hand edit is worth keeping too, not just the agent's work.
        scheduleSave()
      }

      /** Attach the change listeners once, per applet instance. */
      function bind(api) {
        if (boundTo === api) return
        boundTo = api
        // Baseline taken now: anything already drawn is not a "change".
        try { lastJson = JSON.stringify(snapshotOf(api)) } catch { lastJson = '' }
        // Coalesce bursts (a dragged slider fires on every frame).
        const check = () => {
          clearTimeout(settleTimer)
          settleTimer = setTimeout(checkUserChanges, DETECT_DEBOUNCE_MS)
        }
        for (const name of ['registerAddListener', 'registerRemoveListener', 'registerUpdateListener', 'registerClickListener']) {
          try { api[name]?.(check) } catch { /* this build may not offer it */ }
        }
      }

      /**
       * Whether a pane for the on-screen Session is already mounted.
       *
       * Mounted is not the same as ready: the iframe exists from the first render
       * while `ggbApplet` only appears once GeoGebra has booted. `applet()` is null
       * in both cases, and the opener must only run in the second-to-none case.
       */
      function hasFrameForCurrentSession() {
        const map = window.__geogebraFrames
        const wanted = currentSessionId?.()
        // Without a Session id there is no way to attribute a mounted frame to it, so
        // the opener stays the designed recovery — same rule as `applet()`, which
        // refuses to guess in exactly this state. Only a frame we can positively
        // attribute to the Session on screen suppresses the opener.
        if (wanted === undefined || wanted === null) return false
        if (map === undefined || map.size === 0) return window.__geogebraFrame !== undefined
        return map.get(wanted) !== undefined
      }

      /** Reach the applet, opening the pane first if it was never opened.
       *
       * The opener runs EXACTLY ONCE: the shell's openTab toggles an
       * already-open tab, so retrying it every few attempts would close the
       * board ~2s after it boots (observed live as frames[] going empty right
       * after a successful open). The opener is the apply-scope reveal()
       * closure — it records its own failures in __geogebraOpenError, which
       * the open tool surfaces; this loop only waits.
       */
      async function ensureApplet() {
        const now = applet()
        if (now !== null) return now
        const deadline = Date.now() + 30000
        let opened = false
        while (!stopping && Date.now() < deadline) {
          // Only ask for the pane when none is mounted. Calling the opener while the
          // frame is up but still booting toggles that tab shut — and it takes the
          // board with it just as it was coming up.
          if (!opened && !hasFrameForCurrentSession()) {
            delete window.__geogebraOpenError
            opener()
            opened = true
          }
          await sleep(400)
          const api = applet()
          if (api !== null) return api
        }
        return null
      }

      /**
       * Run one batch with the depth guard held, then re-baseline.
       *
       * GeoGebra's `evalCommand` does NOT throw on a bad command — it quietly
       * leaves the construction alone. Success is judged from three signals: the
       * error dialog GeoGebra puts on screen (see `watchErrors`), the labels
       * `evalCommandGetLabels` reports, and whether the construction changed.
       */
      async function runBatch(batch, api) {
        aiDepth += 1
        const watcher = watchErrors(api)
        try {
          const results = []
          // `evalCommand` returns whether evaluation succeeded — the manual says so
          // and the build agrees (`return eSl(...)`, and `eSl` returns `e != null`).
          // `evalCommandGetLabels` returns the labels *instead* and drops that
          // verdict, so the boolean is preferred and labels come from the diff.
          const canJudge = typeof api.evalCommand === 'function'
          const canReadLabels = typeof api.evalCommandGetLabels === 'function'
          let previous = snapshotOf(api)
          for (const command of batch.commands ?? []) {
            const text = String(command)
            const before = JSON.stringify(previous)
            const seen = watcher?.captured.length ?? 0
            let labels = ''
            let verdict = null
            let threw = null
            try {
              if (canJudge) {
                const outcome = api.evalCommand(text)
                // Only a real boolean is a verdict. A build that returns nothing
                // tells us nothing — reading `undefined` as "refused" would fail
                // every single command.
                verdict = typeof outcome === 'boolean' ? outcome : null
              } else if (canReadLabels) {
                labels = String(api.evalCommandGetLabels(text) ?? '')
              } else {
                threw = '这个 build 既没有 evalCommand 也没有 evalCommandGetLabels，无法执行'
              }
            } catch (error) {
              threw = String(error?.message ?? error)
            }
            // Give GeoGebra a beat to apply, so the diff below sees this command.
            await sleep(PER_COMMAND_SETTLE_MS)
            const next = snapshotOf(api)
            const changed = JSON.stringify(next) !== before
            // Labels are the objects that appeared — the same thing
            // `evalCommandGetLabels` would have named, and free from the diff.
            const appeared = next
              .filter((object) => !previous.some((was) => was.name === object.name))
              .map((object) => object.name)
              .join(',')
            const created = labels.trim() !== '' ? labels.trim() : appeared
            // A dialog raised while this command ran is GeoGebra saying why it
            // refused — a direct signal, better than inferring from side effects.
            const dialogs = watcher === null ? [] : watcher.captured.slice(seen)
            const said = dialogs.join(' / ')
            // `verdict === true` is authoritative. `verdict === false` is NOT: for
            // the style/scripting commands GeoGebra returns false even when the
            // command applied. Verified against the exported XML — after
            // `SetColor(c,"red")` and `SetLineThickness(c,13)` were both reported
            // false, the XML showed objColor r=255 g=0 b=0 and thickness="13".
            // So a false verdict only stands when nothing actually moved.
            const changedSomething = created !== '' || changed
            const effective = threw === null && dialogs.length === 0
              && (verdict === true || changedSomething)
            // The boolean disagreeing with the observed effect is worth saying out
            // loud: it is the difference between "your command is wrong" and "the
            // style applied, GeoGebra just does not report success for it".
            const disagree = verdict === false && changedSomething
            results.push({
              command: text,
              ok: effective,
              ...created !== '' ? { labels: created } : {},
              ...verdict === null ? {} : { accepted: verdict },
              ...disagree ? { note: 'GeoGebra 的返回值为 false，但图形确实变了 —— 样式类指令不返回成功' } : {},
              ...dialogs.length > 0 ? { geogebraError: said } : {},
              ...threw !== null ? { error: threw }
                : effective ? {}
                : dialogs.length > 0 ? { error: `GeoGebra 报错：${said}` }
                : verdict === false ? { error: 'GeoGebra 判定这条命令无效（evalCommand 返回 false）' }
                : { error: '没有任何效果：没有创建对象，也没有改动现有对象（命令语法可能有误）' },
            })
            previous = next
          }
          // GeoGebra keeps applying after the last command too; baseline after it.
          await sleep(SETTLE_MS)
          const objects = snapshotOf(api)
          lastJson = JSON.stringify(objects)
          // Keep the agent's work across a pane close, like the user's own edits.
          scheduleSave()
          // Carried with every report so `geogebra_state` can show what
          // persistence has been doing — a silent failure here is invisible.
          return {
            id: batch.id,
            results,
            objects,
            persist: persistLog.slice(-6),
            // `session` is the Session this applet belongs to; `onScreen` is what the
            // sidebar says is on screen. They must agree — showing both is how a
            // routing mistake stops being invisible.
            session: stateKeyFor(api),
            onScreen: currentSessionId?.() ?? null,
          }
        } finally {
          watcher?.stop()
          aiDepth -= 1
        }
      }

      /**
       * Switch the perspective. Verified the same way commands are: GeoGebra
       * accepts an unknown perspective in silence, so success is judged by
       * whether the set of visible views actually changed.
       */
      async function runView(batch, api) {
        aiDepth += 1
        try {
          const perspective = String(batch.view?.perspective ?? '')
          const before = viewSignature(api)
          let threw = null
          try { api.setPerspective(perspective) } catch (error) { threw = String(error?.message ?? error) }
          // Switching views re-lays-out and rebuilds the 3D canvas; give it room.
          await sleep(VIEW_SETTLE_MS)
          const after = viewSignature(api)
          // Remember it only when it actually took, so a restore replays a layout
          // that worked rather than one GeoGebra ignored.
          if (before !== null && after !== null && before !== after) {
            lastPerspective = perspective
            scheduleSave()
          }
          const objects = snapshotOf(api)
          lastJson = JSON.stringify(objects)
          return {
            id: batch.id,
            results: [],
            objects,
            session: stateKeyFor(api),
            view: {
              perspective,
              before,
              after,
              // Null on either side means the applet document was unreadable, not
              // that nothing changed.
              changed: before !== null && after !== null && before !== after,
              ...threw !== null ? { error: threw } : {},
            },
          }
        } finally {
          aiDepth -= 1
        }
      }

      /** Hand the applet's bytes back to the host, which writes the file. */
      async function runExport(batch, api) {
        aiDepth += 1
        try {
          const format = batch.export?.format === 'xml' ? 'xml' : 'ggb'
          const objects = snapshotOf(api)
          let data = null
          let error
          if (format === 'xml') {
            try { data = api.getXML?.() ?? null } catch (cause) { error = String(cause?.message ?? cause) }
          } else {
            data = await exportBase64(api)
          }
          if (typeof data !== 'string' || data === '') {
            error = error ?? `GeoGebra 没有返回 ${format.toUpperCase()} 内容（该 build 可能不支持导出）`
          }
          return { id: batch.id, results: [], objects, session: stateKeyFor(api), export: { format, data, ...error === undefined ? {} : { error } } }
        } finally {
          aiDepth -= 1
        }
      }

      // -- screenshot ------------------------------------------------------
      // The model judges visuals from pixels, so capture is a first-class batch
      // kind, not an afterthought. Attempts in order, honestly labelled:
      //   1. getPNGBase64 — this vendor build's export API (5.2.888.1 exposes
      //      (exportScale, transparent, dpi, copyToClipboard, toGraphics) and
      //      returns bare base64 synchronously; getPNG does not exist here).
      //   2. getPNG — the callback-shaped API on other builds.
      //   3. canvas composite — every canvas in the applet document, modal-size
      //      group only, composited in DOM order (container class names move
      //      between builds — this one styles .EuclidianPanel — so no class is
      //      trusted).
      // Then a truthful "unsupported" — no fake image.
      const CAPTURE_TIMEOUT_MS = 5000

      function plausibleImage(value) {
        return typeof value === 'string' && value.length > 256
      }

      function stripDataUrl(data) {
        const comma = data.indexOf(',')
        return data.startsWith('data:image') && comma !== -1 ? data.slice(comma + 1) : data
      }

      /**
       * getPNGBase64 returns bare base64 synchronously. Call shapes differ
       * across versions (dpi is optional on newer ones), so the explicit-dpi
       * form is tried first and the shorter ones follow.
       */
      function capturePngBase64(api, scale, transparent) {
        if (typeof api.getPNGBase64 !== 'function') return null
        const attempts = [
          () => api.getPNGBase64(scale, transparent, 72, false, false),
          () => api.getPNGBase64(scale, transparent, 96, false, false),
          () => api.getPNGBase64(scale, transparent),
          () => api.getPNGBase64(1, false),
        ]
        for (const attempt of attempts) {
          try {
            const value = attempt()
            if (plausibleImage(value)) return value
          } catch { /* this shape is not accepted: try the next */ }
        }
        return null
      }

      /** getPNG's shapes vary by build; wait for the callback, accept a direct string. */
      function capturePngCallback(api, scale, transparent) {
        return new Promise((resolve) => {
          if (typeof api.getPNG !== 'function') return resolve(null)
          let settled = false
          const done = (value) => {
            if (settled) return
            settled = true
            resolve(typeof value === 'string' && value.length > 0 ? value : null)
          }
          const timer = setTimeout(() => done(null), CAPTURE_TIMEOUT_MS)
          try {
            const outcome = api.getPNG((data) => {
              clearTimeout(timer)
              done(data)
            }, scale, transparent)
            // Some builds return the data URL synchronously instead.
            if (typeof outcome === 'string' && outcome.startsWith('data:image')) {
              clearTimeout(timer)
              done(outcome)
            }
          } catch {
            clearTimeout(timer)
            done(null)
          }
        })
      }

      /**
       * Composite the drawing view's canvases into one PNG.
       *
       * GeoGebra layers drawing, labels and decorations on separate <canvas>
       * elements that paint in DOM order and share the view's box. The
       * container class names have moved between builds, so the fallback
       * trusts no class: every canvas in the applet document, the modal-size
       * group only, composited onto one offscreen canvas — same origin,
       * painted by JS, so toDataURL stays clean.
       */
      function compositeViewCanvas(api, transparent) {
        const doc = documentOf(api)
        if (!doc) return null
        const all = [...doc.querySelectorAll('canvas')].filter((c) => c.width > 40 && c.height > 40)
        if (all.length === 0) return null
        const width = Math.max(...all.map((c) => c.width))
        const height = Math.max(...all.map((c) => c.height))
        // Only layers that span the full view composite here; smaller canvases
        // (minimap, color swatches) would land on the wrong spot.
        const layers = all.filter((c) => c.width === width && c.height === height)
        const out = doc.createElement('canvas')
        out.width = width
        out.height = height
        const ctx = out.getContext('2d')
        if (!ctx) return null
        if (transparent !== true) {
          ctx.fillStyle = '#ffffff'
          ctx.fillRect(0, 0, width, height)
        }
        for (const layer of layers) {
          try { ctx.drawImage(layer, 0, 0) } catch { /* one unreadable layer: keep the rest */ }
        }
        try { return out.toDataURL('image/png') } catch { return null }
      }

      async function runCapture(batch, api) {
        aiDepth += 1
        try {
          const transparent = batch.capture?.transparent === true
          const scaleRaw = Number(batch.capture?.exportScale)
          const exportScale = Number.isFinite(scaleRaw) && scaleRaw > 0 && scaleRaw <= 4 ? scaleRaw : 1
          const objects = snapshotOf(api)
          let data = capturePngBase64(api, exportScale, transparent)
          let method = data !== null ? 'getPNGBase64' : null
          if (data === null) {
            data = await capturePngCallback(api, exportScale, transparent)
            if (data !== null) method = 'getPNG'
          }
          if (data === null) {
            data = compositeViewCanvas(api, transparent)
            if (typeof data === 'string' && data.startsWith('data:image/png')) method = 'canvas-composite'
            else data = null
          }
          return {
            id: batch.id,
            results: [],
            objects,
            session: stateKeyFor(api),
            capture: {
              ...(method !== null ? { data: stripDataUrl(data), method } : {}),
              ...(method === null ? { error: '这个 build 不支持截图：getPNGBase64 / getPNG 与画布合成都没有返回图片数据' } : {}),
            },
          }
        } finally {
          aiDepth -= 1
        }
      }

      // -- declared-condition verification -----------------------------------
      // The agent states checks (expression + independently derived expected);
      // the applet evaluates and this reports passed / failed / unverified.
      // Inconclusive is never folded into success: a verified-looking lie is
      // worse than an honest gap.
      const VERIFY_TOLERANCE = 1e-6

      async function runVerify(batch, api) {
        aiDepth += 1
        try {
          const checks = Array.isArray(batch.verify?.checks) ? batch.verify.checks : []
          const objects = snapshotOf(api)
          const results = []
          for (const [index, check] of checks.entries()) {
            const label = typeof check?.label === 'string' ? check.label : `check ${index + 1}`
            const expression = String(check?.expression ?? '').trim()
            const expected = check?.expected
            const toleranceRaw = Number(check?.tolerance)
            const tolerance = Number.isFinite(toleranceRaw) && toleranceRaw > 0 ? toleranceRaw : VERIFY_TOLERANCE
            // The temp label is collision-unlikely on purpose: a Delete against
            // an existing user object would destroy their work. The delete below
            // only fires when THIS creation actually succeeded.
            const temp = `zzVfy${index}k${Math.floor(Math.random() * 1e6)}`
            let created = false
            let error = null
            let raw = null
            if (expression === '') error = '缺 expression'
            else {
              try {
                if (api.evalCommand(`${temp}=${expression}`) === true) created = true
                else error = 'applet 未接受该表达式（evalCommand 返回 false）'
              } catch (cause) {
                error = String(cause?.message ?? cause)
              }
            }
            if (error === null) {
              // Give GeoGebra a beat to materialize the temp object.
              await sleep(PER_COMMAND_SETTLE_MS)
              try {
                // getValueString prefixes object labels on some builds
                // ("zzVfy2k391613 = true") — take the bare value after the
                // last '=' before classifying.
                const shownRaw = String(api.getValueString(temp) ?? '')
                const shown = shownRaw.includes('=')
                  ? shownRaw.slice(shownRaw.lastIndexOf('=') + 1).trim()
                  : shownRaw
                if (shown === 'undefined' || shown === '') error = '表达式未定义（对象缺失或构造未生效）'
                else if (typeof expected === 'number') {
                  const value = api.getValue(temp)
                  if (!Number.isFinite(value)) error = `表达式结果不是数值（画板回报 ${shown}）`
                  else raw = value
                } else if (shown === 'true' || shown === 'false') raw = shown === 'true'
                else error = `表达式结果不是布尔（画板回报 ${shown}）`
              } catch (cause) {
                error = String(cause?.message ?? cause)
              }
            }
            // The temp object must go even on failure, or every later snapshot
            // and save carries the debris of a rejected check — but only a temp
            // we actually created may be deleted.
            if (created) {
              let cleaned = false
              try { cleaned = api.evalCommand(`Delete(${temp})`) === true } catch { cleaned = false }
              if (!cleaned) {
                try { api.deleteObject?.(temp) } catch { /* the sweep below re-baselines anyway */ }
              }
            }
            let status
            let note
            if (error !== null) {
              status = 'unverified'
              note = error
            } else if (typeof expected === 'boolean') {
              status = raw === expected ? 'passed' : 'failed'
            } else {
              const deviation = Math.abs(raw - expected)
              const limit = tolerance * Math.max(1, Math.abs(expected))
              if (deviation <= limit) status = 'passed'
              else if (deviation > limit * 10) status = 'failed'
              else {
                status = 'unverified'
                note = `偏差 ${deviation} 落在容差置信带中间，不判成败`
              }
            }
            results.push({
              label,
              expression,
              expected,
              ...(raw !== null ? { actual: raw } : {}),
              status,
              ...(note !== undefined ? { note } : {}),
            })
          }
          // The temps are gone; re-baseline so their brief life is not
          // attributed to the user, and the next save carries the real state.
          lastJson = JSON.stringify(snapshotOf(api))
          return {
            id: batch.id,
            results: [],
            objects,
            session: stateKeyFor(api),
            verify: { results },
          }
        } finally {
          aiDepth -= 1
        }
      }

      /**
       * The applet for one addressed batch, with honest refusals.
       *
       * Preferred: the target session's own frame (keepMounted keeps it — and
       * its drawing — alive across session switches). Fallback: auto-open,
       * but ONLY when the screen already shows the target session — opening a
       * session the person is not looking at, or worse drawing into whichever
       * session happens to be on screen, is how the two sides decouple. Every
       * refusal names itself.
       */
      async function resolveTargetApplet(sessionId) {
        // One attempt first. A frame that is still booting keeps its entry in the
        // registry (the entry exists at mount, `ggbApplet` appears later), so it is
        // already the frame we want — handing it to `ensureApplet` re-opens the pane
        // and toggles it shut. Only a MISSING registry slot means the pane has to be
        // opened, and when it is missing the screen must be showing this Session:
        // opening another Session's board and then refusing leaves the wrong board
        // standing.
        const frame = (() => {
          try { return window.__geogebraFrames?.get(sessionId) } catch { return undefined }
        })()
        const handle = (() => {
          let current = null
          try { current = frame?.contentWindow?.ggbApplet ?? null } catch { current = null }
          return current
        })()
        if (handle !== null && handle !== undefined) return handle
        const onScreen = currentSessionId?.()
        const here = onScreen === null || onScreen === undefined || String(onScreen) === String(sessionId)
        if (!here) {
          window.__geogebraOpenError = `屏幕上是另一个会话（${String(onScreen).slice(0, 13)}…）—— 请切换到目标会话后再试`
          return null
        }
        // Mounted but not booted: wait for it. The `sleep` lives in its own loop so
        // the one-shot path above never pays for it.
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && !stopping) {
          try {
            const current = window.__geogebraFrames?.get(sessionId)?.contentWindow?.ggbApplet
            if (current !== null && current !== undefined) return current
          } catch { /* a detached frame: keep waiting */ }
          await sleep(300)
        }
        if (frame !== undefined && frame !== null) return null
        return await ensureApplet()
      }

      async function tick() {
        // Name the Sessions that have a live pane on every poll. The host uses it
        // to decide whether this plugin's guidance belongs in a Session's system
        // prompt at all — a Session that never opened GeoGebra should not carry it.
        // The window id rides along so two pages polling the same session can be
        // refused at the host instead of double-executing here.
        const sessions = window.__geogebraFrames === undefined ? [] : [...window.__geogebraFrames.keys()]
        const answer = await postHost('poll', { sessions, window: PAGE_ID })
        // A changed boot id means the HOST restarted while this page stayed up:
        // the page is a zombie now — its panes, frames and archives belong to a
        // bridge that no longer exists. Reload instead of polling on.
        const boot = answer?.value?.boot
        if (typeof boot === 'string' && tick.hostBoot !== undefined && tick.hostBoot !== boot) {
          diag('host-restarted-reload', { from: tick.hostBoot, to: boot })
          try { window.location.reload() } catch { /* reload is the whole point */ }
          return
        }
        if (typeof boot === 'string') tick.hostBoot = boot
        const batches = answer?.value?.commands ?? []
        for (const batch of batches) {
          if (stopping) return
          // Addressed batches drive their OWN session's board — not whatever is
          // on screen. keepMounted keeps that frame (and its drawing) alive
          // across session switches, so the call lands where the caller meant
          // it, and the two sides stay coupled.
          const api = batch.targetSession !== undefined
            ? await resolveTargetApplet(batch.targetSession)
            : await ensureApplet()
          if (api === null) {
            // Carry the opener's own complaint back: "no session on screen" and
            // "the column has not minted this session's store yet" need very
            // different fixes, and only the opener knows which happened. An open
            // batch reports the failure in its own shape instead of a plain error.
            const why = window.__geogebraOpenError
            if (batch.targetSession !== undefined) {
              const detail = why ? `：${why}` : ' —— 在该会话里打开 GeoGebra 面板后重试'
              await postHost('report', {
                id: batch.id,
                objects: [],
                error: `目标会话（${String(batch.targetSession).slice(0, 13)}…）的画板未就绪${detail}`,
              })
              continue
            }
            if (batch.open !== undefined) {
              await postHost('report', {
                id: batch.id,
                objects: [],
                open: { opened: false, ...(why ? { error: why } : {}) },
              })
              continue
            }
            await postHost('report', {
              id: batch.id,
              error: `没能打开 GeoGebra pane${why ? `：${why}` : ''}。确认当前会话在屏幕上、右侧栏可以打开，然后重试。`,
            })
            continue
          }
          bind(api)
          const report = batch.open !== undefined
            ? {
              id: batch.id,
              results: [],
              objects: snapshotOf(api),
              session: stateKeyFor(api),
              onScreen: currentSessionId?.() ?? null,
              open: { opened: true, ready: true },
            }
            : batch.capture !== undefined ? await runCapture(batch, api)
            : batch.verify !== undefined ? await runVerify(batch, api)
            : batch.export !== undefined ? await runExport(batch, api)
            : batch.view === undefined ? await runBatch(batch, api)
            : await runView(batch, api)
          await postHost('report', report)
        }
      }

      async function loop() {
        if (stopping) return
        // Snapshot the frame registry when it CHANGES (not periodically): a
        // fixed cadence floods the host's bounded diag log and blinds every
        // other diagnostic for the rest of the process. Keyed by session,
        // boot id, and applet presence — the empty-applet signature this page
        // chased for a day shows up as a diff, not as noise.
        loop.ticks = (loop.ticks ?? 0) + 1
        try {
          const snapshot = mountedFrames().map((frame) => {
            let boot = null
            let booted = false
            try {
              const view = frame.contentDocument?.defaultView
              boot = view?.__GGB_BOOT_ID ?? null
              booted = view?.ggbApplet != null
            } catch { /* unreadable frame */ }
            let owner = null
            try { owner = window.__geogebraFrameSessions?.get(frame) ?? null } catch { owner = null }
            return { boot, booted, owner }
          })
          const fingerprint = JSON.stringify(snapshot) + '|' + String(currentSessionId?.() ?? null)
          if (fingerprint !== loop.lastFingerprint) {
            loop.lastFingerprint = fingerprint
            diag('frames-snapshot', { page: PAGE_ID, frames: snapshot, onScreen: currentSessionId?.() ?? null })
          }
        } catch { /* diagnostics never break the loop */ }
        // Listen for hand edits even while no command is in flight.
        const api = applet()
        if (api !== null) {
          bind(api)
          // A freshly mounted pane starts empty; put back what the host remembers.
          try { await restoreIfNeeded(api) } catch (error) { console.warn('[geogebra-dsh] restore', error) }
        }
        try { checkUserChanges() } catch { /* a transient applet state is not fatal */ }
        try { await tick() } catch (error) { console.warn('[geogebra-dsh] bridge poll', error) }
      }

      // Self-scheduling instead of `setInterval`: `loop` awaits a host round trip, so
      // an interval fires again mid-flight whenever that round trip takes longer than
      // POLL_MS (host restarting, background tab). Overlapping ticks then restore the
      // same applet twice and interleave change attribution. A new tick is queued
      // only once the previous one has finished.
      let pollBusy = false
      async function pollOnce() {
        if (stopping || pollBusy) return
        pollBusy = true
        try { await loop() } finally { pollBusy = false }
      }

      function schedulePoll() {
        clearTimeout(pollTimer)
        pollTimer = setTimeout(() => {
          void pollOnce().finally(() => { if (!stopping) schedulePoll() })
        }, POLL_MS)
      }

      return {
        start() {
          stopping = false
          void pollOnce().finally(() => { if (!stopping) schedulePoll() })
        },
        stop() {
          stopping = true
          clearTimeout(pollTimer)
          clearTimeout(settleTimer)
          clearTimeout(saveTimer)
          // The pane is going away and the applet with it: keep the drawing.
          void saveNow()
        },
        // For the pane's own unmount, which does not stop the bridge. The capture
        // is synchronous, so it is safe to call just before the frame is dropped.
        flush: saveNow,
        forget,
        // The native Remote dispatch drives these directly (one applet per
        // session, addressed by the connection).
        getRunners: () => ({ runBatch, runVerify, runCapture, runExport, runView }),
        getPersist: () => persistLog.slice(-6),
      }
    }

    // -- diagnostics channel ----------------------------------------------
    // One JSON line per event to the host's `diag` endpoint. A slot registration
    // that fails leaves nothing visible anywhere — the entry simply does not
    // render — so this is the only way to tell "never registered" from
    // "registered but never mounted".
    function diag(event, detail) {
      try {
        void fetch(INFO_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ endpoint: 'diag', payload: { event, detail: detail ?? null } }),
        }).catch(() => null)
      } catch { /* diagnostics never get to break the panel */ }
    }

    // The `main` page behind the icon. The bounce normally hands the centre
    // column back before this ever paints; if a future shell change breaks the
    // bounce, this shows a working escape hatch instead of a blank page.
    function PanelPage() {
      return h('div', { className: 'ggb-note' },
        h('div', null, 'GeoGebra 画板在右侧栏。'),
        h('button', {
          type: 'button',
          className: 'ggb-tool',
          onClick: () => { try { window.__geogebraRevealPane?.() } catch { /* no pane route */ } },
        }, '在右侧栏打开 GeoGebra'),
      )
    }

    // -- native remote (Typert) client side --------------------------------
    //
    // Ported subset of tiwe0/GeoChat plugins/deepseek-harness client
    // (Apache-2.0, © 2026 tiwe0 — see NOTICE.md). The host's
    // src/host/native-protocol.js cannot be required from the page, so the
    // wire codec and the client-face contribution live here, kept wire-compatible.

    const NATIVE_PACKAGE = 'geogebra-dsh'
    const NATIVE_NAMESPACE = 'geogebraCanvas'
    const NATIVE_PROTOCOL_VERSION = 1
    const NATIVE_MAX_RESULT_BYTES = 16 * 1024 * 1024
    const NATIVE_REPLY_CHUNK_BYTES = 45 * 1024

    function nativeRecord(value, label) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object.`)
      return value
    }

    function nativeExactKeys(value, keys, label) {
      const actual = Object.keys(value).sort()
      const expected = [...keys].sort()
      if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
        throw new TypeError(`${label} contains unexpected fields.`)
      }
    }

    function nativeStringField(value, key, max) {
      const result = value[key]
      if (typeof result !== 'string' || result.length === 0 || result.length > max || /[\u0000-\u001f\u007f]/.test(result)) {
        throw new TypeError(`Invalid ${key}.`)
      }
      return result
    }

    function nativeParseSessionId(value) {
      if (typeof value !== 'string' || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
        throw new TypeError('Invalid native canvas session id.')
      }
      return value
    }

    function nativeParseDownlink(value) {
      const item = nativeRecord(value, 'Native canvas downlink')
      if (item.type === 'hello') {
        nativeExactKeys(item, ['type', 'version', 'generation'], 'Native canvas hello')
        if (item.version !== NATIVE_PROTOCOL_VERSION) throw new TypeError('Unsupported native canvas protocol version.')
        return { type: 'hello', version: 1, generation: nativeStringField(item, 'generation', 128) }
      }
      if (item.type === 'execute') {
        nativeExactKeys(item, ['type', 'generation', 'id', 'toolName', 'args'], 'Native canvas execute')
        const args = nativeRecord(item.args, 'Native canvas args')
        const toolName = nativeStringField(item, 'toolName', 128)
        if (!/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(toolName)) throw new TypeError('Invalid toolName.')
        return {
          type: 'execute',
          generation: nativeStringField(item, 'generation', 128),
          id: nativeStringField(item, 'id', 128),
          toolName,
          args,
        }
      }
      if (item.type === 'cancel') {
        nativeExactKeys(item, ['type', 'generation', 'id'], 'Native canvas cancel')
        return { type: 'cancel', generation: nativeStringField(item, 'generation', 128), id: nativeStringField(item, 'id', 128) }
      }
      if (item.type === 'result-ack') {
        nativeExactKeys(item, ['type', 'generation', 'id', 'nextIndex'], 'Native canvas result acknowledgement')
        return {
          type: 'result-ack',
          generation: nativeStringField(item, 'generation', 128),
          id: nativeStringField(item, 'id', 128),
          nextIndex: Number.isSafeInteger(item.nextIndex) && item.nextIndex >= 0 && item.nextIndex <= 1_000_000 ? item.nextIndex : (() => { throw new TypeError('Invalid nextIndex.') })(),
        }
      }
      throw new TypeError('Unknown native canvas downlink type.')
    }

    function nativeBytesToBase64(bytes) {
      let binary = ''
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
      }
      return btoa(binary)
    }

    function nativeEncodeReply(generation, reply) {
      const safeGeneration = nativeParseSessionId(generation)
      const safeId = nativeParseSessionId(reply.id)
      let json
      try { json = JSON.stringify(reply) } catch { throw new TypeError('Native canvas reply is not JSON serializable.') }
      if (json === undefined) throw new TypeError('Native canvas reply is not JSON serializable.')
      const bytes = new TextEncoder().encode(json)
      if (bytes.length === 0 || bytes.length > NATIVE_MAX_RESULT_BYTES) {
        throw new RangeError(`Native canvas reply exceeds ${NATIVE_MAX_RESULT_BYTES} bytes.`)
      }
      const chunks = Math.ceil(bytes.length / NATIVE_REPLY_CHUNK_BYTES)
      const frames = [{ type: 'result-start', generation: safeGeneration, id: safeId, bytes: bytes.length, chunks }]
      for (let index = 0; index < chunks; index += 1) {
        const start = index * NATIVE_REPLY_CHUNK_BYTES
        frames.push({
          type: 'result-chunk',
          generation: safeGeneration,
          id: safeId,
          index,
          data: nativeBytesToBase64(bytes.subarray(start, start + NATIVE_REPLY_CHUNK_BYTES)),
        })
      }
      frames.push({ type: 'result-end', generation: safeGeneration, id: safeId })
      return frames
    }

    const nativeSchema = (parse) => ({ parse })

    const NATIVE_CONNECT_DESCRIPTOR = {
      id: `${NATIVE_PACKAGE}#${NATIVE_NAMESPACE}/connect`,
      service: 'geogebraCanvasRemote',
      namespace: NATIVE_NAMESPACE,
      method: 'connect',
      mode: 'stream',
      invocation: { kind: 'direct' },
      scope: { context: 'agent', wire: 'agentId' },
      parameters: [
        {
          name: 'agent',
          wire: 'agentId',
          source: 'lookup',
          lookup: 'agent',
          codec: { mode: 'strict', typeSymbol: '@deepseek-ai/dsh-session/types#SessionId', create: () => nativeSchema(nativeParseSessionId) },
        },
        {
          name: 'clientId',
          wire: 'clientId',
          source: 'json',
          codec: { mode: 'strict', typeSymbol: 'string', create: () => nativeSchema(nativeParseSessionId) },
        },
      ],
      uplink: {
        codec: { mode: 'strict', typeSymbol: `${NATIVE_PACKAGE}#NativeUplink`, create: () => nativeSchema(() => { throw new TypeError('client face parses uplink nowhere') }) },
      },
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${NATIVE_PACKAGE}#NativeDownlink`,
        create: () => nativeSchema(nativeParseDownlink),
      },
    }

    const NATIVE_CONNECT_UI_DESCRIPTOR = {
      ...NATIVE_CONNECT_DESCRIPTOR,
      id: `${NATIVE_PACKAGE}#${NATIVE_NAMESPACE}/connectUi`,
      method: 'connectUi',
    }

    const NATIVE_REMOTE_CONTRIBUTION = {
      package: NATIVE_PACKAGE,
      descriptors: [NATIVE_CONNECT_DESCRIPTOR, NATIVE_CONNECT_UI_DESCRIPTOR],
    }

    /** Wait for one session's applet to finish booting, without opening anything. */
    async function nativeWaitForApplet(sessionId, timeoutMs, signal) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (signal?.aborted === true) return null
        try {
          const frame = window.__geogebraFrames?.get(sessionId)
          const handle = frame?.contentWindow?.ggbApplet ?? null
          if (handle !== null && handle !== undefined) return handle
        } catch { /* keep waiting */ }
        await sleep(200)
      }
      return null
    }

    /** Dispatch one remote execute to this session's board; same value shapes as the poll path.
     *
     * `args` is the batch-shaped extra the host tool built ({commands} /
     * {verify:{checks}} / {capture:…} / {export:…} / {view:…}) — the same shape
     * the poll path hands its runners, so both transports read one grammar.
     */
    async function nativeDispatch(sessionId, toolName, args, signal) {
      const bridge = native.bridge
      if (bridge === null || bridge === undefined) throw new Error('GeoGebra 桥尚未就绪。')
      const runners = bridge.getRunners()
      const api = await nativeWaitForApplet(sessionId, 20000, signal)
      if (api === null) throw new Error('目标会话的画板在本窗口未就绪。')
      if (toolName === 'geogebra_do') {
        const r = await runners.runBatch({ commands: Array.isArray(args.commands) ? args.commands : [] }, api)
        return { results: r.results, objects: r.objects, session: r.session, onScreen: r.onScreen, persist: bridge.getPersist() }
      }
      if (toolName === 'geogebra_state') {
        const r = await runners.runBatch({ commands: [] }, api)
        return { objects: r.objects, persist: bridge.getPersist() }
      }
      if (toolName === 'geogebra_verify') {
        const r = await runners.runVerify({ verify: { checks: Array.isArray(args.verify?.checks) ? args.verify.checks : [] } }, api)
        return { verify: r.verify, objects: r.objects, persist: bridge.getPersist() }
      }
      if (toolName === 'geogebra_screenshot') {
        const r = await runners.runCapture({ capture: { transparent: args.capture?.transparent === true, exportScale: args.capture?.exportScale } }, api)
        return { capture: r.capture, objects: r.objects }
      }
      if (toolName === 'geogebra_export') {
        const r = await runners.runExport({ export: { format: args.export?.format === 'xml' ? 'xml' : 'ggb' } }, api)
        return { export: r.export, objects: r.objects }
      }
      if (toolName === 'geogebra_view') {
        const r = await runners.runView({ view: { perspective: String(args.view?.perspective ?? '') } }, api)
        return { view: r.view, objects: r.objects }
      }
      throw new Error(`未知的画板工具：${toolName}`)
    }

    function createNativeConnection(sessionId) {
      const controller = new AbortController()
      const active = new Map()
      const acknowledgements = new Map()
      /** How long a chunked reply waits for the host's acknowledgement before giving up. */
      const ACK_TIMEOUT_MS = 15000
      const remote = native.client
      const stream = native.client.connect(sessionId, PAGE_ID, controller.signal)
      let generation
      let closing = false
      let terminated = false

      const safeError = (error) => (String(error?.message ?? error).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 900) || 'Native canvas operation failed.')
      const rejectAcknowledgements = (reason) => {
        for (const acknowledgement of acknowledgements.values()) acknowledgement.reject(reason)
        acknowledgements.clear()
      }
      const abortActive = (reason) => {
        const operations = [...active.values()]
        for (const operation of operations) operation.controller.abort(reason)
        return operations.map((operation) => operation.settled)
      }

      const closeGracefully = () => {
        if (closing || terminated) return
        closing = true
        if (!generation) {
          terminated = true
          controller.abort('disposed before handshake')
          stream.dispose()
          return
        }
        const closeGeneration = generation
        try { stream.send({ type: 'close-request', generation: closeGeneration }) } catch {
          terminated = true
          controller.abort('close request failed')
          stream.dispose()
          return
        }
        rejectAcknowledgements(new Error('connection is closing'))
        const settlements = abortActive('connection disposed')
        void Promise.allSettled(settlements).then(() => {
          if (terminated) return
          try { stream.send({ type: 'close-settled', generation: closeGeneration }) } catch {
            terminated = true
            controller.abort('close ack failed')
            stream.dispose()
          }
        })
      }

      const sendAndWait = (frame, nextIndex) => {
        if (frame.type !== 'result-start' && frame.type !== 'result-chunk') {
          throw new TypeError('Only chunked reply frames require acknowledgement.')
        }
        if (acknowledgements.has(frame.id)) throw new TypeError('A native canvas acknowledgement is already pending.')
        return new Promise((resolve, reject) => {
          // A host that stops acknowledging must not strand the reply forever: the
          // command's `active` entry would never clear, and the connection would look
          // busy with work that has already finished. A disconnect already rejects
          // everything below; this covers the case where the link stays up.
          const timer = setTimeout(() => {
            if (acknowledgements.delete(frame.id)) reject(new Error('Native canvas result acknowledgement timed out.'))
          }, ACK_TIMEOUT_MS)
          acknowledgements.set(frame.id, {
            nextIndex,
            resolve: () => { clearTimeout(timer); resolve() },
            reject: (error) => { clearTimeout(timer); reject(error) },
          })
          try { stream.send(frame) } catch (error) {
            clearTimeout(timer)
            acknowledgements.delete(frame.id)
            reject(error)
          }
        })
      }

      const sendReply = async (gen, reply) => {
        let frames
        try { frames = nativeEncodeReply(gen, reply) } catch (error) {
          frames = nativeEncodeReply(gen, { id: reply.id, ok: false, error: safeError(error) })
        }
        for (const frame of frames) {
          if (frame.type === 'result-start') await sendAndWait(frame, 0)
          else if (frame.type === 'result-chunk') await sendAndWait(frame, frame.index + 1)
          else stream.send(frame)
        }
      }

      const execute = (command) => {
        if (active.has(command.id)) throw new TypeError('Duplicate native canvas command id.')
        const commandController = new AbortController()
        const onConnectionAbort = () => commandController.abort(controller.signal.reason)
        controller.signal.addEventListener('abort', onConnectionAbort, { once: true })
        const settled = (async () => {
          let reply
          try {
            const result = await nativeDispatch(sessionId, command.toolName, command.args, commandController.signal)
            reply = { id: command.id, ok: true, result }
          } catch (error) {
            reply = { id: command.id, ok: false, error: safeError(error) }
          } finally {
            controller.signal.removeEventListener('abort', onConnectionAbort)
          }
          if (!terminated && !commandController.signal.aborted) {
            await sendReply(command.generation, reply)
          }
        })().finally(() => active.delete(command.id))
        active.set(command.id, { controller: commandController, settled })
      }

      const done = (async () => {
        try {
          for await (const raw of stream) {
            const command = nativeParseDownlink(raw)
            if (command.type === 'hello') {
              if (generation) throw new TypeError('Duplicate native canvas hello frame.')
              generation = command.generation
              stream.send({ type: 'ready', version: NATIVE_PROTOCOL_VERSION, generation })
              continue
            }
            if (!generation || command.generation !== generation) throw new TypeError('Native canvas generation mismatch.')
            if (command.type === 'result-ack') {
              const acknowledgement = acknowledgements.get(command.id)
              if (closing && !acknowledgement) continue
              if (!acknowledgement || acknowledgement.nextIndex !== command.nextIndex) {
                throw new TypeError('Unexpected native canvas result acknowledgement.')
              }
              acknowledgements.delete(command.id)
              acknowledgement.resolve()
            } else if (command.type === 'execute') {
              if (closing) continue
              execute(command)
            } else {
              const operation = active.get(command.id)
              if (closing && !operation) {
                stream.send({ type: 'cancel-settled', generation, id: command.id })
                continue
              }
              if (!operation) throw new TypeError('Native canvas cancellation has no matching operation.')
              operation.controller.abort('Native canvas command cancelled.')
              await operation.settled
              stream.send({ type: 'cancel-settled', generation, id: command.id })
            }
          }
        } finally {
          terminated = true
          controller.abort('Native canvas Remote disconnected.')
          rejectAcknowledgements(new Error('Native canvas Remote disconnected before acknowledging the reply.'))
          await Promise.allSettled(abortActive('Native canvas Remote disconnected.'))
        }
      })()

      return {
        done,
        dispose: closeGracefully,
      }
    }

    const native = { client: null, bridge: null, connections: new Map(), owners: new Map() }

    function ensureNativeConnection(sessionId) {
      if (native.client === null || native.client === undefined) return
      if (sessionId === undefined || sessionId === null || sessionId === '') return
      // Counted, not keyed-and-forgotten: two seats can hold an applet for the SAME
      // Session (the right-hand pane and the docked board — the frame registry
      // exists for exactly that), and each seat's cleanup used to tear down the
      // connection the other was still using.
      const held = native.owners.get(sessionId) ?? 0
      native.owners.set(sessionId, held + 1)
      if (native.connections.has(sessionId)) return
      try {
        const connection = createNativeConnection(sessionId)
        native.connections.set(sessionId, connection)
        diag('native-connect', { session: String(sessionId).slice(0, 13) })
        connection.done.catch(() => {}).finally(() => {
          if (native.connections.get(sessionId) === connection) native.connections.delete(sessionId)
        })
      } catch (error) {
        diag('native-connect-failed', { message: String(error?.message ?? error).slice(0, 140) })
      }
    }

    function disposeNativeConnection(sessionId) {
      const held = native.owners.get(sessionId) ?? 0
      if (held > 1) {
        native.owners.set(sessionId, held - 1)
        return
      }
      native.owners.delete(sessionId)
      const connection = native.connections.get(sessionId)
      if (connection === undefined) return
      native.connections.delete(sessionId)
      try { connection.dispose() } catch { /* already gone */ }
    }

    // -- registration -----------------------------------------------------
    const inject = ['slots', 'sidebarRight', 'sidebarRightTabs', 'layout', 'remote']

    function apply(ctx) {
      console.log('[geogebra-dsh] apply called')
      diag('apply', { version: 'dock-1' })
      // Transport experiment: can this page mount native Remotes? The answer
      // lands in diag.log and decides the client-side migration step (see
      // docs/design.md §3.6). Read-only — nothing is mounted here yet. Cordis
      // getters THROW for un-injected properties, so every read stays guarded.
      let remoteProbe = { error: null }
      try {
        const candidates = ['remote', 'gateway', 'apiGateway', 'clientRemote', 'typert', 'connection', 'invocation']
        const found = {}
        for (const name of candidates) {
          try {
            const value = ctx[name]
            found[name] = value === undefined || value === null ? 'absent' : typeof value === 'object' || typeof value === 'function' ? Object.keys(value).slice(0, 10).join('|') : typeof value
          } catch (error) {
            found[name] = `ERR:${String(error?.message ?? error).slice(0, 60)}`
          }
        }
        remoteProbe = {
          ownKeys: Object.getOwnPropertyNames(ctx).slice(0, 40),
          candidates: found,
        }
      } catch (error) {
        remoteProbe = { error: String(error?.message ?? error) }
      }
      diag('remote-probe', remoteProbe)
      // Native Remote (Typert) client side. Mount the client-face contribution,
      // then pick up the namespace-scoped client remote exactly the way
      // tiwe0/GeoChat's client does (see NOTICE.md). Guarded end to end: a page
      // whose context lacks the remote service degrades to poll-only.
      let remoteService = null
      try { remoteService = ctx.remote ?? null } catch { remoteService = null }
      if (remoteService !== null && typeof remoteService.$mount === 'function') {
        Promise.resolve(remoteService.$mount(NATIVE_REMOTE_CONTRIBUTION)).then(() => {
          diag('remote-mounted', null)
          try {
            ctx.inject(['remote', `remote.${NATIVE_NAMESPACE}`], (scope) => {
              try {
                // 0.2.0-rc.2 (GeoChat) exposed the client remote at
                // scope['remote.<ns>'].remote[<ns>]. Enumerate the actual
                // 0.2.2-rc.5 shape instead of assuming it carried over.
                const describe = (obj) => {
                  if (obj === null || obj === undefined) return String(obj)
                  const keys = Object.keys(obj).slice(0, 14)
                  return `${typeof obj}{${keys.join(',')}}`
                }
                let inner = null
                try { inner = scope[`remote.${NATIVE_NAMESPACE}`] ?? null } catch { inner = 'ERR' }
                let outer = null
                try { outer = scope.remote ?? null } catch { outer = 'ERR' }
                diag('remote-scope', {
                  inner: describe(inner),
                  innerRemote: describe(inner?.remote),
                  innerNamespace: describe(inner?.remote?.[NATIVE_NAMESPACE]),
                  outer: describe(outer),
                  outerNamespace: describe(outer?.[NATIVE_NAMESPACE]),
                  namespacesList: describe(outer?.namespaces),
                })
                // 0.2.0-rc.2 (GeoChat) exposed the client remote at
                // scope['remote.<ns>'].remote[<ns>]; 0.2.2-rc.5 exposes it as
                // scope['remote.<ns>'] DIRECTLY (connect/connectUi on the
                // scope object). Normalize both to the namespace API.
                const client = inner ?? outer?.[NATIVE_NAMESPACE] ?? null
                native.client = client
                diag('remote-client', { wired: client !== null && client !== undefined })
              } catch (error) {
                diag('remote-scope-failed', { message: String(error?.message ?? error).slice(0, 140) })
              }
            })
          } catch (error) {
            diag('remote-scope-failed', { message: String(error?.message ?? error).slice(0, 140) })
          }
        }).catch((error) => diag('remote-mount-failed', { message: String(error?.message ?? error).slice(0, 140) }))
      } else {
        diag('remote-missing', null)
      }
      ctx.effect(() => {
        const style = installStyles(CSS, 'page')
        return () => style.remove()
      }, 'geogebra-dsh: styles')

      // The tab type. `title` names the chip; `guide` adds the entry box the
      // column's guide page lists, which is the discoverable way in.
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        multiple: false,
        // Without this the pane is torn down on every Session change, and the
        // applet — plus the drawing — reloads from scratch each time. Keep the
        // visited body mounted through hiding, Session changes and docking.
        keepMounted: true,
        priority: 'extension',
        title: () => 'GeoGebra',
        guide: [{
          id: 'geogebra',
          order: 30,
          title: () => 'GeoGebra',
          description: () => '在右侧栏打开 GeoGebra 绘图区',
        }],
      }), 'geogebra-dsh: geogebra tab type')

      // The pane body, dispatched with the type's own id.
      //
      // `inject` is the seat's way of handing the body its Session: the slot calls
      // it with the session id and the returned object becomes the component's
      // props. `renderSlot` passes `{}` on its own, so without this the pane has no
      // idea which Session it belongs to — and the frame registry below, which is
      // keyed by Session, would stay empty forever.
      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
        inject: (sessionId) => ({ sessionId }),
      }, GeogebraTab))

      // Bringing the pane up is two steps, and the order matters: the right
      // column mints each session's store when its own seat renders, and
      // `openTab` acts through that store — so it fails loudly while the column
      // is still closed, which is exactly the state a fresh session starts in.
      // Both steps can legitimately fail on a first try, so the failure reason is
      // kept where the bridge can report it.
      const reveal = () => {
        diag('reveal', null)
        try { ctx.layout.openRightbar(true, false) } catch (error) {
          window.__geogebraOpenError = String(error?.message ?? error)
          diag('reveal-error', { stage: 'openRightbar', message: String(error?.message ?? error) })
          console.warn('[geogebra-dsh] openRightbar', error)
          return
        }
        try {
          ctx.sidebarRight.openTab(TAB_KIND, { revealIfOpened: true })
          diag('reveal-ok', null)
          delete window.__geogebraOpenError
        } catch (error) {
          window.__geogebraOpenError = String(error?.message ?? error)
          diag('reveal-error', { stage: 'openTab', message: String(error?.message ?? error) })
          console.warn('[geogebra-dsh] openTab', error)
        }
      }
      // The entry sits in the sidebar's global panel row, right after the RSS
      // reader — the same seat the shipped panel icons use.
      //
      // That seat's click belongs to the sidebar: it calls `selectPanel(id)`, and
      // the registered component is only the glyph. So the icon is paired with a
      // deliberately empty `main` panel, and the bounce below turns the click into
      // what we actually want — the docked board.
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: PANEL_ORDER,
        label: 'GeoGebra',
      }, GeoGebraIcon))

      // The empty seat the icon dispatches to. Without an occupant the sidebar has
      // no panel for the id to address.
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, PanelPage))

      // The bounce: the moment our panel is selected, give the centre back to
      // whatever was showing and flip the board instead. Restoring first keeps
      // the empty panel from staying visible beyond a frame.
      //
      // The icon is the one entry point for both directions, so a second click
      // retracts the board — no menu, no second control, no state to remember.
      ctx.effect(() => {
        let previous = null
        const sync = () => {
          let active = null
          try { active = ctx.layout?.panelInfo?.getSnapshot?.()?.activePanelId ?? null } catch { return }
          if (active !== PANEL_ID) { previous = active; return }
          diag('panel-entry', { previous: previous ?? null })
          try { ctx.layout.selectPanel(previous) } catch (error) {
            console.warn('[geogebra-dsh] selectPanel', error)
          }
          // Shell 0.2.x renders `main` panels as full centre-column pages, so the
          // old dock-board toggle reads as "a page pops out over the chat".
          // Bounce the click back to the conversation, then open the pane where
          // the GeoGebra tab actually lives.
          reveal()
        }
        const off = ctx.layout?.panelInfo?.subscribe?.(sync)
        sync()
        return () => { if (typeof off === 'function') off() }
      }, 'geogebra-dsh: panel entry')

      // The agent's way in: a tool asks for work and this half puts a board on
      // screen when there is none. The board is the target now, so the tool's
      // request opens it; the right-pane route (`reveal`) stays reachable from
      // the board's own button and from the pane's diagnostics.
      ctx.effect(() => {
        window.__geogebraOpenTab = () => {
          reveal()
        }
        window.__geogebraRevealPane = reveal
        return () => {
          delete window.__geogebraOpenTab
          delete window.__geogebraRevealPane
          delete window.__geogebraOpenError
        }
      }, 'geogebra-dsh: open handler')

      // The Session the right sidebar is drawing. Its own `mounted` observable is
      // the authority — it is the same Session `openTab` acts on — with the main
      // column as a fallback for the moment before the service has named one.
      const currentSessionId = () => {
        try {
          const mounted = ctx.sidebarRight?.mounted?.getSnapshot?.()
          if (mounted !== undefined && mounted !== null) return mounted
        } catch { /* fall through to the session list */ }
        const byId = ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}
        for (const session of Object.values(byId)) {
          if ((session?.retainedBy?.mainView ?? 0) > 0) return session.id
        }
        return null
      }

      const bridge = createBridge(() => window.__geogebraOpenTab?.(), currentSessionId)
      native.bridge = bridge
      ctx.effect(() => {
        window.__geogebraFlushState = (api) => bridge.flush(api)
        // An explicit "clear everything" must drop the saved drawing too, or the
        // next open would faithfully restore what the user just deleted.
        window.__geogebraForgetState = (api) => bridge.forget(api)
        bridge.start()
        return () => {
          bridge.stop()
          delete window.__geogebraFlushState
          delete window.__geogebraForgetState
        }
      }, 'geogebra-dsh: geogebra bridge')
    }

    const module = { exports: {} }
    module.exports.PANEL_ID = PANEL_ID
    module.exports.TAB_ID = TAB_ID
    module.exports.inject = inject
    module.exports.apply = apply
    return Object.defineProperty({ ...module.exports }, Symbol.toStringTag, { value: 'Module' })
  },
})

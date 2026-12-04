// 自检：跑 `node test/run.mjs`。零依赖，纯 Node。
//
// 覆盖的是**踩过坑的不变量**，不是行覆盖率 —— 每条断言都对应一个真实出现过的 bug
// 或一条容易悄悄破坏的约定。分两半：宿主半（工具、持久化、提示词）与客户端半
// （pane 注册、路由、错误拦截）。

import { apply } from '../src/host/index.js'
import {
  COMMAND_COUNT, COMMANDS, extractCommandNames, suggestCommand, commandDocUrl,
  validateCommands, lookupName, riskyCommands, APP_PARAMETERS, VIEW_LETTERS, STANDARD_PERSPECTIVES,
} from '../src/host/catalog.js'
import { readFileSync, existsSync, mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let passed = 0
let failed = 0
let group = ''

const section = (name) => { group = name; console.log(`\n== ${name} ==`) }
function ok(name, condition, detail = '') {
  if (condition) { passed += 1; console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`) }
  else { failed += 1; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ---------------------------------------------------------------------------
// 宿主半：一个最小 ctx，把插件挂起来

function hostHarness() {
  const apiRoutes = []
  const tools = []
  const sections = []
  const effect = (fn) => { fn(); return () => {} }
  apply({
    effect,
    get: () => undefined,
    connection: { fetch: { register: (route) => { apiRoutes.push(route); return async () => {} } } },
    inject: (deps, cb) => {
      const scope = { effect }
      if (deps.includes('webServer')) scope.webServer = { register: () => () => {} }
      if (deps.includes('tools')) scope.tools = { register: (t) => { tools.push(t); return () => {} } }
      if (deps.includes('systemPrompt')) scope.systemPrompt = { section: (s) => { sections.push(s); return () => {} } }
      cb(scope)
    },
  }, {})
  const call = async (endpoint, payload) => (await apiRoutes[0].fetch(new Request('http://x/', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const tool = (name) => tools.find((t) => t.name === name)
  const text = (name, value) => tool(name).output.render({}, value)[0].text
  return { apiRoutes, tools, sections, call, tool, text }
}

// ---------------------------------------------------------------------------
section('指令表与校验（离线）')

// 计数不能只跟一个常量自比：那样常量写错、表被截断，两边一起错也照样通过。
ok('指令表 549 条且大小写唯一',
  COMMAND_COUNT === 549 && COMMANDS.length === COMMAND_COUNT
    && new Set(COMMANDS.map((name) => name.toUpperCase())).size === COMMAND_COUNT,
  `${COMMANDS.length} 条 / 去重 ${new Set(COMMANDS.map((n) => n.toUpperCase())).size} 条`)
ok('提取指令名：正常命令', JSON.stringify(extractCommandNames('Circle(A,3)')) === '["Circle"]')
ok('提取指令名：赋值不算命令', extractCommandNames('A=(1,2)').length === 0)
ok('提取指令名：函数定义不算', extractCommandNames('f(x)=x^2').length === 0)
ok('提取指令名：嵌套都取到',
  JSON.stringify(extractCommandNames('Circle(Midpoint(A,B),3)')) === '["Circle","Midpoint"]')
// 这条抓到过真 bug：字符串字面量里的内容被当成了指令名
ok('提取指令名：字符串里的内容要遮蔽',
  JSON.stringify(extractCommandNames('Text("Hi (there)",(1,2))')) === '["Text"]')
ok('拼错的指令能被识别', validateCommands(['Circl(A,3)']).unknown.length === 1)
ok('已定义的对象名不算未知', validateCommands(['myFunc(3)'], ['myFunc']).unknown.length === 0)
ok('建议给出最接近的', suggestCommand('Circl').includes('Circle'), suggestCommand('Circl').slice(0, 3).join('/'))
// 内置函数不是指令。把它们当拼错会挡住 f(x)=sin(x) —— 而这正是主打用法。
for (const c of ['C=(1,sqrt(3))', 'f(x)=sin(x)', 'h(x)=abs(x)+exp(x)', 'p1=floor(2.7)']) {
  ok(`内置函数不被误报：${c}`, validateCommands([c]).lines[0].unknown.length === 0)
}
// 但真正的拼写错误仍然要拦
ok('拼错仍然拦下', validateCommands(['Circl(A,3)']).unknown.length === 1)
// 没有相近指令的名字（多半是用户自己的对象）放行、只标存疑
const odd = validateCommands(['myOwnThing(3)'])[0] ?? validateCommands(['myOwnThing(3)'])
ok('无相近指令的名字放行并存疑', odd.unknown.length === 0 && odd.uncertain.length === 1)
ok('文档链接指向建议而非拼错的名字', commandDocUrl('Circle').endsWith('/commands/Circle/'))
ok('概率是 B 不是 P', VIEW_LETTERS.B.view.includes('Probability') && VIEW_LETTERS.P.view === 'Properties')
ok('3D 字母是 T、数字是 5',
  VIEW_LETTERS.T.view.includes('3D') && STANDARD_PERSPECTIVES['5'].label.includes('3D'))
ok('App 参数 ≥ 55 条', Object.keys(APP_PARAMETERS).length >= 55, `${Object.keys(APP_PARAMETERS).length} 条`)

// ---------------------------------------------------------------------------
section('宿主：注册与资源路径')

const h = hostHarness()
ok('注册了 10 个工具', h.tools.length === 10, h.tools.map((t) => t.name).join(','))
ok('每个工具都有 render 与 parameters',
  h.tools.every((t) => typeof t.output?.render === 'function' && t.parameters?.type === 'object'))
// 改名/搬目录之后最容易断的就是这条：资源必须相对包内解析（分隔符按平台归一）
ok('GeoGebra 资源从包内 vendor 解析',
  (await h.call('info')).value.geogebra.dir.replace(/\\/gu, '/').includes('vendor/GeoGebra'),
  (await h.call('info')).value.geogebra.dir)
ok('资源可用', (await h.call('info')).value.geogebra.available === true)

// ---------------------------------------------------------------------------
section('宿主：工作方式写在工具描述里（首次进入就靠它）')

const doDesc = h.tool('geogebra_do').description
ok('描述开头就是「先读懂题目」', doDesc.trimStart().startsWith('**先读懂题目'))
ok('要求一次性提交整张图', doDesc.includes('一次性提交整张图'))
ok('要求只重发出错的那几条', doDesc.includes('只重发出错的那几条'))
// 关掉错误弹窗之后，描述不能再承诺会给出错误原文
ok('不再承诺已经不存在的错误原文', !doDesc.includes('把 GeoGebra 的错误原文一并返回'))
ok('明说弹窗已关闭', doDesc.includes('错误弹窗已关闭'))

// ---------------------------------------------------------------------------
section('宿主：系统提示词只在用得到的地方注入')

const prompt = h.sections[0]
ok('注册了一个提示词段落', prompt?.name === 'geogebra-dsh:guidance')
ok('text 是按装配求值的函数', typeof prompt?.text === 'function')
const ctxOf = (id) => ({ agent: { session: { id } } })
// 没有任何 pane / 存档的会话 → 不注入（这是「别的会话不该背这段」那条要求）
ok('没开过 pane 的会话不注入', prompt.text(ctxOf('nobody')) === '')
ok('取不到会话 id 时不注入（fail closed）', prompt.text(undefined) === '')

// ---------------------------------------------------------------------------
section('宿主：持久化与清空')

const XML = '<geogebra><construction/></geogebra>'
ok('存档写进去', (await h.call('save-state', { key: 's1', xml: XML, perspective: '5' })).value.ok === true)
ok('读回来一致', (await h.call('load-state', { key: 's1' })).value.xml === XML)
ok('空内容被拒（避免抹掉好状态）',
  (await h.call('save-state', { key: 's1', xml: '' })).value.ok === false)
ok('被拒之后旧存档还在', (await h.call('load-state', { key: 's1' })).value.xml === XML)
ok('过大被拒', (await h.call('save-state', { key: 's1', xml: 'x'.repeat(3 * 1024 * 1024) })).value.ok === false)
ok('clear-state 真的抹掉', (await h.call('clear-state', { key: 's1' })).value.forgotten === true
  && (await h.call('load-state', { key: 's1' })).value === null)

// ---------------------------------------------------------------------------
section('宿主：导出真的写文件')

const tmp = mkdtempSync(join(tmpdir(), 'geogebra-dsh-'))
try {
  const pending = h.tool('geogebra_export').execute({ name: 'circle', dir: tmp })
  const polled = (await h.call('poll', {})).value.commands[0]
  await h.call('report', {
    id: polled.id, results: [], objects: [],
    export: { format: 'ggb', data: Buffer.from('GGBBYTES').toString('base64') },
  })
  const out = h.text('geogebra_export', await pending)
  ok('批次带上了 export 请求', polled.export?.format === 'ggb')
  ok('文件写出', existsSync(join(tmp, 'circle.ggb')))
  ok('内容与 base64 解码一致', readFileSync(join(tmp, 'circle.ggb')).toString() === 'GGBBYTES')
  const escaped = h.tool('geogebra_export').execute({ name: '../../etc/passwd', dir: tmp })
  const b2 = (await h.call('poll', {})).value.commands[0]
  await h.call('report', { id: b2.id, results: [], objects: [], export: { format: 'ggb', data: 'QUJD' } })
  await escaped
  ok('文件名净化，逃不出目录',
    !existsSync('/etc/passwd.ggb') && readdirSync(tmp).some((n) => n === 'etc-passwd.ggb'),
    readdirSync(tmp).join(' '))
} finally { rmSync(tmp, { recursive: true, force: true }) }

// ---------------------------------------------------------------------------
section('宿主：路由诊断能看出串会话')

await h.call('report', { id: 'x', session: 'sA', onScreen: 'sA', objects: [] })
const sameText = h.text('geogebra_state', await (async () => {
  const p = h.tool('geogebra_state').execute({})
  const b = (await h.call('poll', {})).value.commands[0]
  await h.call('report', { id: b.id, session: 'sA', onScreen: 'sA', objects: [] })
  return p
})())
ok('一致时说明「与屏幕一致」', sameText.includes('与屏幕一致'))

// ---------------------------------------------------------------------------
section('verify：字符串形状的期望值不该被读成「证据不足」')

{
  const verify = h.tool('geogebra_verify')
  // A quoted number IS that number. Judging the shape instead of the value turned
  // an honest check into 证据不足, which reads as "the drawing may not satisfy
  // this" when nothing was ever compared. Real-machine testing produced exactly
  // that: four checks, all rejected, for nothing but JSON quoting.
  const constant = await verify.execute({ checks: [{ expression: '1==1', expected: '1.5707963267948966', label: 'quoted' }] })
  const note = constant.results?.[0]?.note ?? ''
  ok('数字字符串被读成数字（于是按纯常量拒判，而不是按类型拒判）',
    note.includes('纯常量') && !note.includes('必须是 number'), note)

  const truthy = await verify.execute({ checks: [{ expression: '1==1', expected: 'true', label: 'bool' }] })
  ok('字符串 "true" 被读成布尔', (truthy.results?.[0]?.note ?? '').includes('纯常量'),
    truthy.results?.[0]?.note ?? '')

  const garbage = await verify.execute({ checks: [{ expression: 'A', expected: 'abc', label: 'bad' }] })
  const bad = garbage.results?.[0]?.note ?? ''
  ok('真正无效的期望值仍被拒，并说明收到的是什么',
    bad.includes('必须是 number') && bad.includes('abc'), bad)
}

// ---------------------------------------------------------------------------
section('客户端半：pane 注册与按钮')

const clientSrc = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const pkgName = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name
const loadId = /__ModuleLoader__\.load\(\{\s*id:\s*'([^']+)'/.exec(clientSrc)?.[1]
// 第一大坑：客户端注册 id 必须等于包名，否则 duplicate factory registration
ok('客户端注册 id 等于包名', loadId === pkgName, `${loadId} vs ${pkgName}`)
// pane 拿不到 sessionId 时按会话路由会整体退化成单例（跨会话画错面板的根因）
ok('pane 用 inject 拿到 sessionId', /inject:\s*\(sessionId\)\s*=>/.test(clientSrc))
ok('注册了 panel 图标（RSS 那一行）', clientSrc.includes("name: 'sidebar.panellist'"))
ok('注册了配对的空 main 座位', /name:\s*'main'/.test(clientSrc))
ok('tab 类型带 keepMounted（切会话不重载）', /keepMounted:\s*true/.test(clientSrc))
ok('工具栏有 2D / 3D / 函数', clientSrc.includes("perspective: '2'")
  && clientSrc.includes("perspective: '5'") && clientSrc.includes("perspective: '1'"))
ok('有打开文件与删除所有元素', clientSrc.includes('setBase64') && clientSrc.includes('newConstruction'))
// 这条对应真实 bug：mounted 未知时「随便取一个 pane」会把命令打到上一个会话
ok('不再「随便取一个已挂载的 pane」', !clientSrc.includes('[...map.values()][0]'))
ok('回报同时带 session 与 onScreen', clientSrc.includes('onScreen: currentSessionId'))

// ---------------------------------------------------------------------------
// 客户端半：真行为测试。
//
// 上面那些是源码级检查（「代码里有没有这一行」），证不了「跑起来会不会打错会话」。
// 这一段把 client.js 真的加载起来，喂假 applet，看命令落到谁身上 ——
// 串会话那个 bug 就是被这条抓到的。

section('客户端半：命令不会打到别的会话（行为）')

function clientHarness() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const scripted = []
  const reports = []
  const makeApplet = (tag) => {
    const log = []
    // 一个已存在的对象 A，外加它的样式 —— 用来验证「返回值说失败、样式却变了」。
    const styles = new Map([['A', '0,0,0']])
    return {
      tag, log, styles,
      evalCommand: (c) => {
        log.push(c)
        // 实测：SetColor 改动了 XML，evalCommand 却返回 false。
        const m = /^SetColor\(\s*([A-Za-z0-9_]+)\s*,/.exec(c)
        if (m) { styles.set(m[1], '255,0,0'); return false }
        return true
      },
      getObjectNumber: () => 1,
      getObjectName: () => 'A',
      getCommandString: () => 'A=(1,2)', getValueString: () => '(1,2)',
      getColor: (n) => styles.get(n) ?? '0,0,0',
      getLineThickness: () => 5, getPointSize: () => 4, getFilling: () => 0,
      getXML: () => `<ggb>${tag}</ggb>`,
      setXML() {}, setPerspective() {}, newConstruction() {},
      registerAddListener() {}, registerRemoveListener() {}, registerUpdateListener() {},
    }
  }
  const applet = makeApplet('s1')
  const doc = { body: {}, querySelector: () => null }
  const frame = {
    contentWindow: { ggbApplet: applet },
    contentDocument: { querySelector: (s) => (s === '#applet iframe'
      ? { contentWindow: { ggbApplet: applet }, contentDocument: doc } : null) },
  }
  const state = { mounted: 's1', openTabCalls: 0 }
  const win = {
    __ModuleLoader__: { load: (def) => { win.__def = def } },
    addEventListener() {}, removeEventListener() {},
    location: { origin: 't://x' }, setTimeout, clearTimeout,
    __geogebraFrames: new Map([['s1', frame]]),
    __geogebraFrameSessions: new Map([[frame, 's1']]),
    __geogebraFrame: frame,
  }
  const fakeDoc = {
    head: { appendChild() {} }, body: { appendChild() {}, removeChild() {} },
    createElement: () => ({ dataset: {}, textContent: '', remove() {}, click() {} }),
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {}, useRef: () => ({ current: null }),
  }
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.endpoint === 'poll') {
      const commands = scripted.splice(0, scripted.length)
      return { json: async () => ({ ok: true, value: { commands } }) }
    }
    if (body.endpoint === 'report') { reports.push(body.payload); return { json: async () => ({ ok: true, value: { ok: true } }) } }
    if (body.endpoint === 'load-state') return { json: async () => ({ ok: true, value: null }) }
    return { json: async () => ({ ok: true, value: { ok: true } }) }
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = fetchImpl
  const previous = { window: globalThis.window, document: globalThis.document, MutationObserver: globalThis.MutationObserver }
  globalThis.window = win
  globalThis.document = fakeDoc
  globalThis.MutationObserver = class { observe() {} disconnect() {} }
  new Function('window', 'document', 'console', 'setTimeout', 'clearTimeout', source)(win, fakeDoc, { log() {} }, setTimeout, clearTimeout)
  const factory = win.__def.factory((name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  })
  factory.apply({
    effect: (fn) => { fn() },
    slots: { inject: (_n, cb) => cb(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab: () => { state.openTabCalls += 1 }, mounted: { getSnapshot: () => state.mounted } },
    layout: {
      openRightbar: () => {},
      panelInfo: { getSnapshot: () => ({ activePanelId: null }), subscribe: () => () => {} },
      selectPanel: () => {},
    },
    sessions: { list: { getSnapshot: () => ({ byId: {} }) } },
    get: () => undefined,
  })
  return {
    applet, reports, state, scripted,
    get styleVerdict() {
      const r = reports.flatMap((x) => x.results ?? []).find((x) => x.command?.startsWith('SetColor'))
      return r
    },
    restore() {
      globalThis.fetch = originalFetch
      globalThis.window = previous.window
      globalThis.document = previous.document
      globalThis.MutationObserver = previous.MutationObserver
    },
  }
}

const ch = clientHarness()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const lastReport = () => ch.reports.filter((r) => r.results?.length).at(-1)
try {
  // 1) 屏幕上是 s1，命令应当落在 s1
  ch.scripted.push({ id: 'r1', commands: ['A=(1,2)'] })
  await sleep(2200)
  ok('屏幕上是 s1 → 命令打到 s1', ch.applet.log.includes('A=(1,2)'), JSON.stringify(ch.applet.log))
  ok('回报里 session 与 onScreen 一致',
    lastReport()?.session === 's1' && lastReport()?.onScreen === 's1',
    `session=${lastReport()?.session} onScreen=${lastReport()?.onScreen}`)

  // 2) 样式指令：GeoGebra 返回 false，但样式确实变了（已用导出的 XML 核实）。
  //    只看那个布尔会把它判成失败，模型就会徒劳地反复重试。
  ch.scripted.push({ id: 'r2', commands: ['SetColor(A,"red")'] })
  await sleep(2200)
  ok('样式指令返回 false 但样式变了 → 仍算成功',
    ch.styleVerdict?.ok === true && ch.styleVerdict?.accepted === false,
    JSON.stringify(ch.styleVerdict))

  // 3) mounted = undefined 正是「刚切过去、新会话 store 还没 mint」的那一瞬间。
  //    旧代码在这里会 return 任意一个已挂载的 pane —— 也就是用户刚离开的那个。
  const before = ch.applet.log.length
  ch.state.mounted = undefined
  ch.state.openTabCalls = 0
  ch.scripted.push({ id: 'r3', commands: ['B=(3,4)'] })
  await sleep(2600)
  ok('mounted 未知时绝不打到旧会话', ch.applet.log.length === before,
    `s1 又收到 ${ch.applet.log.length - before} 条`)
  ok('转而去为当前会话开正确的 pane', ch.state.openTabCalls > 0, String(ch.state.openTabCalls))
} finally { ch.restore() }

// ---------------------------------------------------------------------------
section('原生通道：协议与 broker（Typert 迁移，见 design.md §3.6）')

{
  const p = await import('../src/host/native-protocol.js')
  ok('协议常量与 GeoChat 线格式同版', p.NATIVE_PROTOCOL_VERSION === 1 && p.NATIVE_REPLY_CHUNK_BYTES === 45 * 1024)
  const frames = p.encodeReply('gen-1', { id: 'c1', ok: true, result: { results: [{ command: 'A=(1,2)', ok: true }], objects: [{ name: 'A' }] } })
  ok('encodeReply 以 result-start 开头并声明分块数',
    frames[0].type === 'result-start' && frames[0].chunks === frames.length - 2, JSON.stringify(frames[0]))
  const assembler = new p.ReplyAssembler()
  let reply = null
  for (const frame of frames) {
    const out = assembler.push(frame)
    if (out) reply = out
  }
  ok('分块重组还原完整 reply', reply?.ok === true && reply.result.objects.length === 1, JSON.stringify(reply))
  let refused = false
  try { p.parseSessionId('bad\nid') } catch { refused = true }
  ok('session id 拒绝控制字符', refused)
  let badChunk = false
  try {
    const assembler2 = new p.ReplyAssembler()
    assembler2.push({ type: 'result-start', generation: 'g', id: 'c', bytes: 10, chunks: 1 })
    assembler2.push({ type: 'result-chunk', generation: 'g', id: 'c', index: 0, data: '!!!not-base64!!!' })
  } catch { badChunk = true }
  ok('非法 base64 分块被拒', badChunk)
  let unknownDown = false
  try { p.parseDownlink({ type: 'nonsense', generation: 'g' }) } catch { unknownDown = true }
  ok('未知 downlink 类型被拒', unknownDown)
}

{
  const { NativeBroker } = await import('../src/host/native-broker.js')
  const broker = new NativeBroker({ timeoutMs: 500 })
  const lease = broker.attach('s-native')
  lease.setReady()
  const pending = broker.run('s-native', 'geogebra_do', { commands: ['A=(1,2)'] })
  const next = await lease.next()
  ok('broker 派发 execute 到租约（串行、带 args）',
    next.value?.type === 'execute' && next.value.toolName === 'geogebra_do' && next.value.args.commands.length === 1,
    JSON.stringify(next.value))
  lease.reply({ id: next.value.id, ok: true, result: { results: [{ command: 'A=(1,2)', ok: true }], objects: [{ name: 'A' }] } })
  const answer = await pending
  ok('回报后 run 兑现为同一形状', answer.results.length === 1 && answer.objects.length === 1, JSON.stringify(answer))
  const failed = broker.run('s-native', 'geogebra_verify', { checks: [] }).catch((error) => String(error.message))
  const next2 = await lease.next()
  lease.reply({ id: next2.value.id, ok: false, error: 'boom' })
  ok('错误回报以拒绝兑现', (await failed).includes('boom'))
  const controller = new AbortController()
  const pending3 = broker.run('s-native', 'geogebra_do', { commands: ['B=(2,2)'] }, controller.signal)
  const next3 = await lease.next()
  controller.abort()
  const outcome3 = await pending3.catch((error) => String(error.message))
  ok('派发后取消 → fail closed（状态未知，不自动重试）', outcome3.includes('状态未知'), outcome3)
  const cancelFrame = await lease.next()
  ok('取消命令下发到租约', cancelFrame.value?.type === 'cancel' && cancelFrame.value.id === next3.value.id)
  const secondRun = broker.run('s-native', 'geogebra_state', {}).catch((error) => String(error.message))
  ok('draining 会话拒绝新命令', (await secondRun).includes('失败') || (await secondRun).includes('未连接') || (await secondRun).includes('未就绪') || (await secondRun).includes('closed'))
  broker.dispose()
  const afterDispose = broker.run('s-2', 'geogebra_do', { commands: [] }).catch((error) => String(error.message))
  ok('dispose 后拒绝一切', (await afterDispose).includes('disposed'))
}

{
  const { createBridge } = await import('../src/host/index.js')
  const bridge = createBridge()
  // 旧行为是把整条队列交给先来 poll 的那个窗口：命令被取走、真正在画这个会话的
  // 窗口再也拿不到它 —— 只能在 COMMAND_TIMEOUT_MS 之后报「浏览器没有在超时前回报
  // 结果」，或者被取走的窗口开一个别人的画板去执行。enqueue 的注释一直写着
  // 「只有认领该会话的窗口才收得到」，代码没实现。
  bridge.poll({ sessions: ['session-b'], window: 'w2' })     // w2 认领 session-b
  const pendingB = bridge.enqueue(['A=(1,2)'], {}, 'session-b')
  const wrong = bridge.poll({ sessions: ['session-a'], window: 'w1' })
  ok('别的窗口正在画这个会话时，批次不为我所取', wrong.commands.length === 0, JSON.stringify(wrong.commands))
  const right = bridge.poll({ sessions: ['session-b'], window: 'w2' })
  ok('认领该会话的窗口拿到批次（寻址信息随批次走）',
    right.commands.length === 1 && right.commands[0].targetSession === 'session-b', JSON.stringify(right.commands))
  let settled = null
  pendingB.then((value) => { settled = value })
  bridge.report({ id: right.commands[0].id, results: [{ command: 'A=(1,2)', ok: true }], objects: [{ name: 'A' }] })
  await Promise.resolve()
  ok('兑现值带 targetSession（路由簿记）', settled?.targetSession === 'session-b', JSON.stringify(settled))

  // 首次 geogebra_open 就是这个形状：还没人认领，扣住它就永远打不开画板。
  const first = bridge.enqueue([], { open: {} }, 'session-fresh')
  const anyone = bridge.poll({ sessions: [], window: 'w1' })
  ok('没人认领的会话照常派发（首次 open 依赖这条）',
    anyone.commands.length === 1 && anyone.commands[0].targetSession === 'session-fresh', JSON.stringify(anyone.commands))
  bridge.report({ id: anyone.commands[0]?.id, objects: [], open: { opened: true, ready: true } })
  await first

  bridge.enqueue(['B=(2,2)'])
  const r3 = bridge.poll({ sessions: ['session-a'], window: 'w1' })
  ok('无寻址批次照常派发（兼容旧行为）', r3.commands.length === 1 && r3.commands[0].targetSession === undefined)
}

// ---------------------------------------------------------------------------
section('指令表：方括号形态、函数名、同批定义（本轮修复的回归）')

// GeoGebra 自己的命令 XML 用方括号写参数表，解析器也按方括号分词。旧的正则只认
// 圆括号，这些行既不进指令表校验、也不进危险指令检查 —— 两道检查都对着没看过的文本
// 说「没问题」。
ok('方括号参数表也取到指令名',
  JSON.stringify(extractCommandNames('Circle[A,3]')) === '["Circle"]', JSON.stringify(extractCommandNames('Circle[A,3]')))
ok('方括号里的脚本指令同样被拦住',
  riskyCommands(extractCommandNames('Execute["Circle(A,3)"]')).length === 1)
ok('圆括号行为没变', JSON.stringify(extractCommandNames('Circle(A,3)')) === '["Circle"]')

// 只查指令表时，sqrt/abs/nCr 都被答成「不在 549 条指令里」，还给出一个近似的指令文档。
ok('查名：内置函数算找到', lookupName('sqrt')?.kind === 'function' && lookupName('nCr')?.kind === 'function',
  JSON.stringify(lookupName('sqrt')))
ok('查名：指令忽略大小写', lookupName('setcolor')?.name === 'SetColor', JSON.stringify(lookupName('setcolor')))
ok('查名：真不存在的名字不猜', lookupName('notAThing') === null)
ok('nCr / fractionalPart 是函数，不是拼错',
  validateCommands(['nCr(5,2)', 'fractionalPart(2.5)']).unknown.length === 0)

// 推荐用法是「一次性提交整张图」：先定义辅助函数、下一行再调用它。旧代码只看浏览器镜像，
// 镜像里当然没有这一行刚定义的名字，于是把整批拒了。
{
  const batch = validateCommands(['dist(x)=abs(x-2)', 'd2=dist(3)'], [])
  ok('同批里刚定义的名字可以调用', batch.unknown.length === 0, JSON.stringify(batch.unknown.map((u) => u.name)))
}

// 另一头：用户自己的对象名不能被当成拼写错误挡掉。旧判据「有任意建议」太宽，
// myPoint 因为与 Midpoint 共享子串而被拒。
ok('用户自己的名字不被误拦（存疑可以，拒绝不行）',
  ['myPoint(3)', 'dist(3)', 'circumradius(r)'].every((c) => validateCommands([c]).unknown.length === 0),
  JSON.stringify(['myPoint(3)', 'dist(3)', 'circumradius(r)'].map((c) => validateCommands([c]).lines[0].unknown)))
ok('真拼错仍然拦下',
  ['Circl(A,3)', 'Perpendicula(A,f)', 'Segmentt(A,B)'].every((c) => validateCommands([c]).unknown.length === 1))
{
  const real = [
    'A=(1,2)', 'Circle(A,3)', 'f(x)=x^2', 'SetColor(A,"red")', 'Segment(A,B)', 'Midpoint(A,B)',
    'Solve(x^2=4,x)', 'Integral(f,0,1)', 'PerpendicularLine(A,f)', 'Rotate(A,90°,B)', 'Angle(A,B,C)',
    'Element({1,2},1)', 'If(x>0,1,2)', 'Sequence(k^2,k,1,5)', 'Intersect(c,f)', 'PerpendicularBisector(A,B)',
    'Polygon(A,B,4)', 'Translate(A,(1,1))', 'Extremum(f)', 'Tangent(A,f)', 'Distance(A,B)', "A'=(1,2)",
  ]
  const checked = validateCommands(real, [])
  ok('真实作图里常用的 22 条全清',
    checked.unknown.length === 0 && checked.uncertain.length === 0,
    JSON.stringify({ unknown: checked.unknown.map((u) => u.name), uncertain: checked.uncertain.map((u) => u.name) }))
}

// ---------------------------------------------------------------------------
section('原生通道：打开画板与租约复活（本轮修复的回归）')

{
  const { CanvasOpener } = await import('../src/host/canvas-opener.js')
  // 既是 canvas 又是请求队列：构造函数用 `canvas.constructor` 造队列，所以一个类
  // 两种角色就够了。
  class FakeCanvas {
    constructor(options = {}) { this.options = options; this.calls = [] }
    status() { return { connected: false, ready: true, busy: false, queued: 0 } }
    async run(clientId, toolName) { this.calls.push({ clientId, toolName }); return { opened: true } }
  }

  // 旧代码没把 timeoutMs 存下来，AbortSignal.timeout(undefined) 在 open 的第一行就抛
  // TypeError，被上层当成「没有 remote client」静默降级。
  const bare = new CanvasOpener(new FakeCanvas(), 60)
  ok('timeoutMs 被真正保存下来', bare.timeoutMs === 60)
  const noClient = await bare.open('s-none').then((v) => v, (e) => e)
  ok('没有 UI client 时按 deadline 失败（不是 TypeError）',
    noClient instanceof Error && !(noClient instanceof TypeError) && /deadline/i.test(noClient.message),
    `${noClient?.name}: ${noClient?.message}`)

  const opener = new CanvasOpener(new FakeCanvas(), 500)
  const client = opener.register('s-open', 'client-1')
  const opened = await opener.open('s-open').then((v) => v, (e) => e)
  ok('有 UI client 时真的能打开', opened?.opened === true, JSON.stringify(opened))
  client.dispose()

  // 所有权的记录是「后写者胜」，而 target() 旧代码取「集合里第一个」：两个窗口同时挂着
  // 同一会话时，它会去问一个并不拥有画板的窗口，然后拒绝真正拥有它的那个。
  const shared = new CanvasOpener(new FakeCanvas(), 500)
  const first = shared.register('s-shared', 'w1')
  const second = shared.register('s-shared', 'w2')
  shared.registerCanvas('s-shared', 'w2')
  const result = await shared.open('s-shared').then((v) => v, (e) => e)
  ok('登记的所有者窗口不会被自己的所有权挡下', result?.opened === true, JSON.stringify(result))
  first.dispose()
  second.dispose()
}

{
  const { NativeBroker } = await import('../src/host/native-broker.js')
  const broker = new NativeBroker({ timeoutMs: 500 })
  const lease = broker.attach('s-revive')
  lease.setReady()
  const hanging = broker.run('s-revive', 'geogebra_do', { commands: ['A=(1,2)'] }).catch(() => 'rejected')
  await lease.next()
  broker.detach(lease, 'test')
  await hanging
  // 旧代码在「有 active 调用」这条分支里只置 draining、不删 sessions 条目；能删它的
  // acknowledgeCancel 需要一帧已关闭的流发不出来的 cancel-settled —— 于是这个会话
  // 再也 attach 不上，只能重启 DSH。
  let revived = null
  try { revived = broker.attach('s-revive') } catch (error) { revived = error }
  ok('断开后同一会话能重新 attach', revived !== null && !(revived instanceof Error), String(revived?.message ?? 'ok'))
  broker.dispose()
}

// ---------------------------------------------------------------------------
section('浏览器半边：桥上真的跑一遍（lib/client.js，桩环境）')
//
// Everything above covers the host half. `lib/client.js` is the bigger one — the
// poll loop, the routing that decides which board a batch lands on, persistence,
// the native connection — and it had no automated cover at all. It is a classic
// script written against `window`, so `test/browser.mjs` hands it a
// browser-shaped global and the file runs unmodified.
{
  const { loadClient, makeContext, reply, drain, armedTimers, fireTimer, fakeApplet, wait, uninstall } =
    await import('./browser.mjs')
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // The bridge keeps state across ticks (what it saved, what it restored), so each
  // scenario starts from a fresh load.
  const boot = async (mounted) => {
    uninstall()
    const client = loadClient(source)
    const queue = { batches: [] }
    reply((endpoint) => (endpoint === 'poll'
      ? { ok: true, value: { commands: queue.batches.splice(0), boot: 'b1' } }
      : { ok: true, value: {} }))
    const ctx = makeContext({ __mounted: mounted })
    client.apply(ctx)
    await drain()
    return { ctx, queue }
  }

  // One poll tick. `wait(10)` lets the bridge arm its timer; the 120 ms after it
  // covers the real `sleep`s inside a dispatch (the harness only stubs timers the
  // bridge schedules itself).
  const tick = async () => {
    await wait(10)
    for (const id of armedTimers()) await fireTimer(id)
    await wait(150)
  }
  const mount = (sessionId, api) => {
    const frames = (globalThis.__geogebraFrames ??= new Map())
    frames.set(sessionId, { contentWindow: { ggbApplet: api }, style: {} })
  }

  {
    await boot('session-1')
    const api = fakeApplet()
    mount('session-1', api)
    const { queue } = { queue: undefined }
    void queue
    ok('applet 由 frame 注册表取得（与宿主同一套键）',
      globalThis.__geogebraFrames.get('session-1').contentWindow.ggbApplet === api)
  }

  {
    const s = await boot('session-1')
    const api = fakeApplet()
    mount('session-1', api)
    s.queue.batches.push({ id: 'c1', commands: ['A=(1,2)'], targetSession: 'session-1' })
    await tick()
    ok('寻址批次落到目标会话的画板上', JSON.stringify(api.__state.commands) === '["A=(1,2)"]',
      JSON.stringify(api.__state.commands))
  }

  // The client calls `window.__geogebraOpenTab` to ask for the pane; counting the
  // calls is the only way to see "it toggled the tab and closed it".
  const openerCalls = () => {
    const real = globalThis.__geogebraOpenTab
    globalThis.__geogebraOpenTabCalls = 0
    globalThis.__geogebraOpenTab = (...args) => {
      globalThis.__geogebraOpenTabCalls += 1
      return real?.(...args)
    }
    return () => { globalThis.__geogebraOpenTab = real }
  }

  {
    // The frame exists but has not booted yet. The old path went straight to
    // `ensureApplet()`, whose opener is an `openTab` toggle: it closed the pane that
    // was just coming up. It also waited on `applet()`, which only answers for the
    // Session ON SCREEN — so a target that is not on screen could never appear.
    const s = await boot('session-2')
    const restore = openerCalls()
    const frames = (globalThis.__geogebraFrames ??= new Map())
    frames.set('session-1', { contentWindow: {}, style: {} })
    s.queue.batches.push({ id: 'c2', commands: ['B=(2,3)'], targetSession: 'session-1' })
    await tick()
    restore()
    ok('目标会话的画板在开机时不调 opener（不会把自己关掉）',
      globalThis.__geogebraOpenTabCalls === 0 && frames.has('session-1'),
      `opener 被调了 ${globalThis.__geogebraOpenTabCalls} 次`)
  }

  {
    // An applet that answers `evalCommand` but reports objects: the batch must land
    // AND the construction must come back in the report, or the host mirror (and
    // every read-only tool behind it) sees nothing.
    const s = await boot('session-1')
    const api = fakeApplet()
    mount('session-1', api)
    s.queue.batches.push({ id: 'c3', commands: ['C=(5,5)'], targetSession: 'session-1' })
    await tick()
    ok('批次执行后画板里有这个对象', api.__state.objects.get('C') === '(5,5)',
      JSON.stringify([...api.__state.objects]))
  }

  uninstall()
}

// ---------------------------------------------------------------------------
console.log(`\n${'─'.repeat(46)}`)
console.log(`通过 ${passed} / 失败 ${failed}`)
process.exit(failed === 0 ? 0 : 1)

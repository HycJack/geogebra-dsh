# geogebra-dsh 设计文档

> 状态基线：v0.2.1（DSH 0.2.2-rc.5，desktop profile）· 2026-12-04
> 本文档梳理当前设计、参考项目的结论、以及下一阶段的演进设计。
> 配套任务清单见 [TODO.md](./TODO.md)。

---

## 1. 当前设计（v0.2.1 现状）

### 1.1 总体架构

```
┌─ DSH 宿主进程 ─────────────────────────────────────────────┐
│ src/host/index.js（宿主半边，无构建纯 ESM JS）              │
│  · /api/geogebra-dsh        POST 桥通道（info/diag/poll/   │
│    report/changes/save-state/load-state/clear-state）       │
│  · /geogebra-dsh-embed      画板 iframe 页（去 GA 标）      │
│  · /geogebra-dsh-ggb/*      静态资源（prefix 路由，45MB）   │
│  · 10 个模型工具 + 系统提示词注入（仅对开着 pane 的会话）    │
│  · 桥：enqueue 命令队列 ←→ 浏览器 poll/report              │
│  · 持久化：每会话 XML 存档（内存，上限 20 会话/2MB）        │
└──────────────┬──────────────────────────────────────────────┘
               │ HTTP（fetch + 1.2s 轮询）
┌──────────────▼──────────────────────────────────────────────┐
│ lib/client.js（浏览器半边，classic script，无构建）          │
│  · sidebar.panellist 图标（order 20）+ main 占位页           │
│  · sidebarRightTabs 注册 'geogebra' 页签（keepMounted）      │
│  · 图标点击 → 弹回对话 → 打开右侧栏 pane（0.2.2 适配）       │
│  · dock 画板（shell.overlay）—— v0.1.0 后闲置，不再由       │
│    图标/工具触发（sid:null 问题，见 §3）                     │
│  · 桥循环：poll → 在 applet 上执行命令/视角/导出 → report    │
│  · 错误弹窗监听（MutationObserver on .dialogContent）        │
│  · 用户手改检测（listener + 快照 diff，aiDepth 门）          │
│  · 持久化：save/load-state（按 frame 所属会话键）           │
└──────────────┬──────────────────────────────────────────────┘
               │ 同源 iframe（#applet 内层 iframe）
┌──────────────▼──────────────────────────────────────────────┐
│ vendor/GeoGebra HTML5 5.2.888.1（离线内置，非商业条款）      │
│ window.ggbApplet = applet（appletOnLoad 挂到 embed 页）      │
└──────────────────────────────────────────────────────────────┘
```

### 1.2 工具面（10 个）

| 工具 | 作用 | 判定方式 |
| --- | --- | --- |
| geogebra_open | 在右侧栏打开/聚焦画板 | 等 applet 真正就绪（30s 死线）后回报 |
| geogebra_do | 执行命令批次 | evalCommand 布尔 + 对象快照 diff + 错误弹窗捕获，✓/✗ 两态 |
| geogebra_state | 读作图 + 存档诊断 | 空批次快照 + persist 日志 + 路由一致性 |
| geogebra_verify | 核验画出的图满足条件 | 每条 check 求值：passed / failed / unverified 三态 |
| geogebra_screenshot | 截当前帧成图 | 像素帧，不证明数学正确 |
| geogebra_changes | 读用户手动改动 | 宿主镜像（aiDepth 门内不采集） |
| geogebra_view | 切视角 | 视图 DOM 签名前后对比 |
| geogebra_export | 导出 .ggb/XML 落盘 | getBase64 多形态尝试 |
| geogebra_check | 离线指令名校验 | 549 条官方指令表 + 内置函数表 + 编辑距离建议 |
| geogebra_params | 查 App 参数/视角语法 | 离线查表 |

### 1.3 已经踩过并修掉的坑（保持不再犯）

- **DSH 0.2.2 面板语义变更**（2026-11-18 更新后）：`sidebar.panellist` 图标 + `main` 面板 = 中栏完整页面；空 `main` + bounce 翻 dock 画板会表现为「单独弹出一个页面」。已改为：图标点击 → 弹回对话 → `reveal()` 打开右侧栏 pane；`main` 占位页换成带「在右侧栏打开」按钮的 PanelPage 兜底。
- **dock 画板 sid:null**：shell.overlay 槽在新 shell 下不传会话 id，画板 applet 注册在 null 键上，桥接按会话寻址全部落空。dock 已闲置；如果未来恢复 dock，必须先解决槽的 inject 会话传递。
- **两份源码**：安装源在 `dsh-plugins-src/geogebra-dsh`（file: 依赖），node_modules 是副本（非硬链接）。**改动必须落在源码目录再同步**，否则下次安装会冲掉。
- profile 是 pnpm 管理；新增依赖用 `DSH_PREFER_BUNDLED_PNPM=1 pnpm install --dir <profile>`，孤儿包会被移进 `.ignored`。

---

## 2. 参考项目结论（2026-12-01 调研）

### 2.1 Jack7510/ggb-plugins-dsh（离线批处理 + 核验交付管线）

与本项目互补的路线：Agent 写 request.json（原生命令程序 + 声明式核验），headless Chrome 执行，逐条件核验、重载复核、拖动采样，交付 `.ggb + verification.json + preview.png + manifest`。

值得吸收的**核验哲学**（对应 §4 的 geogebra_verify 设计）：

1. **三态判定** `passed / failed / unverified`：相对容差（`tol × max(1, |scale|)`）且带置信带——误差 ≤ limit 过、> 10×limit 败、中间一律 unverified。绝不安把「测不准」当成功。
2. **防套套逻辑**：期望值必须从题设独立推导，不抄上一轮观测；探针表达式必须与声明一致，否则 unverified；表达式必须引用真实作图对象。
3. **依赖证据**：「联动」必须走依赖图（`dependsOn`），不是坐标碰巧重合。
4. **重载复核**：构造保存后重新加载，快照逐字段等价。
5. **失败即阻止交付**：最多 3 次重跑，每次空白 applet；报告明说「数值采样是证据，不是证明」。
6. **交付纪律**：交付目录 + 哈希 + 防覆盖命名（-2/-3）+ HTML 报告。

### 2.2 tiwe0/GeoChat 的 deepseek-harness 插件（实时画板的工程化上限）

与本项目同一路线（实时画板 + 模型工具），三个量级的领先：

1. **传输层**：不用 HTTP 轮询，用 Harness 官方 Typert Remote 双向流（`@deepseek-ai/dsh-typert-protocol`）：hello/ready 握手、generation 租约、correlation id、result-chunk + ack 流控、cancel/settled、按 SessionId 隔离、断线 fail-closed。命令到达是推送，无轮询延迟。其源码 Apache-2.0，可直接参考（`plugins/deepseek-harness/src/native-remote.ts`）。
2. **视觉读回**：`capture_canvas` 截图作为**原生图片附件**返回给模型；`captureFrames` 动画多帧；命令批次后附 `visualCheckHint` 提醒自查。「执行成功 ≠ 视觉验收通过」。
3. **场景读回**：`sceneReport`（视口/像素密度/可见性/样式 XML/依赖——只解析可确认的命名输入，表达式标 unresolved 不冒充完整依赖图）；`checkLayout`（`Corner(text,1/3)` 测真实文字框，报告重叠/越界，明说未覆盖项）。
4. **安全**：拒绝指令目录中标记 `risk:script-execution` 的命令（含中英文别名、嵌套形式），命令搜索一并过滤。
5. **纪律**：工具描述统一「返回/使用/边界」三段式；验收记录明说「fixture 未经过模型 API，不证明模型决策」。

### 2.3 对本项目的定位判断

保持**实时画板**路线（交互、共用画板是本项目价值），吸收两家的**核验与读回**：
当前最大的两块短板——**模型看不到图**（盲画）与**没有数学条件级核验**（✓/✗ 只判定语法与生效，不判定数学正确）——分别由 geogebra_screenshot 与 geogebra_verify 补上。

---

## 3. 演进设计

### 3.1 P0-A：geogebra_screenshot（模型看见画板）

**数据流**：

```
模型调用 geogebra_screenshot
  → 宿主 enqueue {type:'capture'} → 浏览器桥拿到 applet
  → 截图（三层尝试，见下）→ base64 PNG → report 回宿主
  → 宿主 ctx.attachments.saveImages([{data, mediaType:'image/png', name}])
  → canonical value 携带 ImageAttachmentRef（JSON 可序列化）
  → output.render 投影 [{type:'text',...}, {type:'image', attachment: ref}]
  → 模型在工具结果里直接看到图
```

**截图三层尝试**（对齐 exportBase64 的多形态防御，vendor 是 5.2.888.1）：

1. `applet.getPNG(cb, exportScale, transparent)` —— 回调形（5s 超时）；参数默认 `exportScale=1, transparent=false`（深色主题下白底更可读，由参数可选）。
2. **画布合成**：在 applet 文档里找到 EuclidianView 容器，把其中按 DOM 顺序堆叠的全部 `<canvas>` 合成到一张离屏 canvas，`toDataURL('image/png')`。字体与 JS 绘制不污染 canvas，同源安全。
3. 都失败 → 文本结果如实说明该 build 不支持截图（不伪造成功）。

**边界（写进工具描述）**：截图是当前帧；不证明数学正确性；文字标签如果是独立 layer 需要合成路径覆盖；导出前建议先 `ZoomIn` 到合适视野。

### 3.2 P0-B：geogebra_verify（数学条件级核验）

**参数**：`checks: [{ label?, expression, expected: number|boolean, tolerance? }]`

**执行**：浏览器桥逐条：
- 防套套逻辑（宿主侧先查）：`expression` 必须引用至少一个已知作图对象（knownObjectNames 镜像），否则该条直接 `unverified`，注明「表达式未引用任何作图对象（疑似套套逻辑）」。
- 在 applet 上建临时对象 `__ggbv_i=<expression>`（evalCommand），settle 后 `getValue`（数值）/`getValueString`（布尔），`finally` 里 `Delete` 临时对象（删除失败再补一次）。
- 三态对比：数值 `|actual-expected| ≤ tol×max(1,|expected|)` → passed；> 10× → failed；否则 unverified（含求值错误/对象未定义）。布尔精确相等。

**canonical value**：`{ results: [{label, expression, expected, actual, status, note?}], objects }`；文本渲染逐条 ✓/✗/? + 期望 vs 实际。

**工具描述纪律（对齐参考项目）**：期望值必须**先算后写**、从题设独立推导；本工具判定的是「画出的图满足你声称的条件」，不判定原题解出；无样本扫描，不构成一般性证明（P2 的拖动采样补这一层）。

### 3.3 P1：风险命令拦截

catalog 指令表加 `risk: 'script-execution'` 标记（至少：`Execute`、`RunClickScript`、`RunUpdateScript`；实现时以目录实有名字为准，含中文别名如果目录收录）。`geogebra_do` / `geogebra_check` 遇到即拒绝并说明原因（applet 内可执行脚本，属于注入面）。

### 3.4 P1：场景读回增强（geogebra_state → sceneReport）

在 state 快照上补：主视口范围（`getGraphicsViewMinX` 等）、每个对象的可见性（`getVisible`）、颜色/线宽已在 style 里。**诚实边界**：依赖只报「可确认的命名输入」，解析不出就标 unresolved，不冒充完整依赖图。

### 3.5 open_canvas 语义与多窗口防护（已实现，HTTP 桥上）

对齐 GeoChat 的 `geochat_open_canvas` 语义，但不需要 Typert：

- **`geogebra_open` 工具**（第 10 个）：`enqueue([], {open:{}})` → 客户端复用 `ensureApplet`（打开 pane + 等待 applet 挂载，30s 死线）→ 回报 `{open:{opened:true, ready:true}}` 或带原因的失败。重复调用只展开/聚焦，不清空作图。
- **多窗口防护**：每个页面加载生成 `PAGE_ID`，随 poll 上报；宿主按会话记录存活窗口声明（`windowClaims`，2×CLIENT_ALIVE_MS 过期）。同一会话被 ≥2 个存活窗口轮询时（桥是进程全局的，双轮询会把每批命令在两个画板各执行一次），**enqueue 直接拒绝**并说明哪些会话冲突 —— 不替用户选赢家。

### 3.6 Typert Remote 迁移工作包（P1，可行，独立设计）

**可行性结论：可行。** 依据（GeoChat 源码逐文件核实 + 本机运行时确认）：

- 宿主侧：`@deepseek-ai/dsh-typert-protocol` / `dsh-typert-registry` 在本机组合里已激活（`include:typert` / `typert-loader` / `typert-gateway`），profile shim 可解析 `@deepseek-ai/*` 导入。GeoChat 的三件套（native-protocol.ts 16KB / native-broker.ts 452 行 / native-remote.ts 252 行）是 Apache-2.0 完整参考，可移植 + NOTICE。
- 工具侧形状已明确：`sessionId(exec)` 取 `exec.agent.id` → `broker.run(sessionId, toolName, args, exec.signal)`；协议贡献声明服务 schema，typert-loader 挂载。
- **客户端是关键约束**：GeoChat 的 client 是 esbuild 打包，把 typert 客户端库**打进 bundle**（`ctx.remote.$mount(contribution)` 来自注入的 `dsh-api-gateway`，`remote[namespace].connect(sessionId, clientId)` 返回可迭代的 RemoteStreamHandle）。本项目客户端是**无构建 classic script**，两条路：
  1. **实验优先**：验证浏览器模块表是否可 `require('@deepseek-ai/dsh-typert-protocol')`（把该包加进 `dsh.client.inject` 试一次）——若可，保持无构建，手工移植客户端握手（hello/ready、generation、ack）。
  2. 若不可：给客户端加 esbuild 步骤，照 GeoChat 打包。结束「无构建」纯度，但这是被真机验证过的路径。
- 版本风险：GeoChat 验收在 0.2.0-rc.2，本机 0.2.2-rc.5 —— 移植时对着本机 app.asar 里的包源码核对 API。
- 迁移策略：新旧通道**共存**（协议版本字段区分），工具先走 Typert、失败回落 HTTP 桥，跑稳一轮再删轮询。
- 收益：命令推送到达（去掉 1.2s 轮询 + 每条 settle）、真取消/超时语义、大结果分块 + ack、断线 fail-closed。

### 3.7 P2（本期不做，留档）

- 拖动采样核验（interactions 声明 + 采样后逐条件复验）——需要客户端拖动模拟，设计后再做。
- 导出交付物（preview.png + 核验报告 + manifest + 防覆盖命名）。
- 布局检查（Corner 测文字重叠）、动画帧捕获。
- 多宿主分发（release tgz + sha256 + locale + manifestVersion）。

---

## 4. 兼容性与约束

- **载体**：desktop profile（Web 视图）。客户端半边改动刷新页面生效；宿主半边改动重启 DSH。
- **许可**：`vendor/GeoGebra/` 仅限非商业用途、需署名；插件自身代码与参考实现（Apache-2.0 的 GeoChat 片段若被引入，需保留其版权声明）。
- **两份源码同步纪律**：所有改动先落 `dsh-plugins-src/geogebra-dsh`，再同步到 profile node_modules 副本；`install.mjs` 是新机器的一键安装（含 workbuddy 依赖）。
- **验收**：`node test/run.mjs`（零依赖 50 项）必须全绿；UI 行为按「重启/刷新 → 点图标 → 画图 → 截图/核验」人工路径过一遍。

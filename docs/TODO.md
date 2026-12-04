# geogebra-dsh TODO

> 配套设计见 [design.md](./design.md)。状态：`[ ]` 待办 · `[x]` 完成 · `[-]` 搁置（含原因）
> 纪律：改动先落本源码目录 → 同步 profile node_modules → `node test/run.mjs` 全绿 → 人工路径验收。

## P0 — 本期（2026-12-01 起）

### P0-A geogebra_screenshot：让模型看见画板
- [x] 宿主：注册第 8 个工具 `geogebra_screenshot`（参数 `transparent?`、`exportScale?`），走桥 enqueue `{type:'capture'}`。
- [x] 宿主：注入 `attachments` 服务，收到 PNG base64 后 `saveImages` 得 `ImageAttachmentRef`，canonical value 携带引用；`render` 投影 `text + {type:'image', attachment}` 内容块。
- [x] 客户端：截图三层尝试——`getPNG(cb, scale, transparent)`（回调形 5s 超时）→ applet 文档内 EuclidianView 多 canvas 合成 `toDataURL` → 如实报「不支持截图」。
- [x] 修复首版落空（真机验收暴露）：vendored build 5.2.888.1 **没有 `getPNG`**，只有 `getPNGBase64(scale, transparent, dpi, copyToClipboard, toGraphics)`——同步返回**裸 base64**（GWT 内 `substr(22)` 剥掉 data URL 前缀）；合成兜底也不再信任容器类名（本 build 是 `.EuclidianPanel`，`.euclidianView` 选择器落空）。新顺序：getPNGBase64 四种形状 → getPNG 回调（兼容其它 build）→ 全 canvas 模态尺寸合成。
- [x] 客户端：capture 结果走 `report` 通道（`export` 字段并列新增 `capture`），总超时沿用 COMMAND_TIMEOUT_MS。
- [x] 工具描述按「返回/使用/边界」写明：当前帧、不证明数学正确、建议先调整视野。
- [x] 验收（2026-12-01 真机）：真实会话画三角形 → geogebra_screenshot → 模型看到图并通过。✅

### P0-B geogebra_verify：数学条件级核验
- [x] 宿主：注册工具 `geogebra_verify`（参数 `checks[{label?, expression, expected:number|boolean, tolerance?}]`）。
- [x] 宿主：防套套逻辑预检——expression 必须引用至少一个已知作图对象（knownObjectNames），否则该条 `unverified` + 原因。
- [x] 客户端：逐条 `evalCommand("__ggbv_i=<expression>")` → settle → `getValue`/`getValueString` → 清理临时对象（evalCommand Delete + deleteObject 兜底），清理后重置基线。
- [x] 双侧：三态判定——数值相对容差（默认 1e-6，`|d|≤tol·max(1,|expected|)` 过，>10× 败，中间 unverified）；布尔精确。
- [x] 工具描述写明：期望值先算后写、从题设独立推导；本工具判定「图满足声称的条件」，不判定原题解出；无采样不构成一般性证明。
- [ ] 验收（**待真机**）：画圆周角题 → verify `central-2*inscribed==0`（passed）、`central==90°`（failed）、无对象引用表达式（unverified）、临时对象清理后对象数复原。

### P0-C 风险命令拦截
- [x] catalog：`RISKY_COMMANDS`（`Execute` / `ExecuteBatch` / `RunClickScript` / `RunUpdateScript`）+ `riskyCommands()` 辅助。
- [x] `geogebra_do` 遇 risk 命令拒绝（无 allowUnknown 旁路）；`geogebra_check` 输出 ⚠ 风险提示。
- [x] 探针验证：Execute / RunClickScript 被标记，SetColor / A=(1,2) 不误伤。
- [ ] 验收（**待真机**）：`geogebra_do ["Execute({\"A\":\"B\"})"]` 被拦，正常指令不受影响。

### P0-D open_canvas 语义 + 多窗口防护 + 按会话寻址（2026-12-01）
- [x] `geogebra_open`（第 10 个工具）：`{open:{}}` 批次 → 客户端复用 ensureApplet 等待 applet 真正就绪 → `{open:{opened:true, ready:true}}`；失败带 opener 的具体原因（无会话在屏 / 列未就绪）。**真机验收通过 ✅（opened:true, ready:true）**。
- [x] 多窗口防护：页面生成 `PAGE_ID` 随 poll 上报；宿主按会话记录存活窗口声明（2×CLIENT_ALIVE_MS 过期修剪）；同一会话 ≥2 个存活窗口时 **enqueue 拒绝**（防双轮询双执行），旧客户端不报 window 时行为不变。
- [x] **按会话寻址（用户实测脱钩缺陷的根治）**：工具入队带 `targetSession = exec.agent.id`；poll 只派发给声明拥有该会话的窗口；客户端对寻址批次**直接用目标会话的 frame**（keepMounted 保活），不再看屏幕——会话 A 的绘图永远落在 A 的画板上，切到会话 B 也不会脱钩；超时信息指名目标会话；describeRouting 区分「按目标路由（正常）」与「串会话（⚠）」。
- [x] 回归 74/74（新增：寻址扣留/派发、兑现带 targetSession、无寻址兼容）。
- [ ] 验收（**待真机**）：会话 A 画图 → 切到会话 B → A 会话里继续 geogebra_do → 图落在 A 的画板（state 显示「按目标会话路由」）；geogebra_verify 三态（passed/failed/unverified）；`Execute` 拦截。

### 回归
- [x] `node test/run.mjs` 57/57 全绿（含工具数断言 7→9、vendor 路径断言的 Windows 分隔符修复）。

## P1 — 下一期

- [ ] **Typert Remote 迁移工作包**（进行中，见 design.md §3.6）：
  - [x] 2026-12-01：宿主侧移植完成——`src/host/native-protocol.js`（帧编解码+描述符）、`native-broker.js`（每会话租约/串行队列/fail-closed）、`canvas-opener.js`（open_canvas 语义+多窗口归属）、`native-remote.js`（TypertRemoteService + 双通道流桥，typert 基类惰性动态导入保测试可跑）；工具路由 `driveBrowser()` 按 `config.transport`（默认 `poll`）分流；`geogebra_do/state/verify/screenshot/view/export/open` 十个工具全部接通；Apache-2.0 署名 NOTICE.md；回归 70/70。
  - [x] 客户端集成（2026-12-01）：客户端 inject 加 `remote`；`ctx.remote.$mount(REMOTE_CONTRIBUTION)` 挂载客户端面；`ctx.inject(['remote','remote.geogebraCanvas'])` 取命名空间客户端；每个挂载画板的会话建立 `connect` 流（hello/ready、execute 分发到现有 runner、分块回包 + ack、cancel/close 语义）；协议编解码子集内联进 client.js（页面 require 不到宿主文件）；`native.bridge.getRunners()` 复用 poll 路径的全部 runner；挂载全程防御式（无 remote 服务的页面降级 poll-only）。
  - [x] 灰度开关：profile cordis.patch.yml `geogebra-dsh.config.transport: remote`（回退 = 删该块）；宿主 geogebra_open 在 remote 模式下 opener 失败自动回落 poll open。
  - [x] 真机验收（remote 模式）：diag 出现 `remote-mounted`/`remote-scope`/`native-connect`；geogebra_do/verify/open 全链路走 Remote 通道；跑稳后删 poll 桥。
- [x] **全量代码审核（2026-12-01，v0.2.0）**：
  - 修复：verify 临时对象改碰撞安全标签 + 仅创建成功才删除（防误删用户同名对象）；
  - 修复：resolveTargetApplet 先判后开（目标≠屏幕时不再先开错画板再拒绝）；
  - 修复：remote 模式镜像失联——driveBrowser 经 bridge.noteMirror 回写 objects/session/onScreen（否则套套逻辑预检与路由诊断在 remote 下失效）；
  - 移除：dock 画板整套休眠机构（~320 行，git 历史可复活）；面板入口行为不变（reveal）；
  - 一致性：README 工具表 7→10、transport 配置文档、版本 0.1.0→0.2.0；
  - 回归 73/73，零残留引用。
- [x] **浏览器半边终于有测试了**：`test/browser.mjs` 搭一个假 `window`（`__ModuleLoader__`、React 桩、fetch 跳转宿主端点、可手动触发的定时器）让 `lib/client.js` 原样加载，跑真实的 poll 循环。用例：寻址批次落到目标会话的画板、**目标画板在开机时不调 opener**（旧代码必调一次 `openTab`，等于把刚起来的 pane 关掉）、批次执行后对象进构造。opener 这条做过反证——把 `resolveTargetApplet` 换回旧实现它立刻失败（opener 被调 1 次）。
- [x] 顺带修掉 `resolveTargetApplet` 的另一半：**目标会话不在屏幕上时旧代码根本不可能成功**——它等的是 `applet()`，而 `applet()` 只回答「屏幕上那个会话」的 applet；「不在屏幕上」的分支永远走不到，只会白等 5 秒。现在先按 frame 注册表取，只有注册表里没有该会话的帧时才要求它在屏幕上并打开。回归 95/95。

### P0-G 真机验收（2026-12-04，transport=remote）

- [x] `geogebra_open` / `geogebra_do` / `geogebra_state` / `geogebra_screenshot` 全链路实跑通过：6 条命令输入（以 AB 为直径的圆 + 圆上点 C），构造读回 9 个对象，截图 297×486 目视正确（∠ACB=90°、两腰 =√2）。
- [x] **`geogebra_verify` 的 `expected` 只认 number/boolean 是缺陷**：模型把数字写成字符串是常态（`"expected": "1.4142"`），而带引号的数字就是那个数字。旧代码判形状不判值，一次诚实的核验变成 `unverified`，读起来像「图画得不对」，可其实一个字都没比过。真机上连发 4 次全部命中这条，就是这么被发现的。现改为 `coerceExpected()`：数字 / 布尔 / 数字字符串 / `"true"` `"false"` 都读成值，真正无值的形状仍拒判，且消息里报出**实际收到的类型和内容**。反证过：换回旧写法，两条新用例立刻红。
- [x] 重启 DSH 后**已在新宿主上复验**：四条字符串期望值全部 `passed`（∠ACB=π/2、|CA|=|CB|=√2、C 在圆上）；纯常量表达式仍被拒判；`"abc"` 被拒并报「实际收到 字符串 "abc"」。反套套逻辑门禁没被削弱。
- [x] **只有 remote 通道会自动回落**，而且现在会说明原因：冷启动那次 `geogebra_open` 返回「原生通道这次没用上，已回落到轮询通道：GeoGebra canvas was not ready before the opening deadline」。这正是本轮修复的效果（以前静默降级）。回落本身可用，画板随后正常。
- [ ] **pane 自卸：已确认现象，机制未证实。** diag 同一页面、同一 onScreen 会话下，`frames` 由 1 条变 0 条只隔 4 秒（09:52:36 → 09:52:40），随后 `geogebra_screenshot` 报「没有已连接的浏览器端」；再 `geogebra_open` 一次就能连上并截图成功。已排除：`CanvasOpener` 超时只是抛错、不清理画板（`canvas-opener.js` 的 catch 分支仅转译错误）。待证：客户端 remote 挂载失败/中止时的 cleanup 是否拆了 frame，或回落路径二次 `reveal` 把已开的面板 toggle 关掉。**下一步**：在客户端 frame 卸载处加一条带原因的 diag 事件，再复现一次即可定位——需要再重启一次才能取到。
- [ ] **卸载时 `保存 未完成 —— 没有 applet`**：重启后仍出现（17:52:39），但当时画板本来就没内容，未见丢图；「编辑后立刻关 pane」这条路径仍未验证。
- [ ] 场景读回增强：`geogebra_state` 补主视口范围、对象可见性；依赖只报可确认的命名输入，解析不出标 unresolved。（design §3.4）
- [ ] persist 日志轮转：宿主持久化落盘（当前仅内存，重启丢），上限与淘汰策略对齐 constructions。
- [ ] dock 画板复活评估：若恢复，必须先解决 shell.overlay 槽不传 sessionId 的问题（sid:null），否则继续闲置。
- [ ] 工具描述全量重写为「返回/使用/边界」三段式（对齐参考项目纪律）。
- [ ] `geogebra_check` 升级为可搜索的命令目录（对齐 geochat_search_commands：关键词/中文别名/语法/示例）。

## P2 — 留档（设计后再动）

- [ ] 拖动采样核验：interactions 声明 + 采样后逐条件复验（对齐 ggb-plugins 的 sampled scope）。
- [ ] 导出交付物：preview.png + verification 报告 + manifest + 防覆盖命名（-2/-3）。
- [ ] 传输通道升级：HTTP 轮询桥 → 官方 Typert Remote 双向流（参考 GeoChat native-remote.ts，Apache-2.0）。
- [ ] 布局检查：`Corner(text,1/3)` 测文字重叠/越界。
- [ ] 动画帧捕获 captureFrames。
- [ ] 多宿主分发：release tgz + sha256 + locale + dsh.manifestVersion。

## 已完成（本期之前）

- [x] DSH 0.2.2 面板语义适配：图标点击 → 右侧栏 pane；main 占位页兜底；reveal 诊断事件。（2026-12-01）
- [x] workbuddy 打包为 geogebra-dsh 依赖，一键安装 install.mjs；dsh-hiklink-bridge 抢救为受管依赖。（2026-12-01）

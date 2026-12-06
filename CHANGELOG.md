# Changelog

## 0.3.3

### 极速瘦身优化（大幅降低每步延迟与模型往返轮次）
- perf(desktop): `pc_computer` / `pc_screen` 默认长边由 `1600` 调优至 `1280` + PNG `deflateLevel=1`（截图编码提速 ~42%，传图体积减少 ~35%）；`settleMs` 降至 `100ms`、`waitStable` 改为按需开启、批处理步间延迟降至 `35ms`
- perf(browser): `pc_browser_tabs(action: "open" | "adopt_active")` 默认自动附带首屏精简 `@bRef` 快照，直接砍掉一整轮 LLM 往返
- perf(browser): Chrome 扩展 `tabs.open` / `page.navigate` 改用事件驱动 `waitForTabComplete`（告别 700~900ms 盲等），虚拟 AI 光标滑行压缩至干脆利落的 `180ms` + `70ms` 水波纹
- perf(snapshot): 快照默认上限瘦身至 `80` 个视口优先元素 + `1600` 字符预览、剔除冗余默认字段，约减少 40% 快照 JSON Token
- feat(prompts): 强化 `pc_computer` 与 `pc_browser_act` 工具描述，引导模型合并批量操作

## 0.3.2

### Muse / WorkBuddy 同款页面可视化 + 断线重连根治
- feat: Chrome 扩展向受控标签页注入独立 Shadow DOM 可视化覆盖层：
  - 网页四周 **青色呼吸发光光圈**
  - 平滑移动的 **AI 悬浮虚拟光标 + 点击波纹扩散动效**
  - 顶部磨砂玻璃悬浮控制条（实时显示操作文本 + 一键 **「接管」/「停止」** 按钮，通过 CDP `Runtime.addBinding` 直连 Service Worker，支持严格 CSP 页面）
  - 快照与截图自动忽略/避让覆盖层，拖出分组、点击接管或断开时自动销毁
- fix: 根治 MV3 Service Worker 唤醒后因未先 `loadConfig()` 导致断线不再自动重连的 Bug，并在 `onStartup`/`onInstalled`/`onActivated` 及侧边栏打开时自动重连
- fix: `pc_browser` 兼容层 `click`/`type` 完整接入 `extension` 通道，避免意外回退 Playwright

### Codex 级稳态桌面 HUD（彻底告别一闪一灭）
- feat: `bin/indicator.ps1` 会话活跃窗口由 5s 提升至 **45s 双态常驻**：执行期（0~4s）橙灯显示具体中文动作，模型思考期（4~45s）平滑切换为脉冲蓝灯常驻不闪烁；新增 **「接管」/「恢复 AI」/「× 隐藏」** 按钮
- feat: 新增 4px 透明点击穿透的 **Codex 风格桌面边缘发光边框**（设 `PC_INDICATOR_BORDER=0` 可关闭）
- feat: 截屏与观察调用同步刷新活跃状态，保持整个 Observe → Think → Act 闭环稳态显示

## 0.3.1

- feat: `pc_computer` 新增 `stopOnWindowChange`（指定 `targetWindow` 时默认开启），批量动作中途前台窗口意外切换时立即中止剩余步骤（`FOREGROUND_WINDOW_CHANGED`），并在文档中明确批量操作的 **Fail-Fast（遇错即停）** 语义
- security: `pc_browser_tabs` 新增 `rotate_token` 一键轮换并立即吊销旧 WebSocket Token；新增 `PC_BROWSER_EPHEMERAL_TOKEN=1` 每次启动生成临时 Token；写入 `browser-bridge.json` 时自动通过 Windows `icacls` 限制为仅当前用户读写
- docs: README 优先提供 GitHub Release `.tgz` 一键安装配置，避免与未同步的 npm 旧版混淆
- test: 补充 `stopOnWindowChange` 与 `rotateToken` 自动化单元测试

## 0.3.0

### Codex-Grade Computer Use
- feat: 新增 `pc_computer` 工具 —— 单次调用执行批量桌面动作（最多 25 步），自动检测画面稳定并回传最新截图附件
- feat: 统一坐标系支持（`coordSpace: "screenshot" | "normalized" | "physical"` 及 `markId`），模型可直接按所见 PNG 像素或 `0..1000` 坐标操作，插件自动换算 DPI 与多显示器偏移
- feat: 补齐点模式动作空间：`scroll`（支持水平/垂直滚轮与目标点）、`triple-click`、`middle-click`、`mouse-down` / `mouse-up`、修饰键点击（`modifiers`）、`zoom` 局部放大（带像素网格）
- feat: `pc_screen` 新增后台无焦点截窗 `captureMode: "background"`（`PrintWindow` + `PW_RENDERFULLCONTENT`）与坐标网格 `grid: true`
- fix/perf: `annotatedScreen` 改为纯内存 RGBA 绘制（<50ms，移除 PowerShell `System.Drawing` 依赖），并完整返回 `marks[]`（`id -> ref / role / name / center / shotCenter`）映射表
- perf: `pc_display`、`pc_clipboard` 及 `pc_app` 窗口操作全部迁至原生 `koffi` Win32 API（`EnumDisplayMonitors` / `GetDpiForMonitor` / `CF_UNICODETEXT` / `MoveWindow` / `ShowWindow` / `PostMessageW`）

### Muse-Grade Dual-Channel Browser Agent
- feat: 新增 `extension/`（**DSH Muse Browser Bridge** Chrome MV3 扩展 + 侧边栏控制面板）与零依赖 RFC 6455 本地认证 WebSocket 桥（`lib/browser/ws-server.js`），实现复用真实 Chrome 登录态、青色 `DSH Agent` 专属 Tab Group 隔离、后台 `chrome.debugger` CDP 操控不抢焦点、拖拽出分组/点击 Take Control 立即断连
- feat: 新增常驻多标签 Playwright/CDP 会话引擎（`lib/browser/playwright-session.js`）与双通道路由器（`lib/browser/manager.js`）
- feat: 新增 `pc_browser_tabs`、`pc_browser_snapshot`、`pc_browser_act` 工具 —— 支持穿透 Shadow DOM / 同源 iframe 的 `@b1..@bN` 语义快照、页内密码框/敏感字段脱敏、特权页面硬黑名单、原生级可信输入与自动回传快照/截图
- perf: 保留 `pc_browser` 完全向后兼容，底层切换为常驻会话复用

### Sentinel Safety & Human-in-the-Loop
- feat: 新增 `lib/sentinel.js` —— 中英文双语 L2 高危动作识别（窗口标题 + URL + 元素文本）与交互式人工审批门（支持弹窗与 Chrome 侧边栏同步审批，设 `PC_SENTINEL_MODE=block` 可退回严格硬拒绝）
- feat: 新增 `pc_handoff` 工具，用于验证码、扫码登录、2FA 场景下保持会话挂起等待人工完成
- feat: 升级 `bin/indicator.ps1` 为不抢焦点的交互式状态微控制台（新增 `Pause/Resume` 与 Handoff `Done` 按钮）
- test: 新增 `test/win-tools.test.js` 自动化测试套件

## 0.2.3

- feat: 屏幕活动指示灯 `bin/indicator.ps1` —— 置顶、点击穿透、不抢焦点的小条；AI 操作时显示 "AI is operating this PC"，暂停时变灰，5 秒无动作自动隐藏；设 `PC_INDICATOR=0` 可关闭
- feat: 指示灯支持**任务标签**（`%DSH_HOME%/cua.task`）—— 长任务（生图、下载）期间常亮并显示当前步骤，最长 30 分钟
- feat: `pc_app` 的 `resize` 新增可选 `x`/`y`，可把目标窗口摆到指定位置（分屏作业）
- chore: 删除未被引用的 `lib/cua/engine.js` 与 `safety.js`（约 22 KB 死代码，注释仍描述已放弃的 dryRun/confirm 与多步宏）
- docs: `lib/core.js` 全部导出函数补齐 JSDoc，把 ref 过期、windowId 两种形式、`headed` 策略、DPI 等踩坑点写进代码注释
- docs: README 新增「使用备注」一节，汇总 10 条实战注意事项

## 0.2.2

- fix: `pc_clipboard` 读取非 ASCII 文本（中文、emoji）不再乱码
- fix: `pc_snapshot` / `pc_find` 的 `windowId` 可直接使用 `pc_window` 返回的 HWND（数字形式），也接受 CLI 的 `w-<hwnd>` 形式
- feat: `pc_window` 每项新增 `cliId` 字段
- docs: README 精简；工具描述补充 `windowId` 取值说明与 `pc_act.headed` 的用途

## 0.2.1

- docs: 整理安装、打包与第三方许可段落

## 0.2.0

- 首个公开版本：15 个 `pc_*` 工具，覆盖无障碍快照/查找/读取/操作、按键、截图（含无障碍框标注）、显示器信息、窗口管理、浏览器 DOM、进程内等待、应用管理、剪贴板、通知与急停开关
- 自包含分发：内置 cua 库、agent-desktop 二进制（Apache-2.0，未修改）与浏览器 CLI

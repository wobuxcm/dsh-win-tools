# @wobuxcm/dsh-win-tools

Windows 桌面控制 + 浏览器智能体插件（DeepSeek Harness 宿主插件，v0.3.1）。融合 **Codex Computer Use** 级桌面闭环与 **Meta Muse** 级双通道浏览器控制，自带全部核心运行时。

## 核心能力（v0.3.x 升级）

- **Codex 级桌面闭环 (`pc_computer`)**：
  - 单次调用执行批量动作序列（`click` / `double-click` / `triple-click` / `right-click` / `move` / `mouse-down` / `mouse-up` / `drag` / `scroll` / `type` / `key` / `wait` / `zoom`），**严格遇错即停（Fail-Fast）**：任意一步触发急停、Sentinel 拦截、`markId` 失效或参数错误都会立即中止剩余步骤并返回已执行结果与失败索引；支持 `stopOnWindowChange`（指定 `targetWindow` 时默认开启），前台窗口意外切换时立即中止后续按键/打字，防止误操作其他窗口。
  - **统一坐标系**：默认直接使用模型所见 PNG 的像素坐标（`coordSpace: "screenshot"`）或归一化 `0..1000` 坐标（`coordSpace: "normalized"`），自动换算 DPI 与多显示器偏移，告别手工乘缩放系数。
  - **高速内存 Set-of-Mark 与后台截图**：`pc_screen(annotate: true)` 改为纯内存绘制（<50ms，告别 PowerShell）并返回完整的 `marks[]`（编号 → `@ref` + 中心点）；`captureMode: "background"` 通过 `PrintWindow(PW_RENDERFULLCONTENT)` 后台截窗不抢焦点；支持 `grid: true` 与 `zoom` 局部放大。
  - **零 PowerShell 原生 Win32**：窗口缩放/最小化/最大化/关闭、多显示器每屏 DPI 枚举、Unicode 剪贴板全部直连 `koffi` + `user32.dll`。

- **Muse 级双通道浏览器控制 (`pc_browser_tabs` / `pc_browser_snapshot` / `pc_browser_act`)**：
  - **通道 A（首选 · Muse Chrome MV3 扩展）**：加载仓库内 [`extension/`](./extension) 到你的日常 Chrome，通过本地认证 WebSocket（`127.0.0.1` + 256-bit Token）直连插件。
    - 直接复用已登录网站的 Cookie / Session，无 Playwright 特征；
    - AI 操作的标签页严格隔离在青色 **`DSH Agent`** 标签组内；
    - 通过 `chrome.debugger` (CDP 1.3) 在**后台标签页**完成 DOM/Shadow DOM/iframe 快照、原生级可信键鼠派发（`Input.dispatch*`）与截图，**不抢用户键鼠与焦点**；
    - 拖拽标签页出分组或在侧边栏点击 **Take Control** 立刻 `detach` 回收控制权。
  - **通道 B（自动兜底 · 常驻 Playwright 会话）**：未连接扩展时自动使用常驻 Chromium 持久化会话（保留多步 SPA 状态与登录态），不再每次调用冷启动/关闭浏览器。
  - **语义 `@bRef` + 隐私脱敏**：自动生成 `@b1..@bN` 交互元素快照（穿透 Shadow DOM 与同源 iframe），**页内强制剥离密码框/银行卡/CVV 值**并硬拦截 `chrome://`、`edge://`、密码管理器等特权页面。

- **Sentinel 分级安全护栏与人机接管 (`pc_handoff`)**：
  - 中英文双语高危动作识别（支付/下单/Checkout/Place Order/转账/删除/授权等，同时检查窗口标题、URL 与目标元素文本）。
  - 默认 **交互式审批门（`PC_SENTINEL_MODE=gate`）**：遇到高危提交不再只能硬拒，弹窗并在 Chrome 侧边栏推送确认（批准一次 / 批准本域 / 拒绝 / 人工接管）；设 `PC_SENTINEL_MODE=block` 可切回严格硬拒绝模式。
  - **`pc_handoff`**：遇到验证码、扫码登录、2FA 时暂停并保持窗口/标签页不关闭，人工完成后一键继续。
  - **可交互状态微控制台 (`bin/indicator.ps1`)**：不抢焦点置顶小条，直接提供 `Pause/Resume` 与 `Done` 按钮（设 `PC_INDICATOR_INTERACTIVE=0` 可退回纯穿透模式）。

---

## 工具一览（20 个 `pc_*`）

| 分类 | 工具 | 作用 |
|---|---|---|
| **Codex 桌面 CUA** | `pc_computer` | 批量桌面动作 + 统一截图/归一化/`markId` 坐标 + `zoom` 放大 + 自动回帧 |
| | `pc_screen` | 截图（GDI 或后台 `PrintWindow`）；内存级 `annotate` 返回完整 `marks[]`；支持 `grid` |
| | `pc_act` | 无障碍 `@ref`、`markId` 或坐标单步操作（含 `scroll`/`triple-click`/`modifiers`） |
| | `pc_key` | SendInput 组合键（扩展键与 Unicode 安全） |
| | `pc_snapshot` / `pc_find` / `pc_read` | Windows UIA 无障碍树快照、检索与属性读取 |
| | `pc_window` / `pc_app` / `pc_display` | 原生 Win32 窗口管理、应用启停与每屏 DPI 布局 |
| | `pc_wait` / `pc_clipboard` / `pc_notify` | 进程内画面轮询、原生 Unicode 剪贴板、托盘通知 |
| **Muse 浏览器** | `pc_browser_tabs` | 会话状态、Tab Group 管理（`open`/`adopt_active`/`switch`/`close`/`release`/`take_control`） |
| | `pc_browser_snapshot` | Shadow DOM / iframe 语义 `@b1..@bN` 快照 + 密码脱敏 + 可选标注截图 |
| | `pc_browser_act` | 多步浏览器动作（`@bRef` 或坐标、原生 CDP 输入、Sentinel 审批、自动回传快照/截图） |
| | `pc_browser` | 兼容旧版调用（`title/text/table/links/click/type/shot`），底层已接入常驻会话 |
| **安全与接管** | `pc_handoff` | 验证码/登录/2FA 人工接管等待与无缝恢复 |
| | `pc_pause` / `pc_status` | 急停开关（`Ctrl+Alt+Shift+F12`）与全栈健康检查 |

---

## 安装与配置

### 1. 安装到 DSH Profile

**推荐方式（直接安装 GitHub Release 离线包，始终为最新 0.3.1）：**

在你的 DSH profile `package.json` 中加入：

```json
{
  "dependencies": {
    "@wobuxcm/dsh-win-tools": "https://github.com/wobuxcm/dsh-win-tools/releases/download/v0.3.1/wobuxcm-dsh-win-tools-0.3.1.tgz"
  },
  "dsh": {
    "profile": {
      "bundles": ["@wobuxcm/dsh-win-tools"]
    }
  }
}
```

> 若后续已同步发布到 npm registry，也可直接 `npm i @wobuxcm/dsh-win-tools`。

### 2. 启用 Muse Chrome 扩展（强烈推荐）

1. 在 Chrome 地址栏打开 `chrome://extensions/`，开启右上角 **开发者模式**；
2. 点击 **加载已解压的扩展程序**，选择本包内的 `extension/` 目录；
3. 插件启动后会自动在 `%DSH_HOME%\browser-bridge.json` 生成本地端口与 256-bit 随机 Token；
4. 点击 Chrome 工具栏的 **DSH Muse Browser Bridge** 图标打开侧边栏，粘贴 Token 并点击 **Save & Connect**，即可零配置启用真实 Chrome 后台接管与侧边栏审批。

> 未加载扩展时，所有 `pc_browser_*` 工具会自动无缝回退到本地常驻 Playwright 会话（需 `npm i playwright-core`）。

---

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PC_SENTINEL_MODE` | `gate` | `gate`（弹窗+侧边栏审批）/ `block`（严格硬拒）/ `allow`（仅记日志） |
| `PC_BROWSER_WS_PORT` | `19222` | Muse Chrome 扩展本地 WebSocket 监听端口（仅 `127.0.0.1`） |
| `PC_BROWSER_TOKEN` | 自动生成 | 覆盖 `%DSH_HOME%/browser-bridge.json` 中的鉴权 Token |
| `PC_BROWSER_EPHEMERAL_TOKEN` | `0` | 设 `1` 每次启动自动生成一次性随机 Token（不在重启间复用） |
| `PC_INDICATOR` | `1` | 设 `0` 关闭顶部状态条 |
| `PC_INDICATOR_INTERACTIVE` | `1` | 设 `0` 切回纯鼠标穿透只读状态条 |

> **安全说明**：`%DSH_HOME%\browser-bridge.json` 仅限当前 Windows 用户读写（自动设置 `icacls` ACL），请勿分享该文件；如需随时吊销旧 Token，调用 `pc_browser_tabs(action: "rotate_token")` 或删除该文件后重启即可。

---

## 测试与打包

```powershell
npm test             # 运行 Win32 原生、坐标系、Set-of-Mark、Sentinel 与 WebSocket 协议自动化测试
npm pack --dry-run   # 预演发布清单
npm pack             # 生成 wobuxcm-dsh-win-tools-0.3.0.tgz
```

## 许可与第三方

- 本插件自身代码（`index.js`、`lib/*`、`extension/*`、`bin/web.js`、`bin/indicator.ps1`）：**MIT**
- `bin/agent-desktop-win32-x64.exe`：**Apache-2.0**，来自 [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop)（未修改），详见 `THIRD-PARTY-NOTICES.md`。

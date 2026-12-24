<div align="center">
  <h1>Kata Agent Monitor</h1>
  <p><strong>多主机 AI Agent 统一监控控制台，支持 tmux、原生 Kitty 与本机/远程独立终端，提供 Inbox Zero 优先待看队列、原生会话增强与 xterm.js 交互终端</strong></p>
  <p><a href="README.md">🌎 English</a>&nbsp;&nbsp;·&nbsp;&nbsp;<strong>🇨🇳 中文</strong></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/TypeScript-Node.js_%2B_React-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript · Node.js + React">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

该仓库属于 **Kata AI Tool Stack**，提供基于 Node.js 与 React 的网页控制台和移动端 PWA，用于集中监控运行在 **本机及远程 SSH `tmux`**、**本机 Kitty 原生远程控制窗口**、**本机及远程独立非 tmux 终端**（GNOME Terminal、VS Code、Alacritty、WezTerm、远程裸 SSH `bash`/`zsh`、VS Code Remote SSH、GNU Screen）以及可选无头 `kata-feishu-agent` 中的各类 AI CLI 会话（`agy`、`agy2`、`claude`、`codex`、`opencode`、`aider`、`gemini-cli`），在优先待看队列中聚合待确认提示与最新完成回复。

## 界面预览

<table>
  <tr>
    <th width="76%">桌面端</th>
    <th width="24%">移动端</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-zh.png" alt="桌面端控制台预览（中文）" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-zh.png" alt="移动端控制台预览（中文）" height="420"></td>
  </tr>
</table>

## 核心特性

- **零 Agent 多主机 `tmux` 监控与快捷建窗/分屏**：本机直连 `tmux` 并自动发现本机存活的额外命名 `tmux -L <socket>` 服务（如 Training Pulse 内嵌的 `trainmon_site_ai` AI 终端，默认零干扰单窗格流接入且不改变原弹窗尺寸）；远程主机复用 OpenSSH `ControlMaster` 多路连接，无需在远端安装守护进程，支持一键导入 `~/.ssh/config`、延迟检测、断线自动重连，以及在指定 Session / Window 下新建窗口或按「左下 → 右下先左后右」规则拆分新 Pane（内置 VS Code 风格工作目录前缀/片段自动补全）。
- **Kitty 原生远程控制接管**：自动发现本机 Kitty Unix Socket（`kitty @`），提供完整彩色单窗格终端与直接键盘/剪贴板/图片粘贴交互，并严格去重附着到本机 `tmux` 或已纳管远程 SSH 主机的重复连接窗口。
- **本机 & 远程独立非 tmux Agent 自动检测**：无需在远端装任何守护进程，基于 `/proc` 与会话日志自动发现不在 `tmux` 内的独立 Agent——既覆盖本机桌面终端（GNOME Terminal、VS Code、Alacritty、WezTerm、Konsole 等），也覆盖远程 SSH 主机上直接用 `bash`/`zsh`、VS Code Remote SSH 或 GNU Screen 启动的 Agent（即使远端未运行 `tmux` 也可识别），以只读结构化对话流展示提问、思考过程、工具步骤与 Markdown 回复，并正常触发完成与待确认提醒。
- **混合状态机与原生会话增强**：结合实时 `presence/*.lock` 与会话库深度解析 `agy`/`agy2`（含 Goal 步骤清单与 Swarm 协作进度）、`claude`、`codex` 及可选无头 `kata-feishu-agent` 对话流，并以 `tmux`/Kitty 启发式状态机兜底通用 CLI Agent 与普通 Shell。
- **Inbox Zero 优先队列与全局总览**：按「等待确认」「最新完成」「运行中与持续监督」「最近完成」及会话树自动归类，支持 `J` / `K` / `/` 快捷键、置顶与自定义别名、后台标签页 Toast 保留与断线重连补提醒、声音/浏览器通知以及飞书/通用 JSON Webhook 推送。
- **单窗格 `xterm.js`、整窗 PTY 与移动端增强**：默认以单窗格流渲染 ANSI 画面而不改变桌面 `tmux` 分屏，支持直接键盘与中文/Android IME 稳定输入、电脑剪贴板与手机相册/拍照传图、手机端自动换行（`换行`/`原宽`）、Vim 模式与光标形态同步，按需可一键附着完整 `node-pty` 分组会话。
- **中英双语响应式 PWA 与单用户鉴权**：内置中/英文界面切换（顶栏单按钮切换、`?lang=zh-CN` / `?lang=en`、`localStorage` 与浏览器语言识别）、单图标亮暗主题切换（含独立深色终端开关）、移动端快捷键栏/选字 HUD 及 `scrypt` + HMAC-SHA256 `HttpOnly` Cookie 认证。

## 快速开始

运行环境需要 Node.js `>= 20.0.0`、`pnpm` `10.x`、`tmux`（本机 `tmux` 监控必需）以及 OpenSSH（`ssh`，远程主机监控必需；远程 Linux 主机具备 `python3` 时自动启用远程原生会话增强与远程非 tmux 独立 Agent 检测）。如需接管本机 Kitty 原生窗口，请在 `kitty.conf` 中开启 `allow_remote_control yes` 与 `listen_on unix:/run/user/$UID/kitty`。

```bash
# 克隆仓库并安装依赖
git clone https://github.com/wty-yy/kata-agent-monitor.git
cd kata-agent-monitor
pnpm install

# 可选：复制环境变量模板（未设密码时首次访问将在网页中引导初始化）
cp .env.example .env

# 构建全部工作区包并以生产模式启动（默认监听 0.0.0.0:3789）
pnpm build && ./scripts/start.sh

# 或启动开发模式（服务端 :3789 + Vite 热更新 :5173）
pnpm dev
```

启动后访问 `http://127.0.0.1:3789` 或 `./scripts/start.sh` 输出的局域网 / Tailscale 地址。

### 后台常驻服务（Linux `systemd --user`）

```bash
# 先预览生成的 unit 文件（不修改任何文件或 systemd）
./scripts/install-service.sh --dry-run

# 安装、启用并立即启动 agent-monitor.service
./scripts/install-service.sh

# 查看状态、日志或后续卸载服务
systemctl --user status agent-monitor
journalctl --user -u agent-monitor -f
./scripts/uninstall-service.sh
```

## 配置

该服务通过环境变量或仓库根目录 `.env` 文件配置（模板见 [.env.example](.env.example)）。运行期 SQLite 状态、鉴权凭据（`config.json`）及 SSH 控制套接字均位于 `DATA_DIR` 下且不会提交到仓库。

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP 监听地址；配合本机反向代理时可设为 `127.0.0.1` |
| `PORT` | `3789` | HTTP 与 WebSocket（`/ws/events`、`/ws/pane-term`、`/ws/pty`）监听端口 |
| `AGENT_MONITOR_PASSWORD` | *留空* | 访问密码/PIN；留空时首次访问在网页端引导设置并将加盐 `scrypt` 哈希写入 `data/config.json` |
| `AGENT_MONITOR_SESSION_SECRET` | *留空* | `HttpOnly` 会话 Cookie 签名密钥；未设置时自动随机生成并保存至 `data/config.json` |
| `TRUST_PROXY` | `false` | 部署于 HTTPS 反向代理（Nginx / Caddy / Tailscale Serve）后设为 `true` 以启用 `Secure` Cookie |
| `DATA_DIR` | `./data` | 持久化目录，存放 `agent-monitor.db`、`config.json` 与 `ssh-sockets/` |
| `POLL_INTERVAL_MS` | `1500` | 默认主机轮询间隔（毫秒，范围 `500`–`60000`） |
| `SILENCE_THRESHOLD_MS` | `4500` | 运行轮次静默判定为完成的阈值（毫秒，范围 `1000`–`300000`） |
| `KITTY_LISTEN_ON` | *自动扫描* | 可选显式指定 Kitty 远程控制套接字（`unix:/path/to/kitty`）；未设置时自动扫描 `$XDG_RUNTIME_DIR/kitty*` |
| `FEISHU_AGENT_DIR` | `../kata-feishu-agent` | 可选的同级 `kata-feishu-agent` 目录路径，用于无头飞书对话集成 |

## 目录与主要接口

- `packages/shared/`：共享 TypeScript 协议类型、ANSI/冒号 SGR 换行重排与移动端 TUI 裁剪工具、WebSocket 增量同步及输入行剪切逻辑。
- `apps/server/`：Fastify + WebSocket 服务端、本机/SSH `tmux` 驱动、Kitty 原生远程控制驱动、本机与远程独立非 tmux `/proc` 监控器、混合状态机、SQLite 持久化、`node-pty` 终端桥接与原生会话增强器。
- `apps/web/`：React 19 + Vite + Tailwind 前端（总览工作台、优先待看队列、多来源会话树、`xterm.js` 单窗格/整窗终端、独立终端与飞书结构化对话视图、支持路径补全的建窗/分屏弹窗、移动端按键栏及双语 `i18n.ts`）。
- `scripts/`：生产启动脚本（`start.sh`）与 Linux `systemd --user` 安装/卸载脚本。

核心接口包括 `GET /api/health`、`GET /api/auth/status`、`POST /api/auth/login`、`GET /api/state`、`POST /api/hosts`、`GET /api/hosts/ssh-config`、`GET /api/hosts/:id/paths`、`POST /api/tmux/new-window`、`POST /api/tmux/new-pane`、`GET /api/standalone/sessions/:paneKey/transcript`、`POST /api/panes/:paneKey/send`、`POST /api/panes/:paneKey/key`、`POST /api/panes/:paneKey/paste-image`、`PATCH /api/settings`、`WS /ws/events`、`WS /ws/pane-term` 以及 `WS /ws/pty`。

---

属于 **Kata AI Tool Stack** — 完整工具栈与统一主面板见 [kata-portal](https://github.com/wty-yy/kata-portal)。

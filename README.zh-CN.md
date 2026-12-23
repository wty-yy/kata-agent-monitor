<div align="center">
  <h1>Kata Agent Monitor</h1>
  <p><strong>多主机 tmux AI Agent 统一监控控制台，支持 Inbox Zero 优先待看队列、原生会话增强与 xterm.js 交互终端</strong></p>
  <p><a href="README.md">🌎 English</a>&nbsp;&nbsp;·&nbsp;&nbsp;<strong>🇨🇳 中文</strong></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/TypeScript-Node.js_%2B_React-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript · Node.js + React">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

该仓库属于 **Kata AI Tool Stack**，提供基于 Node.js 与 React 的网页控制台和移动端 PWA，用于集中监控本机及远程 SSH 服务器上运行的 `tmux` AI CLI 会话（`agy`、`claude`、`codex`、`opencode`、`aider`），在优先待看队列中聚合待确认提示与最新完成回复，并支持单窗格实时流与整窗 PTY 直接交互。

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

- **零 Agent 多主机 tmux 监控**：本机直连 `tmux`，远程主机复用 OpenSSH `ControlMaster` 多路连接，无需在远端安装守护进程，支持一键导入 `~/.ssh/config`、延迟检测与断线自动重连。
- **混合状态机与原生会话增强**：深度解析 `agy`（含 Goal 步骤清单与 Swarm 进度）、`claude`、`codex` 及可选的无头 `kata-feishu-agent` 对话流，并以 `tmux` 启发式状态机兜底通用 CLI Agent 与普通 Shell。
- **Inbox Zero 优先队列与全局总览**：按「等待确认」「最新完成」「运行中与持续监督」「最近完成」及会话树自动归类，支持 `J` / `K` / `/` 快捷键、置顶与自定义别名、声音/浏览器通知以及飞书/通用 JSON Webhook 推送。
- **单窗格 xterm.js 与整窗 PTY 切换**：默认以单窗格流渲染 ANSI 画面，支持直接键盘/中文 IME 输入、剪贴板与图片上传及自适应 Markdown 回复阅读栏而不改变桌面 `tmux` 分屏，按需可一键附着完整 `node-pty` 分组会话。
- **中英双语响应式 PWA 与单用户鉴权**：内置中/英文界面切换（顶栏单按钮切换、`?lang=zh-CN` / `?lang=en`、`localStorage` 与浏览器语言识别）、单图标亮暗主题切换（含独立深色终端开关）、移动端快捷键栏/选字 HUD 及 `scrypt` + HMAC-SHA256 `HttpOnly` Cookie 认证。

## 快速开始

运行环境需要 Node.js `>= 20.0.0`、`pnpm` `10.x`、`tmux`（本机监控必需）以及 OpenSSH（`ssh`，远程主机监控必需）。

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
| `POLL_INTERVAL_MS` | `1500` | 默认 tmux 轮询间隔（毫秒，范围 `500`–`60000`） |
| `SILENCE_THRESHOLD_MS` | `4500` | 运行轮次静默判定为完成的阈值（毫秒，范围 `1000`–`300000`） |
| `FEISHU_AGENT_DIR` | `../kata-feishu-agent` | 可选的同级 `kata-feishu-agent` 目录路径，用于无头飞书对话集成 |

## 目录与主要接口

- `packages/shared/`：共享 TypeScript 协议类型、ANSI 换行重排与清洗工具、WebSocket 增量同步及输入行剪切逻辑。
- `apps/server/`：Fastify + WebSocket 服务端、本机/SSH `tmux` 驱动、混合状态机、SQLite 持久化、`node-pty` 终端桥接与原生会话增强器。
- `apps/web/`：React 19 + Vite + Tailwind 前端（总览工作台、优先待看队列、`tmux` 会话树、`xterm.js` 单窗格/整窗终端、移动端按键栏及双语 `i18n.ts`）。
- `scripts/`：生产启动脚本（`start.sh`）与 Linux `systemd --user` 安装/卸载脚本。

核心接口包括 `GET /api/health`、`GET /api/auth/status`、`POST /api/auth/login`、`GET /api/state`、`POST /api/hosts`、`GET /api/hosts/ssh-config`、`POST /api/panes/:paneKey/send`、`POST /api/panes/:paneKey/key`、`POST /api/panes/:paneKey/paste-image`、`PATCH /api/settings`、`WS /ws/events`、`WS /ws/pane-term` 以及 `WS /ws/pty`。

---

属于 **Kata AI Tool Stack** — 完整工具栈与统一主面板见 [kata-portal](https://github.com/wty-yy/kata-portal)。

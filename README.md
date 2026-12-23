<div align="center">
  <h1>Kata Agent Monitor</h1>
  <p><strong>Multi-host tmux AI Agent web console with Inbox Zero triage, native conversation enrichment, and interactive xterm.js terminals</strong></p>
  <p><strong>🌎 English</strong>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="README.zh-CN.md">🇨🇳 中文</a></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/TypeScript-Node.js_%2B_React-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript · Node.js + React">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square" alt="License: MIT"></a>
  </p>
</div>

Part of the **Kata AI Tool Stack**, this repository provides a Node.js + React web console and mobile PWA for monitoring local and remote SSH `tmux` AI CLI sessions (`agy`, `claude`, `codex`, `opencode`, `aider`), surfacing prompts awaiting confirmation or newly finished replies in an Inbox Zero queue, and interacting directly via single-pane streams or full-window PTYs.

## Preview

<table>
  <tr>
    <th width="76%">Desktop</th>
    <th width="24%">Mobile</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/assets/desktop-en.png" alt="Desktop console preview (English)" height="420"></td>
    <td align="center"><img src="docs/assets/mobile-en.png" alt="Mobile console preview (English)" height="420"></td>
  </tr>
</table>

## Features

- **Agentless multi-host tmux monitoring**: Connects directly to local `tmux` and reuses OpenSSH `ControlMaster` multiplexed connections for remote hosts, with one-click `~/.ssh/config` import, latency tracking, and automatic reconnect.
- **Hybrid state detection & native enrichment**: Parses local session metadata for `agy` (including Goal checklists and Swarm progress), `claude`, `codex`, and optional headless `kata-feishu-agent` threads, with a heuristic `tmux` state machine fallback for generic CLI agents and shells.
- **Inbox Zero priority queue & overview**: Groups sessions by `Needs Confirmation`, `Newly Completed`, `Running & Supervising`, `Recently Completed`, and per-session trees, with keyboard shortcuts (`J` / `K` / `/`), pinning, custom aliases, sound/browser alerts, and Feishu/generic JSON webhooks.
- **Single-pane xterm.js & full-window PTY**: Streams single-pane ANSI output with direct keyboard/IME input, clipboard/image paste, and adaptive Markdown reply reader without resizing desktop `tmux` splits, or attaches a full `node-pty` grouped session on demand.
- **Bilingual responsive PWA & authentication**: Built-in English/Chinese (`EN` / `中文`) switching (header toggle, `?lang=en` / `?lang=zh-CN`, `localStorage`, browser detection), single-button light/dark theme toggle (with independent dark terminal option), mobile keybar/selection HUD, and `scrypt` + HMAC-SHA256 `HttpOnly` cookie authentication.

## Quick Start

Requires Node.js `>= 20.0.0`, `pnpm` `10.x`, `tmux` (for local monitoring), and OpenSSH (`ssh`) for remote hosts.

```bash
# Clone the repository and install dependencies
git clone https://github.com/wty-yy/kata-agent-monitor.git
cd kata-agent-monitor
pnpm install

# Optional: create .env from template (first launch guides password setup if unset)
cp .env.example .env

# Build all packages and start on 0.0.0.0:3789
pnpm build && ./scripts/start.sh

# Or run in development mode (server :3789 + Vite HMR :5173)
pnpm dev
```

Open `http://127.0.0.1:3789` or the LAN / Tailscale URL printed by `./scripts/start.sh`.

### Background Service (Linux `systemd --user`)

```bash
# Preview the generated unit file without modifying systemd
./scripts/install-service.sh --dry-run

# Install, enable, and start agent-monitor.service
./scripts/install-service.sh

# Inspect status, logs, or uninstall later
systemctl --user status agent-monitor
journalctl --user -u agent-monitor -f
./scripts/uninstall-service.sh
```

## Configuration

Configure the server via environment variables or a root `.env` file (see [.env.example](.env.example)). Runtime SQLite state, auth credentials (`config.json`), and SSH control sockets stay inside `DATA_DIR` and are git-ignored.

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP bind address; use `127.0.0.1` behind a local reverse proxy |
| `PORT` | `3789` | HTTP and WebSocket (`/ws/events`, `/ws/pane-term`, `/ws/pty`) port |
| `AGENT_MONITOR_PASSWORD` | *empty* | Access password/PIN; if empty, first visit prompts setup and stores a salted `scrypt` hash in `data/config.json` |
| `AGENT_MONITOR_SESSION_SECRET` | *empty* | HMAC secret for `HttpOnly` session cookies; auto-generated in `data/config.json` when unset |
| `TRUST_PROXY` | `false` | Set `true` behind HTTPS reverse proxies (Nginx / Caddy / Tailscale Serve) to enable `Secure` cookies |
| `DATA_DIR` | `./data` | Persistence directory for `agent-monitor.db`, `config.json`, and `ssh-sockets/` |
| `POLL_INTERVAL_MS` | `1500` | Default tmux polling interval in milliseconds (`500`–`60000`) |
| `SILENCE_THRESHOLD_MS` | `4500` | Silence duration in milliseconds before marking a running turn completed (`1000`–`300000`) |
| `FEISHU_AGENT_DIR` | `../kata-feishu-agent` | Optional sibling `kata-feishu-agent` directory for headless Feishu conversation integration |

## Layout & Key Endpoints

- `packages/shared/`: Shared TypeScript protocol types, ANSI reflow/cleaner helpers, WebSocket delta sync, and prompt-cut utilities.
- `apps/server/`: Fastify + WebSocket backend, local/SSH `tmux` drivers, hybrid state machine, SQLite persistence, `node-pty` bridge, and native enrichers.
- `apps/web/`: React 19 + Vite + Tailwind frontend (overview workbench, priority queue, `tmux` tree, `xterm.js` single-pane/PTY terminals, mobile keybar, and bilingual `i18n.ts`).
- `scripts/`: Production launcher (`start.sh`) and Linux `systemd --user` install/uninstall helpers.

Key endpoints include `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `GET /api/state`, `POST /api/hosts`, `GET /api/hosts/ssh-config`, `POST /api/panes/:paneKey/send`, `POST /api/panes/:paneKey/key`, `POST /api/panes/:paneKey/paste-image`, `PATCH /api/settings`, `WS /ws/events`, `WS /ws/pane-term`, and `WS /ws/pty`.

---

Part of the **Kata AI Tool Stack** — see the unified portal [kata-portal](https://github.com/wty-yy/kata-portal) for the full suite.

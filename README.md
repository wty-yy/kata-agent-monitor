<div align="center">
  <h1>Kata Agent Monitor</h1>
  <p><strong>Multi-host AI Agent web console for tmux, native Kitty, and standalone local/SSH terminals — with Inbox Zero triage, native conversation enrichment, and interactive xterm.js terminals</strong></p>
  <p><strong>🌎 English</strong>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="README.zh-CN.md">🇨🇳 中文</a></p>
  <p>
    <a href="https://github.com/wty-yy/kata-portal"><img src="https://img.shields.io/badge/Kata_AI_Tool_Stack-kata--portal-2563EB?style=flat-square&logo=stackblitz&logoColor=white" alt="Kata AI Tool Stack"></a>
    <img src="https://img.shields.io/badge/OS-Linux-334155?style=flat-square&logo=linux&logoColor=white" alt="OS: Linux">
    <img src="https://img.shields.io/badge/TypeScript-Node.js_%2B_React-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript · Node.js + React">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-16A34A?style=flat-square&logoColor=white" alt="License: MIT"></a>
  </p>
</div>

Part of the **Kata AI Tool Stack**, this repository provides a Node.js + React web console and mobile PWA for monitoring AI CLI agents (`agy`, `agy2`, `claude`, `codex`, `opencode`, `aider`, `gemini-cli`) across **local & remote SSH `tmux`**, **native Kitty remote-control windows**, **local & remote standalone non-tmux terminals** (GNOME Terminal, VS Code, Alacritty, WezTerm, bare SSH `bash`/`zsh`, VS Code Remote SSH, GNU Screen), and optional headless `kata-feishu-agent` threads — surfacing prompts awaiting confirmation or newly finished replies in an Inbox Zero queue.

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

- **Agentless multi-host `tmux` monitoring & pane launcher**: Connects directly to local `tmux` and auto-discovers live extra named local `tmux -L <socket>` servers (such as Training Pulse's embedded `trainmon_site_ai` AI terminal, streamed in zero-interference single-pane mode without resizing the host popup); reuses OpenSSH `ControlMaster` multiplexed connections for remote hosts with one-click `~/.ssh/config` import, latency tracking, automatic reconnect, new window / in-window pane splitting (left-to-right bottom-left → bottom-right layout), and VS Code-style directory autocomplete.
- **Native Kitty Remote Control**: Auto-discovers local Kitty Unix sockets (`kitty @`) to render full ANSI single-pane terminals with direct keyboard/paste/image interaction, while strictly deduplicating windows attached to local `tmux` or already-monitored SSH hosts.
- **Local & remote standalone non-tmux agent discovery**: Agentlessly scans `/proc` on both the local machine (GNOME Terminal, VS Code, Alacritty, WezTerm, Konsole, etc.) and remote SSH hosts (bare `bash`/`zsh`, VS Code Remote SSH, GNU Screen — even on hosts with no running `tmux` server), strictly deduplicating against `tmux`/Kitty processes and rendering structured read-only conversation threads (prompts, thinking blocks, tool steps, and Markdown replies) with full completion/attention alerts.
- **Hybrid state machine & native enrichment**: Parses session metadata and live `presence/*.lock` bindings for `agy`/`agy2` (including Goal checklists and Swarm progress), `claude`, `codex`, and optional headless `kata-feishu-agent` threads, backed by a heuristic `tmux`/Kitty state machine fallback for generic CLI agents and shells.
- **Inbox Zero priority queue & overview**: Groups sessions by `Needs Confirmation`, `Newly Completed`, `Running & Supervising`, `Recently Completed`, and per-session trees, with keyboard shortcuts (`J` / `K` / `/`), pinning, custom aliases, background-safe toasts + reconnect catch-up alerts, sound/browser notifications, and Feishu/generic JSON webhooks.
- **Single-pane `xterm.js`, full-window PTY & mobile UX**: Streams single-pane ANSI output without resizing desktop `tmux` splits, supports direct keyboard/IME input, clipboard & mobile camera/gallery image upload, phone-width smart auto-wrap (`Wrap` / `Orig`), Vim mode & cursor shape sync, and on-demand full `node-pty` grouped attachment.
- **Bilingual responsive PWA & authentication**: Built-in English/Chinese (`EN` / `中文`) switching (header toggle, `?lang=en` / `?lang=zh-CN`, `localStorage`, browser detection), single-button light/dark theme toggle (with independent dark terminal option), mobile keybar/selection HUD, and `scrypt` + HMAC-SHA256 `HttpOnly` cookie authentication.

## Quick Start

Requires Node.js `>= 20.0.0`, `pnpm` `10.x`, `tmux` (for local `tmux` monitoring), and OpenSSH (`ssh`) for remote hosts (with `python3` on remote Linux hosts for native remote enrichment and remote non-tmux standalone discovery). For native Kitty takeover, enable `allow_remote_control yes` and `listen_on unix:/run/user/$UID/kitty` in `kitty.conf`.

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
| `POLL_INTERVAL_MS` | `1500` | Default host polling interval in milliseconds (`500`–`60000`) |
| `SILENCE_THRESHOLD_MS` | `4500` | Silence duration in milliseconds before marking a running turn completed (`1000`–`300000`) |
| `KITTY_LISTEN_ON` | *auto-scan* | Optional explicit Kitty remote-control socket (`unix:/path/to/kitty`); otherwise scans `$XDG_RUNTIME_DIR/kitty*` |
| `FEISHU_AGENT_DIR` | `../kata-feishu-agent` | Optional sibling `kata-feishu-agent` directory for headless Feishu conversation integration |

## Layout & Key Endpoints

- `packages/shared/`: Shared TypeScript protocol types, ANSI/colon-SGR reflow & mobile TUI trim helpers, WebSocket delta sync, and prompt-cut utilities.
- `apps/server/`: Fastify + WebSocket backend, local/SSH `tmux` drivers, native Kitty remote-control driver, local & remote standalone `/proc` agent monitors, hybrid state machine, SQLite persistence, `node-pty` bridge, and native enrichers.
- `apps/web/`: React 19 + Vite + Tailwind frontend (overview workbench, priority queue, multi-source session tree, `xterm.js` single-pane/PTY terminals, standalone & Feishu structured conversation views, new-pane modal with VS Code path picker, mobile keybar, and bilingual `i18n.ts`).
- `scripts/`: Production launcher (`start.sh`) and Linux `systemd --user` install/uninstall helpers.

Key endpoints include `GET /api/health`, `GET /api/auth/status`, `POST /api/auth/login`, `GET /api/state`, `POST /api/hosts`, `GET /api/hosts/ssh-config`, `GET /api/hosts/:id/paths`, `POST /api/tmux/new-window`, `POST /api/tmux/new-pane`, `GET /api/standalone/sessions/:paneKey/transcript`, `POST /api/panes/:paneKey/send`, `POST /api/panes/:paneKey/key`, `POST /api/panes/:paneKey/paste-image`, `PATCH /api/settings`, `WS /ws/events`, `WS /ws/pane-term`, and `WS /ws/pty`.

---

Part of the **Kata AI Tool Stack** — see the unified portal [kata-portal](https://github.com/wty-yy/kata-portal) for the full suite.

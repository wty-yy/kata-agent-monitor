#!/usr/bin/env bash
set -euo pipefail

resolve_script_dir() {
  local source="${BASH_SOURCE[0]}"
  while [[ -L "$source" ]]; do
    local dir
    dir="$(cd -P "$(dirname "$source")" && pwd)"
    source="$(readlink "$source")"
    [[ "$source" != /* ]] && source="$dir/$source"
  done
  cd -P "$(dirname "$source")" && pwd
}

SCRIPT_DIR="$(resolve_script_dir)"
REPO_ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"

SERVICE_NAME="agent-monitor.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE_NAME"

DRY_RUN=0
FORCE_BUILD=0

usage() {
  cat <<'EOF'
Usage: ./scripts/install-service.sh [OPTIONS]

Install and start Agent Monitor as a systemd --user background service.

Options:
  --dry-run           Print the generated systemd unit file and planned actions
                      without modifying .env, building, or touching systemd
  --build, --rebuild  Force rebuilding packages before installing the service
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --build|--rebuild)
      FORCE_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_RESET=$'\033[0m'
else
  C_BOLD='' C_DIM='' C_CYAN='' C_GREEN='' C_YELLOW='' C_RED='' C_RESET=''
fi

info() { printf '%s[install]%s %s\n' "$C_CYAN" "$C_RESET" "$*"; }
ok()   { printf '%s[ok]%s      %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s[warn]%s    %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%s[error]%s   %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

# 1. Verify Linux / systemd availability
if [[ "$(uname -s)" != "Linux" ]] && (( DRY_RUN == 0 )); then
  die "systemd --user services are only supported on Linux."
fi

if (( DRY_RUN == 0 )) && ! command -v systemctl >/dev/null 2>&1; then
  die "systemctl not found in PATH. systemd is required for background service installation."
fi

# 2. Detect Node.js (>= 20), pnpm, tmux, ssh and assemble systemd PATH
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "Node.js not found in PATH. Please install Node.js >= 20."

NODE_VERSION="$("$NODE_BIN" -v 2>/dev/null || true)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
  die "Node.js >= 20 is required (found ${NODE_VERSION:-unknown} at $NODE_BIN)."
fi

PNPM_BIN="$(command -v pnpm || true)"
TMUX_BIN="$(command -v tmux || true)"
SSH_BIN="$(command -v ssh || true)"

[[ -n "$TMUX_BIN" ]] || warn "tmux not found in PATH; local tmux monitoring requires tmux."
[[ -n "$SSH_BIN" ]]  || warn "ssh not found in PATH; remote SSH host monitoring requires openssh-client."

SERVICE_PATH=""
add_path_dir() {
  local dir="$1"
  [[ -n "$dir" ]] || return 0
  case ":$SERVICE_PATH:" in
    *":$dir:"*) return 0 ;;
  esac
  if [[ -z "$SERVICE_PATH" ]]; then
    SERVICE_PATH="$dir"
  else
    SERVICE_PATH="${SERVICE_PATH}:${dir}"
  fi
}

add_path_dir "$(dirname "$NODE_BIN")"
add_path_dir "$HOME/.local/bin"
if [[ -n "$TMUX_BIN" ]]; then
  TMUX_DIR="$(dirname "$TMUX_BIN")"
  case "$TMUX_DIR" in
    /usr/local/sbin|/usr/local/bin|/usr/sbin|/usr/bin|/sbin|/bin) ;;
    *) add_path_dir "$TMUX_DIR" ;;
  esac
fi
if [[ -n "$SSH_BIN" ]]; then
  SSH_DIR="$(dirname "$SSH_BIN")"
  case "$SSH_DIR" in
    /usr/local/sbin|/usr/local/bin|/usr/sbin|/usr/bin|/sbin|/bin) ;;
    *) add_path_dir "$SSH_DIR" ;;
  esac
fi
add_path_dir "/usr/local/sbin"
add_path_dir "/usr/local/bin"
add_path_dir "/usr/sbin"
add_path_dir "/usr/bin"
add_path_dir "/sbin"
add_path_dir "/bin"

# 3. Check build status
NEED_BUILD=0
if (( FORCE_BUILD == 1 )); then
  NEED_BUILD=1
elif [[ ! -f "$REPO_ROOT/packages/shared/dist/index.js" ]] \
  || [[ ! -f "$REPO_ROOT/apps/server/dist/index.js" ]] \
  || [[ ! -f "$REPO_ROOT/apps/web/dist/index.html" ]]; then
  NEED_BUILD=1
fi

if (( NEED_BUILD == 1 )); then
  if (( DRY_RUN == 1 )); then
    info "[dry-run] Would run 'pnpm build' in $REPO_ROOT"
  else
    [[ -n "$PNPM_BIN" ]] || die "pnpm not found in PATH, but a build is required."
    cd "$REPO_ROOT"
    if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
      info "node_modules missing; running pnpm install..."
      "$PNPM_BIN" install
    fi
    info "Building Agent Monitor (pnpm build)..."
    "$PNPM_BIN" build
  fi
else
  info "Existing build artifacts detected; skipping build (use --rebuild to force)."
fi

# 4. Ensure .env exists (preserving existing .env)
ENV_FILE="$REPO_ROOT/.env"
ENV_EXAMPLE="$REPO_ROOT/.env.example"

if [[ -f "$ENV_FILE" ]]; then
  info "Preserving existing .env: $ENV_FILE"
elif [[ -f "$ENV_EXAMPLE" ]]; then
  if (( DRY_RUN == 1 )); then
    info "[dry-run] Would copy $ENV_EXAMPLE -> $ENV_FILE"
  else
    cp "$ENV_EXAMPLE" "$ENV_FILE"
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    ok "Created $ENV_FILE from .env.example"
  fi
fi

# Read HOST/PORT from .env (or .env.example in dry-run) for URL display
read_env_var() {
  local file="$1"
  local target_key="$2"
  [[ -f "$file" ]] || return 0

  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export[[:space:]]* ]]; then
      line="${line#export}"
      line="${line#"${line%%[![:space:]]*}"}"
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    key="${key%"${key##*[![:space:]]}"}"
    [[ "$key" == "$target_key" ]] || continue
    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"
    if [[ ${#val} -ge 2 && ( "$val" == \"*\" || "$val" == \'*\' ) ]]; then
      val="${val:1:${#val}-2}"
    elif [[ "$val" =~ ^(.*[^[:space:]])[[:space:]]+#.*$ ]]; then
      val="${BASH_REMATCH[1]}"
      val="${val%"${val##*[![:space:]]}"}"
    fi
    printf '%s' "$val"
    return 0
  done < "$file"
}

ENV_SOURCE="$ENV_FILE"
[[ -f "$ENV_SOURCE" ]] || ENV_SOURCE="$ENV_EXAMPLE"
BIND_HOST="${HOST:-$(read_env_var "$ENV_SOURCE" HOST)}"
BIND_PORT="${PORT:-$(read_env_var "$ENV_SOURCE" PORT)}"
BIND_HOST="${BIND_HOST:-0.0.0.0}"
BIND_PORT="${BIND_PORT:-3789}"

# 5. Format systemd unit file safely (quote paths only if containing whitespace)
systemd_quote_if_needed() {
  local p="$1"
  if [[ "$p" =~ [[:space:]] ]]; then
    printf '"%s"' "${p//\"/\\\"}"
  else
    printf '%s' "$p"
  fi
}

SD_WORKDIR="$(systemd_quote_if_needed "$REPO_ROOT")"
SD_ENVFILE="$(systemd_quote_if_needed "$ENV_FILE")"
SD_NODE="$(systemd_quote_if_needed "$NODE_BIN")"
SD_ENTRY="$(systemd_quote_if_needed "$REPO_ROOT/apps/server/dist/index.js")"

UNIT_CONTENT="$(cat <<EOF
[Unit]
Description=Agent Monitor - Multi-Host AI CLI & tmux Web Console
After=network.target

[Service]
Type=simple
WorkingDirectory=${SD_WORKDIR}
Environment=NODE_ENV=production
Environment="PATH=${SERVICE_PATH}"
EnvironmentFile=-${SD_ENVFILE}
ExecStart=${SD_NODE} ${SD_ENTRY}
Restart=on-failure
RestartSec=3
KillSignal=SIGTERM
TimeoutStopSec=15
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
EOF
)"

# Helpers for printing reachable URLs
detect_tailscale_ip() {
  if command -v tailscale >/dev/null 2>&1; then
    local ts_ip
    ts_ip="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
    if [[ "$ts_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf '%s\n' "$ts_ip"
    fi
  fi
}

detect_network_ips() {
  if command -v ip >/dev/null 2>&1; then
    local line iface cidr ip_addr iface_lower
    while IFS= read -r line; do
      read -r _ iface _ cidr _ <<< "$line"
      [[ -n "${iface:-}" && -n "${cidr:-}" ]] || continue
      ip_addr="${cidr%%/*}"
      [[ "$ip_addr" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue

      case "$ip_addr" in
        127.*|169.254.*|198.18.*|198.19.*) continue ;;
      esac
      if [[ "$ip_addr" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. ]]; then
        continue
      fi

      iface_lower="$(printf '%s' "$iface" | tr '[:upper:]' '[:lower:]')"
      case "$iface_lower" in
        lo|docker*|br-*|veth*|virbr*|cni*|flannel*|podman*|lxc*|lxd*|tailscale*|tun*|tap*|utun*|wg*|mihomo*|meta*|clash*|sing-box*)
          continue
          ;;
        zt*)
          printf 'ZeroTier %s\n' "$ip_addr"
          ;;
        *)
          printf 'LAN %s\n' "$ip_addr"
          ;;
      esac
    done < <(ip -4 -o addr show scope global 2>/dev/null || true)
  elif command -v hostname >/dev/null 2>&1; then
    local ip_addr
    for ip_addr in $(hostname -I 2>/dev/null || true); do
      [[ "$ip_addr" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || continue
      case "$ip_addr" in
        127.*|169.254.*|172.17.*|198.18.*|198.19.*) continue ;;
      esac
      if [[ "$ip_addr" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. ]]; then
        continue
      fi
      printf 'LAN %s\n' "$ip_addr"
    done
  fi
}

print_access_and_hints() {
  printf '\n%sAccess URLs:%s\n' "$C_BOLD" "$C_RESET"
  if [[ "$BIND_HOST" == "0.0.0.0" || "$BIND_HOST" == "::" ]]; then
    printf '  %-10s %shttp://127.0.0.1:%s%s\n' "Local:" "$C_GREEN" "$BIND_PORT" "$C_RESET"
    while IFS=' ' read -r net_label net_ip; do
      [[ -n "${net_ip:-}" ]] || continue
      printf '  %-10s %shttp://%s:%s%s\n' "${net_label}:" "$C_CYAN" "$net_ip" "$BIND_PORT" "$C_RESET"
    done < <(detect_network_ips)

    local ts_ip
    ts_ip="$(detect_tailscale_ip)"
    if [[ -n "$ts_ip" ]]; then
      printf '  %-10s %shttp://%s:%s%s\n' "Tailscale:" "$C_CYAN" "$ts_ip" "$BIND_PORT" "$C_RESET"
    fi
  else
    printf '  %-10s %shttp://%s:%s%s\n' "Listen:" "$C_GREEN" "$BIND_HOST" "$BIND_PORT" "$C_RESET"
  fi

  printf '\n%sUseful Commands:%s\n' "$C_BOLD" "$C_RESET"
  printf '  Follow logs:       %sjournalctl --user -u agent-monitor -f%s\n' "$C_DIM" "$C_RESET"
  printf '  Service status:    %ssystemctl --user status agent-monitor%s\n' "$C_DIM" "$C_RESET"
  printf '  Restart service:   %ssystemctl --user restart agent-monitor%s\n' "$C_DIM" "$C_RESET"
  printf '  Keep after logout: %sloginctl enable-linger %s%s\n' "$C_DIM" "${USER:-$(id -un)}" "$C_RESET"
  printf '  Uninstall service: %s./scripts/uninstall-service.sh%s\n' "$C_DIM" "$C_RESET"
}

# 6. Dry-run vs actual systemd installation
if (( DRY_RUN == 1 )); then
  info "[dry-run] Target unit file: $UNIT_PATH"
  info "[dry-run] Detected node: $NODE_BIN ($NODE_VERSION)"
  info "[dry-run] Detected tmux: ${TMUX_BIN:-<not found>}"
  info "[dry-run] Detected ssh:  ${SSH_BIN:-<not found>}"
  printf '\n%s--- Generated %s ---%s\n' "$C_BOLD" "$SERVICE_NAME" "$C_RESET"
  printf '%s\n' "$UNIT_CONTENT"
  printf '%s--- End %s ---%s\n\n' "$C_BOLD" "$SERVICE_NAME" "$C_RESET"
  info "[dry-run] Would run: systemctl --user daemon-reload && systemctl --user enable --now $SERVICE_NAME"
  print_access_and_hints
  exit 0
fi

[[ -f "$REPO_ROOT/apps/server/dist/index.js" ]] || die "Build artifact missing: apps/server/dist/index.js"

mkdir -p "$UNIT_DIR"
printf '%s\n' "$UNIT_CONTENT" > "$UNIT_PATH"
ok "Wrote systemd unit file: $UNIT_PATH"

info "Reloading systemd user daemon and enabling $SERVICE_NAME..."
if ! systemctl --user daemon-reload; then
  die "systemctl --user daemon-reload failed. If connected via SSH, ensure XDG_RUNTIME_DIR=\"/run/user/\$(id -u)\" is exported."
fi
systemctl --user enable --now "$SERVICE_NAME"
ok "Service $SERVICE_NAME is enabled and running."

print_access_and_hints

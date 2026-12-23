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

FORCE_BUILD=0

usage() {
  cat <<'EOF'
Usage: ./scripts/start.sh [OPTIONS]

Start Agent Monitor in production mode.
Automatically builds missing dist artifacts, loads .env if present,
prints Local / LAN / Tailscale URLs, and execs the Node.js server.

Options:
  --build, --rebuild  Force rebuilding all packages before starting
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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

# Color helpers (disabled when non-TTY or NO_COLOR is set)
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

info() { printf '%s[start]%s %s\n' "$C_CYAN" "$C_RESET" "$*"; }
warn() { printf '%s[warn]%s  %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%s[error]%s %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

# 1. Check Node.js (>= 20)
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "Node.js not found in PATH. Please install Node.js >= 20."

NODE_VERSION="$("$NODE_BIN" -v 2>/dev/null || true)"
NODE_MAJOR="${NODE_VERSION#v}"
NODE_MAJOR="${NODE_MAJOR%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < 20 )); then
  die "Node.js >= 20 is required (found ${NODE_VERSION:-unknown} at $NODE_BIN)."
fi

PNPM_BIN="$(command -v pnpm || true)"

# 2. Build if dist outputs are missing or --build was passed
NEED_BUILD=0
if (( FORCE_BUILD == 1 )); then
  NEED_BUILD=1
elif [[ ! -f "$REPO_ROOT/packages/shared/dist/index.js" ]] \
  || [[ ! -f "$REPO_ROOT/apps/server/dist/index.js" ]] \
  || [[ ! -f "$REPO_ROOT/apps/web/dist/index.html" ]]; then
  NEED_BUILD=1
fi

cd "$REPO_ROOT"

if (( NEED_BUILD == 1 )); then
  [[ -n "$PNPM_BIN" ]] || die "pnpm not found in PATH, but a build is required. Install pnpm (e.g. 'corepack enable' or 'npm i -g pnpm')."
  if [[ ! -d "$REPO_ROOT/node_modules" ]]; then
    info "node_modules missing; running pnpm install..."
    "$PNPM_BIN" install
  fi
  info "Building Agent Monitor (shared, web, server)..."
  "$PNPM_BIN" build
fi

[[ -f "$REPO_ROOT/apps/server/dist/index.js" ]] || die "Build artifact missing: apps/server/dist/index.js"
if [[ ! -f "$REPO_ROOT/apps/web/dist/index.html" ]]; then
  warn "Frontend bundle missing (apps/web/dist/index.html); Web UI will not be served."
fi

# 3. Safely load .env without shell expansion and without overriding existing env vars
load_dotenv() {
  local env_file="$1"
  [[ -f "$env_file" ]] || return 0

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
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue

    val="${val#"${val%%[![:space:]]*}"}"
    val="${val%"${val##*[![:space:]]}"}"

    if [[ ${#val} -ge 2 && "$val" == \"*\" ]]; then
      val="${val:1:${#val}-2}"
    elif [[ ${#val} -ge 2 && "$val" == \'*\' ]]; then
      val="${val:1:${#val}-2}"
    else
      if [[ "$val" =~ ^(.*[^[:space:]])[[:space:]]+#.*$ ]]; then
        val="${BASH_REMATCH[1]}"
        val="${val%"${val##*[![:space:]]}"}"
      fi
    fi

    if [[ -z "${!key+x}" ]]; then
      export "$key=$val"
    fi
  done < "$env_file"
}

if [[ -f "$REPO_ROOT/.env" ]]; then
  load_dotenv "$REPO_ROOT/.env"
fi

export NODE_ENV="${NODE_ENV:-production}"
BIND_HOST="${HOST:-0.0.0.0}"
BIND_PORT="${PORT:-3789}"

# 4. Detect reachable URLs (Local / LAN / ZeroTier / Tailscale)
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

printf '\n%sAgent Monitor%s %s(%s)%s\n' "$C_BOLD" "$C_RESET" "$C_DIM" "$NODE_VERSION" "$C_RESET"
if [[ "$BIND_HOST" == "0.0.0.0" || "$BIND_HOST" == "::" ]]; then
  printf '  %-10s %shttp://127.0.0.1:%s%s\n' "Local:" "$C_GREEN" "$BIND_PORT" "$C_RESET"
  while IFS=' ' read -r net_label net_ip; do
    [[ -n "${net_ip:-}" ]] || continue
    printf '  %-10s %shttp://%s:%s%s\n' "${net_label}:" "$C_CYAN" "$net_ip" "$BIND_PORT" "$C_RESET"
  done < <(detect_network_ips)

  TS_IP="$(detect_tailscale_ip)"
  if [[ -n "$TS_IP" ]]; then
    printf '  %-10s %shttp://%s:%s%s\n' "Tailscale:" "$C_CYAN" "$TS_IP" "$BIND_PORT" "$C_RESET"
  fi
elif [[ "$BIND_HOST" == "127.0.0.1" || "$BIND_HOST" == "localhost" || "$BIND_HOST" == "::1" ]]; then
  printf '  %-10s %shttp://%s:%s%s\n' "Local:" "$C_GREEN" "$BIND_HOST" "$BIND_PORT" "$C_RESET"
  printf '  %s(Loopback only — set HOST=0.0.0.0 in .env for LAN/Tailscale access)%s\n' "$C_DIM" "$C_RESET"
else
  printf '  %-10s %shttp://%s:%s%s\n' "Listen:" "$C_GREEN" "$BIND_HOST" "$BIND_PORT" "$C_RESET"
fi
printf '\n'

exec "$NODE_BIN" "$REPO_ROOT/apps/server/dist/index.js"

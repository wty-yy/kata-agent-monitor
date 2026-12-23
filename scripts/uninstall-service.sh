#!/usr/bin/env bash
set -euo pipefail

SERVICE_NAME="agent-monitor.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE_NAME"

DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./scripts/uninstall-service.sh [OPTIONS]

Stop, disable, and remove the Agent Monitor systemd --user service.
Project files, .env, and data/ are preserved.

Options:
  --dry-run   Show what would be done without modifying systemd or files
  -h, --help  Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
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
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_RESET=$'\033[0m'
else
  C_CYAN='' C_GREEN='' C_YELLOW='' C_RED='' C_RESET=''
fi

info() { printf '%s[uninstall]%s %s\n' "$C_CYAN" "$C_RESET" "$*"; }
ok()   { printf '%s[ok]%s        %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s[warn]%s      %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
die()  { printf '%s[error]%s     %s\n' "$C_RED" "$C_RESET" "$*" >&2; exit 1; }

if (( DRY_RUN == 1 )); then
  info "[dry-run] Would stop and disable: $SERVICE_NAME"
  info "[dry-run] Would remove unit file: $UNIT_PATH"
  info "[dry-run] Would run: systemctl --user daemon-reload"
  exit 0
fi

if ! command -v systemctl >/dev/null 2>&1; then
  die "systemctl not found in PATH."
fi

if systemctl --user is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  info "Stopping $SERVICE_NAME..."
  systemctl --user stop "$SERVICE_NAME"
else
  info "$SERVICE_NAME is not currently running."
fi

if systemctl --user is-enabled --quiet "$SERVICE_NAME" 2>/dev/null; then
  info "Disabling $SERVICE_NAME..."
  systemctl --user disable "$SERVICE_NAME"
fi

if [[ -f "$UNIT_PATH" || -L "$UNIT_PATH" ]]; then
  rm -f "$UNIT_PATH"
  ok "Removed $UNIT_PATH"
else
  warn "Unit file not found at $UNIT_PATH (already removed)."
fi

info "Reloading systemd user daemon..."
systemctl --user daemon-reload
systemctl --user reset-failed "$SERVICE_NAME" 2>/dev/null || true

ok "Agent Monitor systemd user service has been uninstalled."
info "Note: Repository files, .env, and data/ were NOT deleted."

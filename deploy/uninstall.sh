#!/usr/bin/env bash
# Removes Relay Box from a Linux server that was set up with deploy/install.sh.
#
#   curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/uninstall.sh | sudo bash
#
# Stops and removes the service and the nightly backup, the Caddy site for Relay Box, and the program
# files. Your settings (.env, which holds the encryption key) and data folder are kept unless you type
# DELETE when asked (or set RELAYBOX_DELETE_DATA=yes). Your files in Telegram are never touched.
# Node.js, Caddy and Tailscale stay installed.
set -euo pipefail

DIR="${RELAYBOX_DIR:-/opt/relaybox}"
SVC_USER=relaybox
UNIT_DIR=/etc/systemd/system
CODE_ITEMS=(src public scripts windows deploy docs licenses node_modules package.json package-lock.json
  README.md LICENSE THIRD-PARTY-NOTICES.md .env.example)

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    \033[33m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

HAS_TTY=no
if { : </dev/tty; } 2>/dev/null; then HAS_TTY=yes; fi

main() {
  [ "$(id -u)" -eq 0 ] || die 'Run it as root: curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/uninstall.sh | sudo bash'
  say 'Removing Relay Box'

  local port='' item answer=${RELAYBOX_DELETE_DATA:-}
  [ -f "$DIR/.env" ] && port=$(grep -E '^[[:space:]]*PORT[[:space:]]*=' "$DIR/.env" | tail -1 | cut -d= -f2 | tr -d " \"'") || true
  port=${port:-8080}

  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now relaybox.service relaybox-backup.timer >/dev/null 2>&1 || true
    rm -f "$UNIT_DIR/relaybox.service" "$UNIT_DIR/relaybox-backup.service" "$UNIT_DIR/relaybox-backup.timer"
    if [ "$(readlink /usr/local/bin/relaybox-update 2>/dev/null)" = "$DIR/deploy/update.sh" ]; then rm -f /usr/local/bin/relaybox-update; fi
    systemctl daemon-reload 2>/dev/null || true
    note 'Stopped and removed the Relay Box service and its nightly backup.'
  fi

  if [ -f /etc/caddy/relaybox.caddy ]; then
    rm -f /etc/caddy/relaybox.caddy
    if [ -f /etc/caddy/Caddyfile ]; then
      sed -i '\#^import /etc/caddy/relaybox.caddy$#d' /etc/caddy/Caddyfile
      if ! grep -q '[^[:space:]]' /etc/caddy/Caddyfile && [ -f /etc/caddy/Caddyfile.before-relaybox ]; then
        mv /etc/caddy/Caddyfile.before-relaybox /etc/caddy/Caddyfile
      fi
    fi
    systemctl reload caddy 2>/dev/null || true
    note 'Removed the Relay Box site from Caddy (Caddy itself stays installed).'
  fi

  if command -v tailscale >/dev/null 2>&1 && grep -q ":$port" <<<"$(tailscale serve status 2>/dev/null)"; then
    warn "Tailscale still forwards HTTPS to port $port. To stop that: sudo tailscale serve reset"
    warn '(this clears all of this server'"'"'s Tailscale serve settings).'
  fi

  if [ -d "$DIR" ]; then
    for item in "${CODE_ITEMS[@]}"; do rm -rf "${DIR:?}/$item"; done
    note "Removed the program files from $DIR."
  fi

  if [ -e "$DIR/.env" ] || [ -e "$DIR/data" ]; then
    printf '\n'
    warn "Your settings and data are still in $DIR (.env and data)."
    note 'Keep them to reinstall later with everything in place. Deleting them makes the files Relay Box'
    note 'stored in Telegram unreadable for good, unless you have a copy of .env and data elsewhere.'
    if [ -z "$answer" ] && [ "$HAS_TTY" = yes ]; then
      read -r -p '    Type DELETE to delete them too, or press Enter to keep them: ' answer </dev/tty || true
    fi
    if [ "$answer" = DELETE ] || [ "$answer" = yes ]; then
      rm -rf "${DIR:?}"
      note 'Deleted.'
    else
      note 'Kept.'
    fi
  else
    rmdir "$DIR" 2>/dev/null || true
  fi

  if [ ! -e "$DIR" ] && id -u "$SVC_USER" >/dev/null 2>&1; then
    userdel "$SVC_USER" 2>/dev/null || true
    note "Removed the system user \"$SVC_USER\"."
  fi

  say 'Relay Box is removed.'
  note 'Node.js stays installed. Remove it with your package manager if nothing else uses it.'
}

main "$@"

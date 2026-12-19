#!/usr/bin/env bash
# shellcheck disable=SC2016  # single-quoted JavaScript for node -e is meant to stay unexpanded
# Relay Box updater for Linux servers set up with deploy/install.sh.
#
#   sudo relaybox-update
#   curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/update.sh | sudo bash
#
# Checks GitHub for the latest release and, when it is newer than the installed one, installs it with
# that release's installer. Your settings (.env), data and Telegram sign-in are kept, and nothing is asked
# unless something needs you (a newer Node.js, or a Telegram sign-in that never finished).
#   RELAYBOX_FORCE=yes   install the latest release even when this one is up to date
#   RELAYBOX_DIR=...     where Relay Box is installed (default: the folder its systemd service runs in)
set -euo pipefail

REPO=mikesaraus/relaybox
API_URL="https://api.github.com/repos/$REPO/releases/latest"
RAW_URL="https://raw.githubusercontent.com/$REPO"
INSTALL_CMD="curl -fsSL $RAW_URL/main/deploy/install.sh | sudo bash"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\n\033[31mRelay Box update stopped: %s\033[0m\n' "$*" >&2; exit 1; }

# Where the installer put Relay Box: the folder its systemd service runs in.
installed_dir() {
  local dir
  dir=$(sed -n 's/^WorkingDirectory=//p' /etc/systemd/system/relaybox.service 2>/dev/null | head -n1)
  printf '%s' "${dir:-/opt/relaybox}"
}

latest_version() {
  node -e '
    fetch(process.argv[1], { headers: { accept: "application/vnd.github+json", "user-agent": "relaybox-update" } })
      .then(async (r) => {
        if (!r.ok) throw new Error(`GitHub answered ${r.status} ${r.statusText}`);
        const tag = (await r.json()).tag_name;
        if (!tag) throw new Error("no release found");
        console.log(tag.replace(/^v/, ""));
      })
      .catch((e) => { console.error(`    ${e.message}`); process.exit(1); });' "$API_URL"
}

fetch_to() {
  node -e '
    const [url, dest] = process.argv.slice(1);
    fetch(url).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status} ${r.statusText} for ${url}`);
      require("node:fs").writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
    }).catch((e) => { console.error(`    Download failed: ${e.message}`); process.exit(1); });' "$1" "$2"
}

# is_newer A B: true when version A is newer than version B.
is_newer() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]; }

main() {
  [ "$(id -u)" -eq 0 ] || die 'Run it as root: sudo relaybox-update'
  local dir installed latest
  dir=${RELAYBOX_DIR:-$(installed_dir)}
  [ -f "$dir/src/main.js" ] || die "Relay Box is not installed in $dir. Install it with: $INSTALL_CMD"
  command -v node >/dev/null 2>&1 || die "Node.js is missing. Run the install command, which sets it up: $INSTALL_CMD"

  installed=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version)' "$dir/package.json")
  latest=$(latest_version) || die 'Could not ask GitHub for the latest release. Check the internet connection and try again.'

  if ! is_newer "$latest" "$installed" && [ "${RELAYBOX_FORCE:-}" != yes ]; then
    say "Relay Box $installed is up to date."
    note "(The latest release is $latest. To install it anyway: sudo RELAYBOX_FORCE=yes relaybox-update)"
    return 0
  fi
  if [ "$latest" = "$installed" ]; then say "Reinstalling Relay Box $latest"; else say "Updating Relay Box $installed to $latest"; fi

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  # The installer of that release, so the installer and the files it installs always match.
  fetch_to "$RAW_URL/v$latest/deploy/install.sh" "$TMP/install.sh" || die 'Could not download the installer. Try again.'
  RELAYBOX_DIR=$dir RELAYBOX_HTTPS=${RELAYBOX_HTTPS:-none} RELAYBOX_SETTINGS=keep bash "$TMP/install.sh"
}

# One line, so bash has read all of it before the installer replaces this file.
main "$@"; exit $?

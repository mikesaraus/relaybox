#!/usr/bin/env bash
# shellcheck disable=SC2016  # single-quoted JavaScript for node -e is meant to stay unexpanded
# Relay Box updater for Linux servers set up with deploy/install.sh.
#
#   sudo relaybox-update
#   curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/update.sh | sudo bash
#
# Checks GitHub for the latest release and, when it is newer than the installed one, downloads it, checks
# its signature, and installs it with the installer inside it. Your settings (.env), data and Telegram
# sign-in are kept, and nothing is asked unless something needs you (a newer Node.js, a Telegram sign-in
# that never finished, or a web password too short to unlock the web page).
#   RELAYBOX_FORCE=yes   install the latest release even when this one is up to date
#   RELAYBOX_DIR=...     where Relay Box is installed (default: the folder its systemd service runs in)
set -euo pipefail

REPO=mikesaraus/relaybox
API_URL="https://api.github.com/repos/$REPO/releases/latest"
RAW_URL="https://raw.githubusercontent.com/$REPO"
INSTALL_CMD="curl -fsSL $RAW_URL/main/deploy/install.sh | sudo bash"
# Releases are signed with this key (Ed25519, JWK "x"); scripts/release.js holds the same value.
RELEASE_PUBLIC_KEY=9zwLpxzOLHJ61SGn1U7MCWMg7CzX-L5nGZpLKo1i6eU
# SHA-256 of releases published before signing began (0.1.2), accepted without a signature.
PINNED_SHA256=19fc6c07857c3fe1e21e6d8e94f54b501e190ad887d05482bc37a767364e79fb,61f37356ac719183e3993a8569b1b5faab77902d2af89bfefae62eafaa2891ad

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

# verify_release FILE NAME SUMS SIG: fails unless FILE is a genuine release.
verify_release() {
  cat >"$TMP/verify-release.js" <<'VERIFY'
// verify-release.js FILE NAME SUMS SIG PUBLIC_KEY PINNED: checks a downloaded release file.
// SHA256SUMS must carry a valid Ed25519 signature by the release key, and FILE must match its line there.
// Releases from before signing began are accepted only by their exact SHA-256 (PINNED, comma-separated).
const fs = require('node:fs');
const c = require('node:crypto');
const [file, name, sums, sig, pub, pinned = ''] = process.argv.slice(2);
const fail = (msg) => { console.error(`    ${msg}`); process.exit(1); };
const hash = c.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
if (sig && fs.existsSync(sig) && fs.statSync(sig).size > 0) {
  if (!sums || !fs.existsSync(sums)) fail('The release checksums (SHA256SUMS) are missing.');
  const text = fs.readFileSync(sums);
  let good = false;
  try {
    const key = c.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: pub }, format: 'jwk' });
    good = c.verify(null, text, key, Buffer.from(fs.readFileSync(sig, 'utf8').trim(), 'base64'));
  } catch { good = false; }
  if (!good) fail('The release signature is not valid: this download was not published by Relay Box.');
  const line = text.toString('utf8').split('\n').map((l) => l.trim()).find((l) => l.endsWith(`  ${name}`));
  if (!line || line.split(/\s+/)[0] !== hash) fail(`${name} does not match its signed checksum.`);
  console.log('signed');
} else if (pinned.split(',').includes(hash)) {
  console.log('pinned');
} else {
  fail('This release is not signed, so it cannot be checked. It was not installed.');
}
VERIFY
  node "$TMP/verify-release.js" "$1" "$2" "$3" "$4" "$RELEASE_PUBLIC_KEY" "$PINNED_SHA256" >/dev/null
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
  # The release itself, checked against its signature before anything in it runs. Its own installer then
  # installs it, so the installer and the files it installs always match.
  local base="https://github.com/$REPO/releases/download/v$latest"
  fetch_to "$base/relaybox.tar.gz" "$TMP/relaybox.tar.gz" || die 'Could not download the release. Try again.'
  fetch_to "$base/SHA256SUMS" "$TMP/SHA256SUMS" 2>/dev/null || rm -f "$TMP/SHA256SUMS"
  fetch_to "$base/SHA256SUMS.sig" "$TMP/SHA256SUMS.sig" 2>/dev/null || rm -f "$TMP/SHA256SUMS.sig"
  verify_release "$TMP/relaybox.tar.gz" relaybox.tar.gz "$TMP/SHA256SUMS" "$TMP/SHA256SUMS.sig" \
    || die 'The download could not be verified, so nothing was installed. Try again; if it keeps failing, report it.'
  note 'Signature and checksum verified.'
  mkdir "$TMP/unpacked"
  tar -xzf "$TMP/relaybox.tar.gz" -C "$TMP/unpacked" || die 'Could not unpack the release.'
  local src
  src=$(find "$TMP/unpacked" -maxdepth 3 -path '*/deploy/install.sh' -print -quit)
  [ -n "$src" ] || die 'The release has no installer.'
  src=${src%/deploy/install.sh}
  RELAYBOX_SOURCE=$src RELAYBOX_DIR=$dir RELAYBOX_HTTPS=${RELAYBOX_HTTPS:-none} RELAYBOX_SETTINGS=keep bash "$src/deploy/install.sh"
}

# One line, so bash has read all of it before the installer replaces this file.
main "$@"; exit $?

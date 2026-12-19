#!/usr/bin/env bash
# shellcheck disable=SC2016  # single-quoted JavaScript for node -e is meant to stay unexpanded
# Relay Box installer for Linux servers (Ubuntu, Debian, and other distributions with systemd).
#
#   curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
#
# Installs the latest release into /opt/relaybox, signs it in to Telegram, runs it as a systemd service
# with a nightly backup, and can set up HTTPS (Tailscale, or your own domain with Caddy). With a web server
# or tunnel you set up yourself (Caddy, nginx, Apache, Cloudflare Tunnel), it finds the name it serves Relay
# Box under and adds it to ALLOWED_HOSTS; an update with no name found asks for it once. Needs Node.js 26
# or newer, and offers to install it. Update it later with `sudo relaybox-update` (deploy/update.sh). Run
# this command again to change the settings: each question shows the current value and Enter keeps it; the
# encryption key, S3 keys, data and Telegram sign-in are kept. Remove it with deploy/uninstall.sh.
#
# Unattended installs read these instead of asking (pass them as: curl ... | sudo VAR=value bash):
#   RELAYBOX_TG_API_ID, RELAYBOX_TG_API_HASH   settings for a new install
#   RELAYBOX_WEB_PASSWORD_FILE  a file holding the web page password (at least 12 characters). Better than
#                               RELAYBOX_WEB_PASSWORD, which shows up in the process list and shell history.
#   RELAYBOX_TG_CHANNEL_TITLE   name of the Telegram channel it creates (default: Relay Box Storage)
#   RELAYBOX_TG_BACKUP_TIME     daily backup of the file index to Telegram, 24-hour clock (default: 03:00)
#   RELAYBOX_ENCRYPT_FILES=on|off   encrypt files before they go to Telegram (default: on). off: faster, and
#                               the Telegram app can open them, but Telegram can read them too
#   RELAYBOX_HTTPS=tailscale|caddy|none   RELAYBOX_DOMAIN=files.example.com   RELAYBOX_LOGIN=no
#   RELAYBOX_INSTALL_NODE=yes|no   RELAYBOX_DIR=/opt/relaybox   RELAYBOX_SOURCE=<url, .tar.gz or folder>
#   RELAYBOX_SETTINGS=keep   on an existing install, skip the settings questions (the updater sets it)
set -euo pipefail

RELEASE_URL="https://github.com/mikesaraus/relaybox/releases/latest/download"
RAW_URL="https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy"
MIN_NODE=26
MIN_PW=12 # web page password; shorter ones lock the web page
# Releases are signed with this key (Ed25519, JWK "x"); scripts/release.js holds the same value.
RELEASE_PUBLIC_KEY=9zwLpxzOLHJ61SGn1U7MCWMg7CzX-L5nGZpLKo1i6eU
# SHA-256 of releases published before signing began (0.1.2), accepted without a signature.
PINNED_SHA256=19fc6c07857c3fe1e21e6d8e94f54b501e190ad887d05482bc37a767364e79fb,61f37356ac719183e3993a8569b1b5faab77902d2af89bfefae62eafaa2891ad
DIR="${RELAYBOX_DIR:-/opt/relaybox}"
SVC_USER=relaybox
UNIT_DIR=/etc/systemd/system
# What a release holds. Everything else in $DIR (.env, data/) belongs to you and is never replaced.
CODE_ITEMS=(src public scripts windows deploy docs licenses node_modules package.json package-lock.json
  README.md LICENSE THIRD-PARTY-NOTICES.md .env.example)

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
step() { printf '\n\033[1;36m==>\033[0m %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    \033[33m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31mRelay Box setup stopped: %s\033[0m\n' "$*" >&2; exit 1; }

HAS_TTY=no
if { : </dev/tty; } 2>/dev/null; then HAS_TTY=yes; fi

# ask VAR "Question" [default] [secret]: reads from the terminal, even when this script is piped in.
ask() {
  local __var=$1 prompt=$2 def=${3:-} secret=${4:-} reply=''
  if [ "$HAS_TTY" != yes ]; then printf -v "$__var" '%s' "$def"; return; fi
  [ -n "$def" ] && prompt="$prompt [$def]"
  if [ "$secret" = secret ]; then
    read -r -s -p "    $prompt: " reply </dev/tty || true
    printf '\n' >/dev/tty
  else
    read -r -p "    $prompt: " reply </dev/tty || true
  fi
  printf -v "$__var" '%s' "${reply:-$def}"
}

# confirm "Question" y|n: the default answer is used when there is no terminal.
confirm() {
  local reply
  if [ "$HAS_TTY" != yes ]; then [ "$2" = y ]; return; fi
  if [ "$2" = y ]; then ask reply "$1 [Y/n]"; else ask reply "$1 [y/N]"; fi
  case "${reply:-$2}" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return; }
  node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0
}

node_help() {
  printf '\n\033[31mRelay Box needs Node.js %s or newer.\033[0m\n\n' "$MIN_NODE"
  printf 'Install it, then run the Relay Box install command again:\n'
  printf '  Ubuntu, Debian:  curl -fsSL https://deb.nodesource.com/setup_%s.x | sudo bash - && sudo apt-get install -y nodejs\n' "$MIN_NODE"
  printf '  Fedora, RHEL:    curl -fsSL https://rpm.nodesource.com/setup_%s.x | sudo bash - && sudo dnf install -y nodejs\n' "$MIN_NODE"
  printf '  Anything else:   https://nodejs.org/en/download\n'
}

ensure_node() {
  local major pm='' want=${RELAYBOX_INSTALL_NODE:-}
  major=$(node_major)
  if [ "$major" -ge "$MIN_NODE" ]; then note "Node.js $(node -v) found."; return; fi
  if [ "$major" -eq 0 ]; then warn 'Node.js is not installed.'; else warn "This server has Node.js $(node -v), which is too old."; fi
  if command -v apt-get >/dev/null 2>&1; then pm=apt; elif command -v dnf >/dev/null 2>&1; then pm=dnf; fi
  if [ -z "$want" ] && [ -n "$pm" ]; then
    if confirm "Install Node.js $MIN_NODE now (from NodeSource, the usual source for Node.js on servers)?" y; then want=yes; else want=no; fi
  fi
  if [ "$want" != yes ] || [ -z "$pm" ]; then node_help; exit 1; fi
  command -v curl >/dev/null 2>&1 || { [ "$pm" = apt ] && apt-get install -y curl >/dev/null; }
  if [ "$pm" = apt ]; then
    curl -fsSL "https://deb.nodesource.com/setup_${MIN_NODE}.x" | bash - >/dev/null
    apt-get install -y nodejs >/dev/null
  else
    curl -fsSL "https://rpm.nodesource.com/setup_${MIN_NODE}.x" | bash - >/dev/null
    dnf install -y nodejs >/dev/null
  fi
  hash -r
  [ "$(node_major)" -ge "$MIN_NODE" ] || { node_help; exit 1; }
  note "Installed Node.js $(node -v)."
}

# fetch URL FILE, with Node (so curl is not needed once Node is in place).
fetch() {
  node -e '
    const [url, dest] = process.argv.slice(1);
    fetch(url).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status} ${r.statusText} for ${url}`);
      require("node:fs").writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
    }).catch((e) => { console.error(`    Download failed: ${e.message}`); process.exit(1); });' "$1" "$2"
}

rand_text() { # rand_text LENGTH ALPHABET
  node -e '
    const [n, a] = [Number(process.argv[1]), process.argv[2]];
    const { randomBytes } = require("node:crypto");
    let s = "";
    while (s.length < n) for (const b of randomBytes(64)) if (s.length < n && b < 256 - (256 % a.length)) s += a[b % a.length];
    console.log(s);' "$1" "$2"
}

# verify_release FILE NAME SUMS SIG: stop unless FILE is a genuine release (see the script below).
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
  local how
  how=$(node "$TMP/verify-release.js" "$1" "$2" "$3" "$4" "$RELEASE_PUBLIC_KEY" "$PINNED_SHA256") \
    || die 'The download could not be verified, so nothing was installed. Run the command again; if it keeps failing, report it.'
  if [ "$how" = signed ]; then note 'Signature and checksum verified.'; else note 'Checksum verified (a release from before signing).'; fi
}

# The folder this script sits in, when it is run from an unpacked release or a copy of the project.
local_project() {
  local src=${BASH_SOURCE[0]:-}
  [ -n "$src" ] && [ -f "$src" ] || return 1
  local dir
  dir=$(cd "$(dirname "$src")/.." && pwd)
  [ -f "$dir/src/main.js" ] && [ -f "$dir/package.json" ] && printf '%s' "$dir"
}

# Sets SRC_DIR to an unpacked copy of Relay Box.
get_release() {
  local spec=${RELAYBOX_SOURCE:-}
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  if [ -z "$spec" ] && spec=$(local_project); then note "Using the copy in $spec"; fi
  if [ -z "$spec" ]; then
    note 'Downloading the latest release from GitHub.'
    fetch "$RELEASE_URL/relaybox.tar.gz" "$TMP/relaybox.tar.gz" || die 'Could not download Relay Box.'
    # A release without a signature has no SHA256SUMS.sig; the verifier then accepts only a pinned release.
    fetch "$RELEASE_URL/SHA256SUMS" "$TMP/SHA256SUMS" 2>/dev/null || rm -f "$TMP/SHA256SUMS"
    fetch "$RELEASE_URL/SHA256SUMS.sig" "$TMP/SHA256SUMS.sig" 2>/dev/null || rm -f "$TMP/SHA256SUMS.sig"
    verify_release "$TMP/relaybox.tar.gz" relaybox.tar.gz "$TMP/SHA256SUMS" "$TMP/SHA256SUMS.sig"
    spec=$TMP/relaybox.tar.gz
  elif [[ $spec == http://* || $spec == https://* ]]; then
    fetch "$spec" "$TMP/relaybox.tar.gz" || die "Could not download $spec"
    warn "Not verified: $spec is your own choice (RELAYBOX_SOURCE), not a signed release."
    spec=$TMP/relaybox.tar.gz
  fi
  if [ -d "$spec" ]; then
    SRC_DIR=$(cd "$spec" && pwd)
  else
    [ -f "$spec" ] || die "Not found: $spec"
    mkdir "$TMP/unpacked"
    tar -xzf "$spec" -C "$TMP/unpacked" || die "Could not unpack $spec"
    SRC_DIR=$(find "$TMP/unpacked" -maxdepth 3 -path '*/src/main.js' -print -quit)
    SRC_DIR=${SRC_DIR%/src/main.js}
  fi
  [ -n "$SRC_DIR" ] && [ -f "$SRC_DIR/src/main.js" ] || die "That is not a Relay Box release: $spec"
  VERSION=$(node -p "require(process.argv[1]).version" "$SRC_DIR/package.json")
}

install_files() {
  local item from_source=no
  if [ "$(cd "$SRC_DIR" && pwd -P)" = "$(mkdir -p "$DIR" && cd "$DIR" && pwd -P)" ]; then
    note 'Reusing the files already in place.'
    return
  fi
  # A copy of the source (it has a lockfile) gets its packages from npm; a release brings them along.
  [ -f "$SRC_DIR/package-lock.json" ] && from_source=yes
  mkdir -p "$DIR"
  for item in "${CODE_ITEMS[@]}"; do
    rm -rf "${DIR:?}/$item"
    [ -e "$SRC_DIR/$item" ] || continue
    [ "$item" = node_modules ] && [ "$from_source" = yes ] && continue
    cp -R "$SRC_DIR/$item" "$DIR/$item"
  done
  if [ "$from_source" = yes ]; then
    note 'Installing packages with npm.'
    (cd "$DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error) || die 'npm could not install the packages.'
  fi
  chown -R root:root "${CODE_ITEMS[@]/#/$DIR/}" 2>/dev/null || true
  chmod -R go-w "$DIR"
  chmod 755 "$DIR"
}

ensure_user() {
  if ! id -u "$SVC_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DIR" --no-create-home --shell "$(command -v nologin || echo /bin/false)" "$SVC_USER"
    note "Created the system user \"$SVC_USER\" that Relay Box runs as."
  fi
  mkdir -p "$DIR/data"
  chown -R "$SVC_USER:$SVC_USER" "$DIR/data"
  chmod 700 "$DIR/data"
}

env_get() { # env_get KEY: value from .env, quotes removed
  local line
  line=$(grep -E "^[[:space:]]*$1[[:space:]]*=" "$DIR/.env" 2>/dev/null | tail -1) || true
  line=${line#*=}
  line=${line#"${line%%[![:space:]]*}"}
  line=${line%"${line##*[![:space:]]}"}
  if [ ${#line} -ge 2 ]; then
    case "${line:0:1}${line: -1}" in "''" | '""' | '``') line=${line:1:${#line}-2} ;; esac
  fi
  printf '%s' "$line"
}

env_quote() { # quote a value with a quote character it does not contain (single quotes are taken literally)
  local v=$1
  if [[ $v =~ ^[A-Za-z0-9_.@:/+=-]*$ ]]; then printf '%s' "$v"
  elif [[ $v != *"'"* ]]; then printf "'%s'" "$v"
  elif [[ $v != *'"'* ]]; then printf '"%s"' "$v"
  elif [[ $v != *'`'* ]]; then printf '`%s`' "$v"
  else die "That value uses all three quote characters (' \" \`). Leave one of them out."
  fi
}

free_port() {
  local p
  for p in $(seq 8080 8099); do
    if node -e 'const s = require("node:net").createServer().once("error", () => process.exit(1)).listen(Number(process.argv[1]), "127.0.0.1", () => s.close())' "$p" 2>/dev/null; then
      echo "$p"; return
    fi
  done
  echo 8080
}

# encryption_state [on|off]: whether new uploads are encrypted, as Relay Box will see it (the switch on the
# web page and ENCRYPT_FILES in .env: the latest change wins); with on or off, sets it. Fails before install.
encryption_state() { (cd "$DIR" && runuser -u "$SVC_USER" -- node scripts/encryption.js "$@") 2>/dev/null; }

# on_off VALUE DEFAULT: on or off for yes/no/true/false/1/0 (any case); DEFAULT when VALUE is empty or not one of them.
on_off() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    on | yes | y | true | 1) echo on ;;
    off | no | n | false | 0) echo off ;;
    *) echo "$2" ;;
  esac
}

valid_time() { [[ $1 =~ ^([01]?[0-9]|2[0-3]):[0-5][0-9]$ ]]; }

new_password() { rand_text 24 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; }

# ask_password VAR PROMPT KEEP: asks until the answer is empty or at least MIN_PW characters long. Empty means
# "keep the current one" when KEEP is yes, and "make one up" otherwise (then MADE_PASSWORD is set).
ask_password() {
  local __pvar=$1 prompt=$2 keep=$3 reply
  while :; do
    ask reply "$prompt" '' secret
    if [ -z "$reply" ]; then
      [ "$keep" = yes ] && break
      reply=$(new_password); MADE_PASSWORD=$reply; break
    fi
    [ "${#reply}" -ge "$MIN_PW" ] && break
    warn "Use at least $MIN_PW characters: a short password can be guessed. Try again."
  done
  printf -v "$__pvar" '%s' "$reply"
}

# The password given for an unattended install, from RELAYBOX_WEB_PASSWORD_FILE or RELAYBOX_WEB_PASSWORD.
given_password() {
  local pw=${RELAYBOX_WEB_PASSWORD:-}
  if [ -n "${RELAYBOX_WEB_PASSWORD_FILE:-}" ]; then
    [ -r "$RELAYBOX_WEB_PASSWORD_FILE" ] || die "Cannot read RELAYBOX_WEB_PASSWORD_FILE ($RELAYBOX_WEB_PASSWORD_FILE)."
    pw=$(head -n1 "$RELAYBOX_WEB_PASSWORD_FILE" | tr -d '\r')
  fi
  if [ -n "$pw" ] && [ "${#pw}" -lt "$MIN_PW" ]; then die "The web page password must be at least $MIN_PW characters."; fi
  printf '%s' "$pw"
}

# An existing install whose password is too short (made before the minimum): the web page stays locked until
# it is replaced, so ask for a new one now.
fix_short_password() {
  local cur
  cur=$(env_get WEB_PASSWORD)
  [ "${#cur}" -ge "$MIN_PW" ] && return 0
  printf '\n'
  warn "Your web page password is shorter than $MIN_PW characters, so Relay Box keeps the web page locked."
  if [ "$HAS_TTY" != yes ]; then
    warn "Choose a longer one: run the install command again, or set WEB_PASSWORD in $DIR/.env and restart Relay Box."
    return 0
  fi
  local pw
  ask_password pw "New web page password (at least $MIN_PW characters; leave empty to have one made up)" no
  set_env WEB_PASSWORD "$pw"
  note "Saved in $DIR/.env"
}

# set_env KEY VALUE: put KEY=VALUE in .env in place of KEY's line (or add it); every other line is kept as is.
set_env() {
  node -e '
    const fs = require("node:fs");
    const [file, key, line] = process.argv.slice(1);
    const re = new RegExp(`^\\s*${key}\\s*=`);
    let found = false;
    const lines = fs.readFileSync(file, "utf8").split("\n").flatMap((l) => {
      if (!re.test(l)) return [l];
      if (found) return [];
      found = true;
      return [line];
    });
    if (!found) lines.splice(lines.at(-1) === "" ? -1 : lines.length, 0, line);
    fs.writeFileSync(file, lines.join("\n"));' "$DIR/.env" "$1" "$1=$(env_quote "$2")"
}

# host_list "A, https://B/x": the names in it, lower-case, comma-separated, without scheme, port or path.
# Fails when one of them is not a host name.
host_list() {
  local raw h out=''
  IFS=',' read -r -a raw <<<"$1"
  for h in "${raw[@]}"; do
    h=$(printf '%s' "$h" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
    h=${h#*://}; h=${h%%/*}; h=${h%:*}
    [ -n "$h" ] || continue
    [[ $h =~ ^[a-z0-9-]+(\.[a-z0-9-]+)*$ ]] || return 1
    [[ ",$out," == *",$h,"* ]] || out+=${out:+,}$h
  done
  printf '%s' "$out"
}

# The web page answers only to the names it knows (DNS rebinding protection): IP addresses, localhost,
# Tailscale names, RELAYBOX_DOMAIN and ALLOWED_HOSTS. A web server or tunnel set up by hand (Caddy, nginx,
# Apache, Cloudflare Tunnel) passes requests on under its own name, so that name goes in ALLOWED_HOSTS:
# found in its settings, or asked once on an update when none is found. Runs before Relay Box starts.
allow_web_names() {
  local found allowed known name new='' answer
  found=$(node "$DIR/scripts/find-proxy-hosts.js" "$PORT" 2>/dev/null) || true
  allowed=$(host_list "$(env_get ALLOWED_HOSTS)") || allowed=$(env_get ALLOWED_HOSTS)
  known=",$(host_list "$(env_get RELAYBOX_DOMAIN)" || true),$allowed,"
  for name in $found; do [[ $known == *",$name,"* ]] || new+=${new:+,}$name; done
  if [ -n "$new" ]; then
    set_env ALLOWED_HOSTS "${allowed:+$allowed,}$new"
    note "The web page now also answers to ${new//,/, } (found in this server's web server or tunnel settings)."
    return 0
  fi
  # Nothing found. Ask on an update that has no name yet (once: the answer, even none, is saved).
  [ "$UPDATE" = yes ] || return 0
  [ "$known" = ',,,' ] || return 0
  grep -qE '^[[:space:]]*ALLOWED_HOSTS[[:space:]]*=' "$DIR/.env" && return 0
  detect_public_url
  [ -z "$PUBLIC_URL" ] || return 0
  if [ "$HAS_TTY" != yes ]; then
    warn 'If you open the web page by a domain name (through your own web server or tunnel), Relay Box now'
    warn "refuses it until you add the name: sudo sh -c \"printf '\\nALLOWED_HOSTS=files.example.com\\n' >> $DIR/.env\""
    return 0
  fi
  note 'Relay Box now answers only to names it knows, so that other websites cannot reach it through your browser.'
  note 'Do you open the web page by a domain name, through a web server or tunnel you set up yourself?'
  while true; do
    ask answer 'Its name, such as files.example.com (several: comma-separated; Enter if none)'
    if answer=$(host_list "$answer"); then break; fi
    warn 'That is not a host name. Type just the name, such as files.example.com.'
  done
  set_env ALLOWED_HOSTS "$answer"
  if [ -n "$answer" ]; then note "Saved: the web page answers to ${answer//,/, }."
  else note "Saved. Add a name later as ALLOWED_HOSTS in $DIR/.env (then: sudo systemctl restart relaybox)."; fi
}

# The settings questions. A new install gets a new .env with made-up keys. On an existing one each question
# shows the current value, Enter keeps it, and only changed values are written: the encryption key, S3 keys
# and everything else in .env stay as they are. RELAYBOX_SETTINGS=keep (the updater) skips the questions.
settings() {
  local api_id=${RELAYBOX_TG_API_ID:-} api_hash=${RELAYBOX_TG_API_HASH:-} pw port
  pw=$(given_password)
  local title=${RELAYBOX_TG_CHANNEL_TITLE:-} backup_time=${RELAYBOX_TG_BACKUP_TIME:-} encrypt=${RELAYBOX_ENCRYPT_FILES:-}
  local cur_id='' cur_hash='' cur_title='' cur_time='' cur_pw='' default_title='Relay Box Storage' default_time='03:00'
  local cur_enc=on
  local asking=$HAS_TTY changed=()
  if [ "$FRESH" = no ]; then
    if [ "${RELAYBOX_SETTINGS:-}" = keep ]; then note "Keeping your settings in $DIR/.env"; fix_short_password; return; fi
    cur_id=$(env_get TG_API_ID); cur_hash=$(env_get TG_API_HASH); cur_title=$(env_get TG_CHANNEL_TITLE)
    cur_time=$(env_get TG_BACKUP_TIME); cur_pw=$(env_get WEB_PASSWORD)
    cur_enc=$(encryption_state) || cur_enc=''
    cur_enc=$(on_off "$cur_enc" "$(on_off "$(env_get ENCRYPT_FILES)" on)")
    default_title=${cur_title:-$default_title}; default_time=${cur_time:-$default_time}
    if [ "$asking" = yes ]; then
      note "Relay Box is already set up. Each question shows the current value: Enter keeps it."
      note "Your encryption key and S3 keys are never changed."
    fi
  else
    note 'Relay Box needs your Telegram API keys. Get them once at https://my.telegram.org'
    note '(sign in, then "API development tools"). They stay on this server.'
  fi

  if [ "$asking" = yes ] && [ -z "$api_id" ]; then
    while :; do
      ask api_id 'api_id' "$cur_id"
      [[ $api_id =~ ^[0-9]+$ ]] && break
      warn 'The api_id is a number. Try again.'
    done
  fi
  api_id=${api_id:-$cur_id}
  [[ $api_id =~ ^[0-9]+$ ]] || die 'Set RELAYBOX_TG_API_ID to your api_id (there is no terminal to ask in).'

  if [ "$asking" = yes ] && [ -z "$api_hash" ]; then
    local hint='hidden as you type'
    [ -n "$cur_hash" ] && hint='hidden as you type; Enter keeps the current one'
    while :; do
      ask api_hash "api_hash ($hint)" '' secret
      [ -z "$api_hash" ] && [ -n "$cur_hash" ] && break
      [[ $api_hash =~ ^[0-9a-fA-F]{32}$ ]] && break
      warn 'The api_hash is 32 letters and numbers (0-9, a-f). Try again.'
    done
  fi
  api_hash=${api_hash:-$cur_hash}
  [[ $api_hash =~ ^[0-9a-fA-F]{32}$ ]] || die 'Set RELAYBOX_TG_API_HASH to the 32-character api_hash.'

  if [ "$asking" = yes ] && [ -z "$title" ]; then
    printf '\n'
    if [ "$FRESH" = yes ]; then
      note 'Relay Box keeps your files in a private Telegram channel it creates. What should it be called?'
      note '(Used only when the channel is created. You can rename it in Telegram later.)'
    else
      note 'Name for the Telegram channels Relay Box creates. It does not rename channels that already exist:'
      note 'rename those in the Telegram app.'
    fi
    while :; do
      ask title 'Channel name' "$default_title"
      [ "${#title}" -le 128 ] && break
      warn 'Telegram allows up to 128 characters. Try a shorter name.'
    done
  fi
  title=${title:-$default_title}
  [ "${#title}" -le 128 ] || die 'RELAYBOX_TG_CHANNEL_TITLE is longer than the 128 characters Telegram allows.'

  if [ "$asking" = yes ] && [ -z "$backup_time" ]; then
    printf '\n'
    note "Each day Relay Box sends a backup of its file index to a second Telegram channel, \"[BACKUP] $title\"."
    note "When should it run? This server's clock says $(date +%H:%M) now (time zone $(date +%Z)). Use the 24-hour clock."
    while :; do
      ask backup_time 'Backup time' "$default_time"
      valid_time "$backup_time" && break
      warn 'Use a time like 03:00 or 21:30.'
    done
  fi
  backup_time=${backup_time:-$default_time}
  valid_time "$backup_time" || die "RELAYBOX_TG_BACKUP_TIME must be a time like 03:00, not \"$backup_time\"."
  [[ $backup_time == ?:?? ]] && backup_time=0$backup_time

  if [ "$asking" = yes ] && [ -z "$encrypt" ]; then
    printf '\n'
    note 'Encrypt your files before they go to Telegram?'
    note '  on:  only Relay Box can read them (recommended). In Telegram they are unreadable chunk.bin files.'
    note '  off: faster, and you can open photos, videos and other files right in the Telegram app; but Telegram,'
    note '       and anyone who gets into this Telegram account, can read them too.'
    [ "$FRESH" = no ] && note 'A change applies to new uploads only: files already stored stay as they are.'
    while :; do
      ask encrypt 'Encrypt files (on/off)' "$cur_enc"
      [ -n "$(on_off "$encrypt" '')" ] && break
      warn 'Answer on or off.'
    done
  fi
  encrypt=$(on_off "${encrypt:-$cur_enc}" '')
  [ -n "$encrypt" ] || die 'RELAYBOX_ENCRYPT_FILES must be on or off.'

  if [ "$asking" = yes ] && [ -z "$pw" ]; then
    printf '\n'
    if [ "$FRESH" = yes ]; then
      note "Choose a password for the Relay Box web page (at least $MIN_PW characters)."
      ask_password pw 'Password (leave empty to have a long one made up for you)' no
    elif [ "${#cur_pw}" -lt "$MIN_PW" ]; then
      warn "The current web page password is shorter than $MIN_PW characters, so the web page is locked. Choose a new one."
      ask_password pw 'New web page password (leave empty to have one made up)' no
    else
      ask_password pw 'Web page password (hidden as you type; Enter keeps the current one)' yes
    fi
  fi

  if [ "$FRESH" = no ]; then
    # Write only what differs from .env, so Enter everywhere leaves the file exactly as it was.
    [ "$api_id" != "$cur_id" ] && { set_env TG_API_ID "$api_id"; changed+=('api_id'); }
    [ "$api_hash" != "$cur_hash" ] && { set_env TG_API_HASH "$api_hash"; changed+=('api_hash'); }
    [ "$title" != "${cur_title:-Relay Box Storage}" ] && { set_env TG_CHANNEL_TITLE "$title"; changed+=('channel name'); }
    [ "$backup_time" != "${cur_time:-03:00}" ] && { set_env TG_BACKUP_TIME "$backup_time"; changed+=('backup time'); }
    [ "$encrypt" != "$cur_enc" ] && changed+=("file encryption ($encrypt)")
    # .env and the web page's switch agree afterwards, so neither overrides the other at the next start.
    if [ "$encrypt" != "$cur_enc" ] || [ "$(on_off "$(env_get ENCRYPT_FILES)" on)" != "$encrypt" ]; then
      set_env ENCRYPT_FILES "$encrypt"
      encryption_state "$encrypt" >/dev/null || true
    fi
    [ -n "$pw" ] && [ "$pw" != "$cur_pw" ] && { set_env WEB_PASSWORD "$pw"; changed+=('web password'); }
    if [ ${#changed[@]} -eq 0 ]; then note "No changes. Keeping your settings in $DIR/.env"
    else
      local list
      list=$(printf '%s, ' "${changed[@]}")
      note "Changed: ${list%, }. Saved in $DIR/.env"
    fi
    return 0
  fi

  if [ -z "$pw" ]; then pw=$(new_password); MADE_PASSWORD=$pw; fi
  port=$(free_port)
  (
    umask 077
    {
      echo '# Relay Box settings. See .env.example for every option.'
      echo '# KEEP A COPY OF THIS FILE SOMEWHERE SAFE. Without ENCRYPTION_KEY your files in Telegram cannot be read.'
      echo "TG_API_ID=$api_id"
      echo "TG_API_HASH=$api_hash"
      echo "TG_CHANNEL_TITLE=$(env_quote "$title")"
      echo "TG_BACKUP_TIME=$backup_time"
      echo "ENCRYPT_FILES=$encrypt"
      echo "S3_ACCESS_KEY=$(rand_text 20 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')"
      echo "S3_SECRET_KEY=$(rand_text 40 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')"
      echo "ENCRYPTION_KEY=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"
      echo "WEB_PASSWORD=$(env_quote "$pw")"
      echo "PORT=$port"
    } >"$DIR/.env"
  )
  chown "$SVC_USER:$SVC_USER" "$DIR/.env"
  chmod 600 "$DIR/.env"
  note "Saved in $DIR/.env (readable only by Relay Box and root)."
}

signed_in() { [ -s "$DIR/data/session.txt" ]; }

sign_in() {
  if signed_in; then note 'Already signed in.'; return 0; fi
  if [ "${RELAYBOX_LOGIN:-}" = no ] || [ "$HAS_TTY" != yes ]; then return 1; fi
  note 'Telegram sends a code to your Telegram app. Relay Box keeps your files in a private channel it creates.'
  note 'Tip: use a Telegram account just for Relay Box. Its sign-in, kept on this server, can read every chat'
  note 'of the account it belongs to, so a separate account keeps your own chats out of reach.'
  (cd "$DIR" && runuser -u "$SVC_USER" -- node scripts/login.js) </dev/tty || return 1
  signed_in
}

install_service() {
  local node_bin
  node_bin=$(command -v node)
  sed -e "s#/opt/relaybox#$DIR#g" -e "s#^ExecStart=/usr/bin/env node #ExecStart=$node_bin #" \
    "$DIR/deploy/relaybox.service" >"$UNIT_DIR/relaybox.service"
  cat >"$UNIT_DIR/relaybox-backup.service" <<EOF
[Unit]
Description=Relay Box: back up the file index (data/backups, keeps the newest 14)

[Service]
Type=oneshot
User=$SVC_USER
Group=$SVC_USER
WorkingDirectory=$DIR
ExecStart=$node_bin $DIR/scripts/backup.js
# The same limits as the Relay Box service: it may only write to its data folder.
UMask=0077
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
ReadWritePaths=$DIR/data
EOF
  cat >"$UNIT_DIR/relaybox-backup.timer" <<EOF
[Unit]
Description=Relay Box nightly backup

[Timer]
OnCalendar=*-*-* 03:00:00
RandomizedDelaySec=15min
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable relaybox >/dev/null 2>&1
  systemctl enable --now relaybox-backup.timer >/dev/null 2>&1
  # The update command: sudo relaybox-update
  if [ -f "$DIR/deploy/update.sh" ]; then
    chmod 755 "$DIR/deploy/update.sh"
    ln -sfn "$DIR/deploy/update.sh" /usr/local/bin/relaybox-update
  fi
}

wait_for_server() {
  node -e '
    const url = process.argv[1];
    const until = Date.now() + 40000;
    const tryOnce = () => fetch(url).then(() => process.exit(0), () => Date.now() > until ? process.exit(1) : setTimeout(tryOnce, 700));
    tryOnce();' "http://127.0.0.1:$PORT/"
}

detect_public_url() {
  local domain name
  if [ -f /etc/caddy/relaybox.caddy ]; then
    domain=$(awk 'NR==1 {print $1}' /etc/caddy/relaybox.caddy)
    [ -n "$domain" ] && PUBLIC_URL="https://$domain" && return
  fi
  if command -v tailscale >/dev/null 2>&1 && grep -q ":$PORT" <<<"$(tailscale serve status 2>/dev/null)"; then
    name=$(tailscale status --json 2>/dev/null | node -e 'let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => { try { console.log(JSON.parse(s).Self.DNSName.replace(/\.$/, "")); } catch {} });')
    [ -n "$name" ] && PUBLIC_URL="https://$name"
  fi
}

setup_tailscale() {
  if ! command -v tailscale >/dev/null 2>&1; then
    note 'Installing Tailscale.'
    command -v curl >/dev/null 2>&1 || die 'curl is needed to install Tailscale.'
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  fi
  if ! tailscale status >/dev/null 2>&1; then
    if [ "$HAS_TTY" != yes ]; then warn "Finish with: sudo tailscale up && sudo tailscale serve --bg $PORT"; return; fi
    note 'Open the link below and sign in to add this server to your Tailscale network.'
    tailscale up </dev/tty
  fi
  note 'Turning on HTTPS for Relay Box in your Tailscale network (it may ask you to enable HTTPS once, with a link).'
  tailscale serve --bg "$PORT" </dev/tty >/dev/null || warn "Tailscale did not finish. Run: sudo tailscale serve --bg $PORT"
  detect_public_url
  https_settings
}

install_caddy() {
  command -v apt-get >/dev/null 2>&1 || die 'Install Caddy (https://caddyserver.com/docs/install), then run this again.'
  note 'Installing Caddy.'
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' >/etc/apt/sources.list.d/caddy-stable.list
  apt-get update >/dev/null
  apt-get install -y caddy >/dev/null
}

setup_caddy() {
  local domain=${RELAYBOX_DOMAIN:-} ip mine cf=/etc/caddy/Caddyfile
  while [ -z "$domain" ]; do
    [ "$HAS_TTY" = yes ] || die 'Set RELAYBOX_DOMAIN to your domain.'
    ask domain 'Your domain for Relay Box (for example files.example.com)'
  done
  domain=${domain#*://}
  domain=${domain%%/*}
  ip=$(getent ahostsv4 "$domain" 2>/dev/null | awk 'NR==1 {print $1}') || true
  mine=$(hostname -I 2>/dev/null || true)
  if [ -z "$ip" ]; then
    warn "$domain does not resolve yet. Add an A record pointing to this server; Caddy retries until it works."
  elif [[ " $mine " != *" $ip "* ]]; then
    warn "$domain points to $ip, which is not one of this server's addresses ($mine). Check the A record if HTTPS does not start."
  fi
  command -v caddy >/dev/null 2>&1 || install_caddy
  mkdir -p /etc/caddy
  cat >/etc/caddy/relaybox.caddy <<EOF
$domain {
	encode zstd gzip
	reverse_proxy 127.0.0.1:$PORT {
		flush_interval -1
	}
}
EOF
  if ! grep -qsx 'import /etc/caddy/relaybox.caddy' "$cf"; then
    if [ ! -s "$cf" ] || grep -q 'The Caddyfile is an easy way to configure your Caddy web server' "$cf"; then
      [ -s "$cf" ] && cp "$cf" "$cf.before-relaybox"
      echo 'import /etc/caddy/relaybox.caddy' >"$cf"
    else
      printf '\nimport /etc/caddy/relaybox.caddy\n' >>"$cf"
    fi
  fi
  caddy validate --config "$cf" --adapter caddyfile >/dev/null 2>&1 || die "Caddy does not accept $cf. Check it with: caddy validate --config $cf"
  if command -v ufw >/dev/null 2>&1 && grep -q 'Status: active' <<<"$(ufw status 2>/dev/null)"; then
    ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && ufw allow 443/udp >/dev/null
    note 'Opened ports 80 and 443 in the firewall.'
  fi
  systemctl enable caddy >/dev/null 2>&1 || true
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  https_settings "$domain"
  PUBLIC_URL="https://$domain"
  note "Caddy is getting an HTTPS certificate for $domain (usually under a minute)."
}

# Behind HTTPS (Caddy or Tailscale) the sign-in cookie is always Secure. Restarts Relay Box when .env changed.
https_settings() {
  local restart=no
  if [ "$(env_get SECURE_COOKIES)" = '' ]; then set_env SECURE_COOKIES on; restart=yes; fi
  if [ -n "${1:-}" ] && [ "$(env_get RELAYBOX_DOMAIN)" != "$1" ]; then set_env RELAYBOX_DOMAIN "$1"; restart=yes; fi
  if [ "$restart" = yes ] && systemctl is-active --quiet relaybox; then systemctl restart relaybox; fi
  return 0
}

setup_https() {
  local choice=${RELAYBOX_HTTPS:-} pick
  if [ -z "$choice" ]; then
    detect_public_url
    if [ -n "$PUBLIC_URL" ]; then https_settings "$(awk 'NR==1 {print $1}' /etc/caddy/relaybox.caddy 2>/dev/null)"; return 0; fi
    # Ask only while no HTTPS is set up (so updates do not ask again).
    [ "$HAS_TTY" = yes ] || return 0
    step 'HTTPS'
    note 'How will you reach Relay Box?'
    note '  1) Privately, from your own devices, with Tailscale (recommended)'
    note '  2) Publicly, on your own domain, with Caddy'
    note '  3) Not now (only from this server; set it up later)'
    ask pick 'Choose 1, 2 or 3' 1
    case $pick in 1) choice=tailscale ;; 2) choice=caddy ;; *) choice=none ;; esac
  fi
  case $choice in
    tailscale) step 'Setting up Tailscale'; setup_tailscale ;;
    caddy) step 'Setting up HTTPS on your domain'; setup_caddy ;;
    none) # an update: keep what is there, and give an existing HTTPS setup its settings
      detect_public_url
      if [ -n "$PUBLIC_URL" ]; then https_settings "$(awk 'NR==1 {print $1}' /etc/caddy/relaybox.caddy 2>/dev/null)"; fi ;;
    *) warn "Unknown RELAYBOX_HTTPS value \"$choice\" (use tailscale, caddy or none)." ;;
  esac
}

summary() {
  local key secret_hint="sudo grep S3_SECRET_KEY $DIR/.env"
  key=$(env_get S3_ACCESS_KEY)
  [ -n "$PUBLIC_URL" ] || detect_public_url
  if [ "$UPDATE" = yes ]; then say "Relay Box is updated to $VERSION."; else say "Relay Box $VERSION is installed."; fi
  local names
  names=$(env_get ALLOWED_HOSTS)
  if [ -n "$PUBLIC_URL" ]; then
    note "Web page:     $PUBLIC_URL"
  elif [ -n "$names" ]; then
    note "Web page:     ${names//,/, } (through your own web server or tunnel), or http://127.0.0.1:$PORT here"
  else
    note "Web page:     http://127.0.0.1:$PORT, on this server only. From your computer:"
    note "              ssh -L $PORT:127.0.0.1:$PORT <you>@<this server>, then open http://127.0.0.1:$PORT"
    note "              For HTTPS, run the install command again and choose Tailscale or your domain."
  fi
  if [ -n "${MADE_PASSWORD:-}" ]; then
    # Only on a terminal: an unattended install's output often ends up in logs.
    if [ "$HAS_TTY" = yes ] && [ -t 1 ]; then note "Password:     $MADE_PASSWORD   (write it down; it is also in $DIR/.env)"
    else note "Password:     made up for you; see it with: sudo grep WEB_PASSWORD $DIR/.env"; fi
  fi
  note "S3 endpoint:  ${PUBLIC_URL:-http://127.0.0.1:$PORT}   (path-style, any region)"
  note "Access key:   $key"
  note "Secret key:   $secret_hint"
  local enc
  enc=$(encryption_state) || enc=''
  if [ "$(on_off "$enc" "$(on_off "$(env_get ENCRYPT_FILES)" on)")" = on ]; then note 'Files:        encrypted before they go to Telegram'
  else note 'Files:        not encrypted: new files are readable in Telegram'; fi
  local bt ch
  bt=$(env_get TG_BACKUP_TIME); ch=$(env_get TG_CHANNEL_TITLE)
  case "$(env_get TG_BACKUP | tr '[:upper:]' '[:lower:]')" in
    off | no | false | 0) note "Backups:      nightly at 03:00 into $DIR/data/backups (the Telegram backup is off)" ;;
    *) note "Backups:      daily at ${bt:-03:00} to the Telegram channel \"[BACKUP] ${ch:-Relay Box Storage}\""
       note "              and nightly at 03:00 into $DIR/data/backups" ;;
  esac
  if [ "$SIGNED" != yes ]; then
    printf '\n'
    warn 'Relay Box is not signed in to Telegram yet, so it is not running. Sign in, then start it:'
    warn "  cd $DIR && sudo runuser -u $SVC_USER -- node scripts/login.js && sudo systemctl start relaybox"
  fi
  printf '\n'
  warn "Back up $DIR/.env and $DIR/data. Without them your files in Telegram cannot be read."
  note 'Logs: journalctl -u relaybox -f    Status: systemctl status relaybox'
  note "Update: sudo relaybox-update    Remove: curl -fsSL $RAW_URL/uninstall.sh | sudo bash"
}

main() {
  [ "$(id -u)" -eq 0 ] || die "Run it as root: curl -fsSL $RAW_URL/install.sh | sudo bash"
  [ "$(uname -s)" = Linux ] || die 'This installer is for Linux servers. On Windows use windows/install.ps1; elsewhere see docs/DEPLOY.md.'
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] || die 'This installer needs systemd. For other ways, see "On a server by hand" in docs/DEPLOY.md.'
  say 'Relay Box installer'
  FRESH=yes
  [ -f "$DIR/.env" ] && FRESH=no
  UPDATE=no
  [ -f "$DIR/src/main.js" ] && UPDATE=yes
  PUBLIC_URL=''
  SIGNED=no
  if [ "$FRESH" = yes ] && [ "$UPDATE" = no ] && [ "$HAS_TTY" = yes ]; then
    note "Already use Relay Box on another computer? Stop here (Ctrl+C), copy its .env and data folder"
    note "to $DIR on this server, and run this again: your files and Telegram sign-in come along."
  fi

  step 'Checking Node.js'
  ensure_node

  step 'Getting Relay Box'
  get_release
  systemctl stop relaybox 2>/dev/null || true
  install_files
  ensure_user
  note "Relay Box $VERSION is in $DIR"

  step 'Settings'
  settings
  chown "$SVC_USER:$SVC_USER" "$DIR/.env"
  chmod 600 "$DIR/.env"
  PORT=$(env_get PORT)
  PORT=${PORT:-8080}
  allow_web_names

  step 'Telegram sign-in'
  if sign_in; then SIGNED=yes; else warn 'Skipped for now.'; fi

  step 'Starting Relay Box'
  install_service
  if [ "$SIGNED" = yes ]; then
    systemctl restart relaybox
    if wait_for_server; then
      note "Running on 127.0.0.1:$PORT, and it starts by itself after a reboot."
    else
      journalctl -u relaybox -n 20 --no-pager 2>/dev/null | sed 's/^/    /' || true
      die "Relay Box did not start. See the log above (journalctl -u relaybox)."
    fi
  fi

  setup_https
  summary
}

main "$@"

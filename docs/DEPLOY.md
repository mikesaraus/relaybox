# Relay Box guide

Everything about installing, using and running Relay Box. The [README](../README.md) has the short
version.

**Install**
- [What you need](#what-you-need)
- [On a Linux server, with one command](#on-a-linux-server-with-one-command) (recommended)
- [On a Windows PC](#on-a-windows-pc)
- [On your own computer (macOS, Linux)](#on-your-own-computer-macos-linux)
- [On a server by hand: Docker or systemd](#on-a-server-by-hand-docker-or-systemd)

**Use**
- [The web page](#the-web-page)
- [S3 tools](#s3-tools)
- [Your own apps](#your-own-apps)
- [Windows drive letter](#windows-drive-letter)

**Run**
- [Encrypted or not](#encrypted-or-not)
- [Backups and restoring](#backups-and-restoring)
- [Updating](#updating)
- [Changing settings](#changing-settings)
- [Everyday commands](#everyday-commands)
- [Removing it](#removing-it)
- [Troubleshooting](#troubleshooting)
- [How it works](#how-it-works)
- [Things to know](#things-to-know)

---

# Install

## What you need

- **Telegram API keys.** Sign in at <https://my.telegram.org>, open *API development tools* and create
  an app (any name; platform "Desktop" is fine). Note the **api_id** (a number) and **api_hash**
  (32 letters and digits). They stay on your machine.
- **Your phone with Telegram**, for the sign-in code (and your two-step verification password, if you
  use one).
- **Node.js 26 or newer.** The Linux installer offers to install it; on Windows, get it from
  <https://nodejs.org/en/download> (or `winget install OpenJS.NodeJS.LTS`).

Relay Box creates a private Telegram channel to hold your files (named **Relay Box Storage** unless you
choose another name). Don't post in it: every message is part of a stored file.

> **Never run two copies of Relay Box on the same data.** Each copy keeps its own file index, so files
> uploaded through one are invisible to the other. When you move Relay Box, stop the old copy first.

## On a Linux server, with one command

For a small always-on server (VPS) from Hetzner, DigitalOcean, Vultr, Linode or similar, so you can
reach Relay Box from anywhere and your apps can use it around the clock.

| | Minimum |
|---|---|
| System | Ubuntu 22.04 or 24.04, or Debian 12 or 13 (anything with systemd) |
| CPU / RAM | 1 vCPU, 1 GB |
| Disk | 20 GB **plus 2× your largest single upload** (up to about 4 GB): each upload is held on disk briefly while it is encrypted and sent to Telegram |

**1. Already using Relay Box on another computer?** Keep your files and Telegram sign-in by copying
your settings and data folder to the server first. Stop Relay Box on that computer, then, in its
Relay Box folder:

```sh
ssh root@YOUR_SERVER_IP mkdir -p /opt/relaybox
rsync -av --exclude tmp .env data root@YOUR_SERVER_IP:/opt/relaybox/
```

Don't start the old copy again afterwards. Starting fresh? Skip this.

**2. On the server**, as root or with sudo:

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
```

It installs the latest release into `/opt/relaybox` (checking its signature, so a tampered download is
refused) and asks, in order:

1. **Node.js 26**, if it is missing: answer yes and it installs it.
2. **Settings** (skipped when you copied a `.env`):
   - your `api_id`, then your `api_hash` (hidden as you type);
   - the **channel name**: press Enter to keep `Relay Box Storage`, or type your own;
   - the **backup time** for the daily backup to Telegram: press Enter to keep `03:00`. It shows the
     server's current time and time zone (often UTC on a VPS), so you can pick a quiet hour;
   - whether to **encrypt files**: press Enter to keep `on` (only Relay Box can read them), or answer
     `off` to send them to Telegram as they are, so the Telegram app can open them (see
     [Encrypted or not](#encrypted-or-not); you can change it later on the web page);
   - a **web password** of at least 12 characters: leave it empty and a long one is made up for you.

   It makes up the S3 keys and the encryption key itself, and saves everything in
   `/opt/relaybox/.env`, readable only by Relay Box and root.
3. **Telegram sign-in** (skipped when you copied `data`): your phone number in international format
   (`+63…`), the code Telegram sends you, and your two-step password if you have one. Consider a
   Telegram account used only for Relay Box: the sign-in it keeps on the server can read every chat of
   that account.
4. **HTTPS**, how you will reach it:

   | | 1) Tailscale (recommended) | 2) Your own domain | 3) Not now |
   |---|---|---|---|
   | Who can reach it | Only your own devices with Tailscale | Anyone on the internet (they still need your password and keys) | Only the server itself (use an SSH tunnel) |
   | You need | A free Tailscale account | A domain with an **A record** pointing at the server, made beforehand | Nothing |
   | Address | `https://<server>.<tailnet>.ts.net` | `https://files.example.com` | `http://127.0.0.1:8080` on the server |

   - **Tailscale:** it prints a login link; open it and approve the server. Then install Tailscale on
     your computer and phone with the same account. The first time, Tailscale may ask you to enable
     HTTPS for your tailnet: follow its link.
   - **Your domain:** it installs Caddy, which gets the HTTPS certificate by itself. If your VPS
     provider has its own firewall panel, open ports **80** and **443** there too.
   - **Not now:** run the install command again later to choose.

At the end it prints your **web address**, the **password** (if it made one up; on an unattended install
it says where to find it instead), the **S3 endpoint**, the **access key**, whether files are encrypted
and when backups run. Show the secret key with `sudo grep S3_SECRET_KEY /opt/relaybox/.env`.

It also sets up:

- the `relaybox` systemd service, which runs Relay Box as its own user, restarts it after crashes and
  starts it after reboots;
- two daily backups of the file index (see [Backups](#backups-and-restoring)): one to the
  `[BACKUP] <channel name>` Telegram channel at the time you chose, and one on the server at 03:00;
- the `relaybox-update` command (see [Updating](#updating)).

**3. Turn on the firewall** if the server doesn't have one yet (the installer opens ports 80 and 443
itself when you choose your own domain):

```sh
ufw allow OpenSSH && ufw --force enable
```

**4. Back up `/opt/relaybox/.env` now**, somewhere other than the server (see
[Backups](#backups-and-restoring)). It holds the encryption key.

**To change your answers later**, run the install command again: see
[Changing settings](#changing-settings).

**Unattended installs** read their answers from variables instead of asking:

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo \
  RELAYBOX_TG_API_ID=12345 RELAYBOX_TG_API_HASH=0123456789abcdef0123456789abcdef \
  RELAYBOX_TG_CHANNEL_TITLE='Relay Box Storage' RELAYBOX_HTTPS=none RELAYBOX_LOGIN=no bash
```

| Variable | Meaning |
|---|---|
| `RELAYBOX_TG_API_ID`, `RELAYBOX_TG_API_HASH` | Telegram API keys (new installs) |
| `RELAYBOX_TG_CHANNEL_TITLE` | Name of the storage channel (default `Relay Box Storage`) |
| `RELAYBOX_TG_BACKUP_TIME` | Time of the daily backup to Telegram, 24-hour clock (default `03:00`) |
| `RELAYBOX_ENCRYPT_FILES` | `on` (default) or `off`: encrypt files before they go to Telegram (see [Encrypted or not](#encrypted-or-not)) |
| `RELAYBOX_WEB_PASSWORD_FILE` | A file holding the web password, at least 12 characters (default: made up) |
| `RELAYBOX_WEB_PASSWORD` | The same, given directly; it shows up in the process list and shell history, so prefer the file |
| `RELAYBOX_HTTPS` | `tailscale`, `caddy` or `none` |
| `RELAYBOX_DOMAIN` | Your domain, with `RELAYBOX_HTTPS=caddy` |
| `RELAYBOX_LOGIN=no` | Skip the Telegram sign-in (do it later, see [Troubleshooting](#troubleshooting)) |
| `RELAYBOX_INSTALL_NODE` | `yes` or `no`: install Node.js without asking |
| `RELAYBOX_DIR` | Install folder (default `/opt/relaybox`) |
| `RELAYBOX_SOURCE` | Install from a release URL, `.tar.gz` file or folder instead of the latest release (not signature-checked: your own choice) |
| `RELAYBOX_SETTINGS=keep` | On an existing install, skip the settings questions (`relaybox-update` sets it) |

## On a Windows PC

Two installers, in PowerShell (a normal window is fine):

**The whole of Relay Box on the PC.** Installs the server, signs it in to Telegram, starts it in the
background each time you sign in to Windows, and adds the drive letter. It stops with instructions if
Node.js 26 is missing or too old.

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install.ps1 | iex
```

It asks for your `api_id` and `api_hash`, the channel name (Enter keeps `Relay Box Storage`), the time
of the daily backup to Telegram (Enter keeps `03:00`; if the PC is off then, it runs soon after it is back
on), whether to encrypt files (Enter keeps `on`; see [Encrypted or not](#encrypted-or-not)) and a web
password (empty: one is made up), and makes up the S3 keys and encryption key. Everything lives in
`%LOCALAPPDATA%\RelayBox`; back up the `.env` file and `data` folder there. The web page is
<http://127.0.0.1:8080>.

**Only the drive letter**, for a Relay Box running somewhere else (for example your server):

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install-drive.ps1 | iex
```

It asks for the Relay Box address and the S3 keys. See [Windows drive letter](#windows-drive-letter).

**Without internet access to GitHub:** copy the project folder or an unpacked release to the PC and run
`powershell -ExecutionPolicy Bypass -File windows\install.ps1` from inside it.

Each installation keeps its own list of files, so run one Relay Box per Telegram account, or give each
its own channel name.

## On your own computer (macOS, Linux)

1. **Get Relay Box.** Download `relaybox.tar.gz` (or `.zip`) from the
   [latest release](https://github.com/mikesaraus/relaybox/releases/latest) and unpack it (the packages
   it needs are included), or clone the source:
   ```sh
   git clone https://github.com/mikesaraus/relaybox.git && cd relaybox
   npm install
   ```
2. **Configure.**
   ```sh
   cp .env.example .env
   openssl rand -hex 32     # paste the output as ENCRYPTION_KEY
   ```
   Fill in `.env`: the Telegram `api_id` and `api_hash`, an S3 access key and secret key of your
   choosing, the encryption key and a web password. `.env.example` explains every setting.
3. **Sign in to Telegram once.**
   ```sh
   npm run login
   ```
4. **Start it.**
   ```sh
   npm start
   ```
   Open <http://127.0.0.1:8080> and sign in with your web password.

By default only apps on this computer can connect. To let other machines on your network, or Docker
containers, connect, set `HOST=0.0.0.0` in `.env` and use this computer's LAN address. Keep it off the
public internet unless it is behind HTTPS.

## On a server by hand: Docker or systemd

The one-line installer does option B for you. Do it by hand to use Docker, or to see each step.

| | A. Docker | B. Without Docker |
|---|---|---|
| Installs | Docker | Node.js 26 |
| Gets Relay Box from | The source code (`git clone`) | The release files (no source, packages included) |
| On the server | The full source | Only what runs |
| Updates | `git pull`, then rebuild | Download the new release |

Steps marked **A** or **B** apply to that option only.

### 1. Prepare the server

```sh
ssh root@YOUR_SERVER_IP
apt update && apt upgrade -y
ufw allow OpenSSH && ufw --force enable
```

**A. Docker:**

```sh
curl -fsSL https://get.docker.com | sh
docker compose version        # should print a version
```

**B. Without Docker:** install Node.js 26 and create the user Relay Box runs as.

```sh
curl -fsSL https://deb.nodesource.com/setup_26.x | bash -
apt-get install -y nodejs
node --version                # should print v26 or newer
useradd --system --home /opt/relaybox --shell /usr/sbin/nologin relaybox
```

### 2. Get Relay Box

```sh
git clone https://github.com/mikesaraus/relaybox.git /opt/relaybox                  # A
```

```sh
mkdir -p /opt/relaybox && cd /opt/relaybox                                           # B
curl -fsSL https://github.com/mikesaraus/relaybox/releases/latest/download/relaybox.tar.gz | tar -xz --strip-components=1
```

**Settings.** If you already use Relay Box, send your `.env` from your computer:
`scp .env root@YOUR_SERVER_IP:/opt/relaybox/.env`. For a new setup, create it on the server and fill in
the required values (`openssl rand -hex 32` makes an `ENCRYPTION_KEY`):

```sh
cd /opt/relaybox && cp .env.example .env && nano .env
chmod 600 .env
chown relaybox:relaybox .env                  # B only
```

Leave `HOST`, `PORT` and `DATA_DIR` as they are (with Docker, the compose file sets them).

### 3. Bring your data, or sign in

**To keep what you already stored:** stop Relay Box on your computer, then from your computer:

```sh
rsync -av --exclude tmp ./data/ root@YOUR_SERVER_IP:/opt/relaybox/data/
```

That includes your Telegram sign-in. Telegram may show a "new login" notice from the server's location;
that is expected. Then, on the server, give the folder to the user that runs Relay Box:

```sh
mkdir -p -m 700 /opt/relaybox/data                  # only its owner may read it: it holds the Telegram sign-in
chown -R 1000:1000 /opt/relaybox/data               # A: the user inside the container
chown -R relaybox:relaybox /opt/relaybox/data       # B
```

**To start fresh:** create and `chown` the folder as above, then sign in:

```sh
cd /opt/relaybox
docker compose run --rm relaybox node scripts/login.js     # A
sudo -u relaybox node scripts/login.js                     # B
```

### 4. Start it

```sh
cd /opt/relaybox && docker compose up -d --build             # A
docker compose ps             # "healthy" after about 30 seconds
```

```sh
cp /opt/relaybox/deploy/relaybox.service /etc/systemd/system/  # B
systemctl daemon-reload && systemctl enable --now relaybox
systemctl status relaybox     # "active (running)"
```

Relay Box now listens on `127.0.0.1:8080`, reachable only from the server itself. Choose how to reach it:

### 5A. Privately, with Tailscale

```sh
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up                  # open the link it prints and sign in
tailscale serve --bg 8080     # HTTPS on your tailnet, kept across reboots
tailscale serve status        # shows your address, e.g. https://relaybox.tail1234.ts.net
```

Install Tailscale on your computer and phone with the same account, then open that address. Nothing is
open to the public internet.

### 5B. Publicly, on your own domain

1. At your DNS provider, add an **A record** such as `files.example.com` pointing to the server. Wait
   until `ping files.example.com` shows the server's IP.
2. Open the web ports: `ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp`
3. Put Caddy in front. It gets the HTTPS certificate by itself.

   **A. Docker:** Caddy is already in the compose file.

   ```sh
   echo 'RELAYBOX_DOMAIN=files.example.com' >> /opt/relaybox/.env
   cd /opt/relaybox && docker compose --profile public up -d --build
   docker compose --profile public logs -f caddy   # look for "certificate obtained successfully"
   ```

   **B. Without Docker:**

   ```sh
   apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
   apt update && apt install -y caddy
   cat > /etc/caddy/Caddyfile <<'EOF'
   files.example.com {
   	encode zstd gzip
   	reverse_proxy 127.0.0.1:8080 {
   		flush_interval -1
   	}
   }
   EOF
   systemctl reload caddy
   journalctl -u caddy -f        # look for "certificate obtained successfully"
   ```

4. Without Docker, also tell Relay Box its name, then restart it (Docker reads `RELAYBOX_DOMAIN` already):

   ```sh
   echo 'RELAYBOX_DOMAIN=files.example.com' >> /opt/relaybox/.env && systemctl restart relaybox
   ```

5. Open `https://files.example.com`.

Anyone can reach the sign-in page, so Relay Box insists on a `WEB_PASSWORD` of at least 12 characters
(a long random one is better: `openssl rand -base64 24`) and an `S3_SECRET_KEY` of at least 32. Wrong
passwords are throttled: after 5 from one address it must wait, longer each time (up to 15 minutes), and
after 100 an hour from everywhere together, sign-in pauses for everyone until the hour is up.

### 6. Nightly backup

See [Backups and restoring](#backups-and-restoring) for the cron line.

---

# Use

## The web page

Open your Relay Box address and sign in with `WEB_PASSWORD`. Buckets are the top-level folders. You can:

- create buckets and folders, and rename a folder by clicking its name in the title;
- upload files or a whole folder (the folder button next to **Upload**, or drag them in); download,
  preview images and play videos in the browser;
- select several items to move (also between buckets, or by dragging onto a folder) or delete them;
- search the current folder and everything inside it;
- see folder sizes, and switch between light, dark and system theme (bottom of the sidebar);
- see which files are stored without encryption: they carry a **Not encrypted** tag.

**Settings**, at the bottom of the sidebar, shows **Encrypted** or **Not encrypted** next to it and opens
a popup with:

| Section | What it does |
|---|---|
| **Encryption** | The **Encrypt new files** switch (see [Encrypted or not](#encrypted-or-not)). Turning it off asks for your password again. |
| **Backup** | When the last daily backup to Telegram ran (or why it failed), and **Back up now** (see [Backups](#backups-and-restoring)). |
| **Connect S3 tools** | The endpoint, a region picker and the access key for your S3 tools, each with a copy button (see [S3 tools](#s3-tools)). |
| **Shared links** | **Cancel all** stops every presigned link made until now (see [Your own apps](#your-own-apps)). |

**Sign out** asks whether to sign out of this browser only or **Everywhere**. The Relay Box version is
shown in the bottom right corner and links to what is new in it.

## S3 tools

Relay Box *is* the S3 server: nothing goes to Amazon. Any tool or app that speaks S3 can use it, and
the files end up in your Telegram channel, encrypted unless you switched encryption off. Give it these settings:

| Setting | Value |
|---|---|
| Endpoint | Your Relay Box address, for example `https://files.example.com` or `http://127.0.0.1:8080` |
| Access key | `S3_ACCESS_KEY` from Relay Box's `.env` |
| Secret key | `S3_SECRET_KEY` from Relay Box's `.env` |
| Region | `us-east-1` (any name works; this one is the safest default) |
| Path-style addressing | on (often called "force path style") |

Create the bucket first (on the web page, or with the tool if it can). The examples use
`http://127.0.0.1:8080`; use your own address.

**AWS CLI** (Amazon's S3 client, here talking only to Relay Box)
```sh
aws configure --profile relaybox          # your S3_ACCESS_KEY / S3_SECRET_KEY, region us-east-1
aws configure set s3.multipart_chunksize 512MB --profile relaybox
aws --profile relaybox --endpoint-url http://127.0.0.1:8080 s3 mb s3://backups
aws --profile relaybox --endpoint-url http://127.0.0.1:8080 s3 cp ./video.mp4 s3://backups/
aws --profile relaybox --endpoint-url http://127.0.0.1:8080 s3 sync ./photos s3://backups/photos
```

**rclone** (`~/.config/rclone/rclone.conf`)
```ini
[relaybox]
type = s3
provider = Other
access_key_id = YOUR_S3_ACCESS_KEY
secret_access_key = YOUR_S3_SECRET_KEY
endpoint = http://127.0.0.1:8080
region = us-east-1
force_path_style = true
chunk_size = 512M
```

**Node.js** (`@aws-sdk/client-s3`)
```js
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({
  endpoint: "http://127.0.0.1:8080", region: "us-east-1", forcePathStyle: true,
  credentials: { accessKeyId: "YOUR_S3_ACCESS_KEY", secretAccessKey: "YOUR_S3_SECRET_KEY" },
});
await s3.send(new PutObjectCommand({ Bucket: "backups", Key: "hello.txt", Body: "hi" }));
```

**Python** (boto3)
```python
import boto3
s3 = boto3.client("s3", endpoint_url="http://127.0.0.1:8080",
                  aws_access_key_id="...", aws_secret_access_key="...", region_name="us-east-1",
                  config=boto3.session.Config(s3={"addressing_style": "path"}))
```

**Use large parts.** Every multipart part becomes at least one Telegram message. The AWS CLI (8 MB
parts) and rclone (5 MB parts) would otherwise turn one large file into thousands of messages and hit
Telegram's rate limits, hence the 512 MB settings above. For files over a few hundred MB, prefer tools
that use multipart uploads: a plain upload is answered only after its last piece has reached Telegram.

**Supported:** list, create, delete and head bucket; bucket location; list objects (v1 and v2, prefix,
delimiter, pagination); put, get, head and delete object; ranged GET; bulk delete; copy; multipart
uploads; user metadata (`x-amz-meta-*`); presigned URLs; SigV4 auth, including the streaming
`aws-chunked` uploads newer SDKs send. **Not supported:** ACLs, policies, versioning, tagging,
lifecycle rules, UploadPartCopy, and setting CORS through the S3 API (use `CORS_ORIGINS` instead).

## Your own apps

Point your app's S3 settings at Relay Box:

```env
S3_ENDPOINT=https://files.example.com     # your Relay Box address, no bucket, no trailing slash
S3_REGION=us-east-1                       # any value works; us-east-1 is the safest
S3_BUCKET=myapp                           # create it first on the Relay Box web page
S3_ACCESS_KEY_ID=...                      # S3_ACCESS_KEY from Relay Box's .env
S3_SECRET_ACCESS_KEY=...                  # S3_SECRET_KEY from Relay Box's .env
S3_FORCE_PATH_STYLE=1                     # required
```

**Links for browsers (presigned URLs).** Every request to Relay Box needs a signature; there are no
public links. To let a browser show, download or upload a file, your app's *server* creates a presigned
link with its S3 library. The library signs the link locally with the secret key: no request to Relay
Box and no signature code of your own. A link works until it expires (at most 7 days). Never put the
secret key in browser code.

To take back links you have handed out, use **Cancel all** under **Shared links** in the web page's **Settings**: every
presigned link made until then stops working, even if it has not expired. Your apps and tools keep
working, and links made afterwards work as usual.

```js
// Node.js: npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
import { S3Client, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT, region: process.env.S3_REGION, forcePathStyle: true,
  credentials: { accessKeyId: process.env.S3_ACCESS_KEY_ID, secretAccessKey: process.env.S3_SECRET_ACCESS_KEY },
});

// Show or download a file: use the link in <img src>, <video src>, <a href>, or fetch().
const viewUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: "myapp", Key: "photo.jpg" }), { expiresIn: 3600 });

// Force a download with a file name.
const downloadUrl = await getSignedUrl(s3, new GetObjectCommand({
  Bucket: "myapp", Key: "photo.jpg", ResponseContentDisposition: 'attachment; filename="photo.jpg"',
}), { expiresIn: 3600 });

// Let the browser upload directly: it sends PUT to this link with the same Content-Type.
const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: "myapp", Key: "photo.jpg", ContentType: "image/jpeg" }), { expiresIn: 600 });
// In the browser: await fetch(uploadUrl, { method: "PUT", body: file, headers: { "Content-Type": "image/jpeg" } });
```

```python
# Python (boto3)
url = s3.generate_presigned_url("get_object", Params={"Bucket": "myapp", "Key": "photo.jpg"}, ExpiresIn=3600)
```

**Browser uploads and `fetch()` need CORS.** List your app's websites in Relay Box's `.env`, then
restart Relay Box:

```env
CORS_ORIGINS=https://myapp.com,https://www.myapp.com
```

Use exact addresses (scheme and host, plus the port if it isn't the default; no path). `*` allows any
website, which is still safe in the sense that every request needs a valid signature. `<img>`,
`<video>` and plain links work without CORS. CORS covers the S3 side only: the Relay Box web page is
never opened to other websites.

## Windows drive letter

Your buckets appear as folders on a drive (for example `R:`, labelled "Relay Box"). Explorer shows 1 PB
of space, because Relay Box has no fixed limit. The Windows installer adds it; for a Relay Box running
elsewhere, run `install-drive.ps1` (see [On a Windows PC](#on-a-windows-pc)). It installs two free
tools: [WinFsp](https://winfsp.dev), the driver that lets programs add drives (Windows asks once to
allow it), and [rclone](https://rclone.org), which talks to Relay Box over S3.

- Files open and save like on any drive. Recently used files are cached, decrypted, in
  `%LOCALAPPDATA%\RelayBox\drive\cache` (up to 10 GB, each for up to an hour) so videos play smoothly.
  The installer encrypts that folder for your Windows account (EFS) where Windows offers it (Pro,
  Enterprise, Education); on Windows Home, turn on Device Encryption or BitLocker instead.
- A new top-level folder becomes a new bucket, so its name must follow bucket rules: lowercase letters,
  numbers, dots and hyphens, 3 to 63 characters.
- The secret key is stored encrypted for your Windows account (`drive\secret.dat`), not in plain text.
- The drive comes back each time you sign in to Windows. Run `install-drive.ps1` again to change the
  address, keys or drive letter.

---

# Run

## Encrypted or not

By default Relay Box encrypts every file before it goes to Telegram: in the channel each piece is an
unreadable `chunk.bin`, and only Relay Box, with your `ENCRYPTION_KEY`, can read it. Change it with the
**Encrypt new files** switch in the web page's **Settings** (it applies to the next upload, no restart), the installers'
question, or `ENCRYPT_FILES` in `.env` (then restart Relay Box). The latest change wins: the switch's value
lasts across restarts until `ENCRYPT_FILES` is changed to something else. Turning it off on the web page
asks for your password again, so a browser someone left signed in cannot quietly do it; wrong guesses count
toward the same lockout as the sign-in page.

| `ENCRYPT_FILES` | In Telegram | Speed | Who can read your files |
|---|---|---|---|
| `on` (default) | `chunk.bin` pieces with encrypted captions | encrypting costs a little CPU | only Relay Box, with your `.env` |
| `off` | each file under its own name (`clip.mp4`, `photo.jpg`), captioned with its path | faster | Relay Box, Telegram, and anyone who gets into that Telegram account |

- **With `off` you can open files in the Telegram app:** photos, videos, music and documents show up in
  the channel under their own names. They are sent as files, so Telegram keeps them byte for byte
  (it never recompresses them).
- **A file bigger than one piece** (`CHUNK_SIZE`, about 1.9 GB) is sent as numbered pieces
  (`movie.mkv.001`, `.002`, …) that only Relay Box puts back together. So is a file an S3 tool sent in
  parts (`big.zip.part1`, …): the `aws` CLI does that from 8 MB (raise `multipart_threshold` in
  `~/.aws/config` to avoid it), rclone from 200 MB (`--s3-upload-cutoff 1900M`). The Windows drive sends
  files up to 1.9 GB whole.
- **Switching applies to new uploads only.** Files already stored stay the way they were, and Relay Box
  reads both kinds. The web page marks each file stored without encryption with a **Not encrypted** tag. Turning encryption back on does not hide files that were uploaded while it was off:
  delete those (in Relay Box) if that matters.
- **Renaming or moving** a file happens only in Relay Box: in Telegram it keeps the name it was uploaded
  under.
- **The daily backup follows the setting:** encrypted (`.db.gz.enc`) when it is on, gzipped only
  (`.db.gz`) when it is off, since the file names are in the channel then anyway.
- `ENCRYPTION_KEY` stays required either way: it reads files stored while encryption was on, and protects
  the web sign-in.

## Backups and restoring

Your files are in Telegram, but **the file index (`data/relaybox.db`) is the only map to them**, and
**`ENCRYPTION_KEY` (in `.env`) is the only way to read them** (the encrypted ones). Lose either and your
files are gone.

- **Keep a copy of `.env`** in your password manager or somewhere other than the server. It is not in
  any backup, by design.
- **Daily backup to Telegram (automatic).** Every Relay Box, however it was installed, sends a copy of
  the file index to a second private channel it creates, `[BACKUP] <channel name>`, once a day. The
  channel keeps the newest 14, so a backup survives even if the server is lost.
  - Each backup is a file like `relaybox-2026-12-20T03-00-00Z.db.gz.enc` (`.db.gz` while file
    encryption is off), captioned with the date and how many files it lists.
  - It is the file index only. Your Telegram sign-in (`session.txt`) and `.env` are never sent.
  - It is encrypted with your `ENCRYPTION_KEY`, so Telegram cannot read your file and folder names.
    Restoring it needs that key too (one more reason to keep a copy of `.env`). While file encryption is
    off (the switch on the web page, or `ENCRYPT_FILES=off`) it is only gzipped; backups made by versions before 0.1.3 are not encrypted either (also `.db.gz`).
    Delete those from the channel if that matters.
  - It runs at the time you chose when installing, in that machine's time zone. If the machine was off,
    it runs about a minute after Relay Box starts again. The log shows each one
    (`Backup sent to [BACKUP] …`); a failed one is logged and tried again the next day.
  - **Settings** on the web page shows when the last one ran (or why it failed), and **Back up now** sends one at once,
    for example before an update.
  - Change it in `.env`, then restart Relay Box:

    | Setting | Default | Meaning |
    |---|---|---|
    | `TG_BACKUP` | `on` | `off` turns it off |
    | `TG_BACKUP_TIME` | `03:00` | When it runs (24-hour clock, this machine's time) |
    | `TG_BACKUP_KEEP` | `14` | How many backups stay in the channel |
    | `TZ` | (the machine's) | Docker only: the container runs on UTC, so set your time zone, e.g. `TZ=Asia/Manila` |

- **Local backup on the server.** `node scripts/backup.js` (`npm run backup`) makes a safe copy in
  `data/backups` while Relay Box keeps running, and keeps the newest 14 (set `BACKUP_KEEP` in `.env` to
  change that; the old name `KEEP` still works).
  - **One-line installer:** already set up (a systemd timer at 03:00). Check it with
    `systemctl list-timers relaybox-backup.timer`.
  - **By hand:** add a line with `crontab -e`:
    ```
    0 3 * * * cd /opt/relaybox && docker compose exec -T relaybox node scripts/backup.js >> /var/log/relaybox-backup.log 2>&1   # A
    0 3 * * * cd /opt/relaybox && sudo -u relaybox node scripts/backup.js >> /var/log/relaybox-backup.log 2>&1                  # B
    ```
- **Copy the backups off the server** every week or so (a backup that only lives on the server goes down
  with it). From your computer:
  ```sh
  rsync -av root@YOUR_SERVER_IP:/opt/relaybox/data/backups/ ~/RelayBoxBackups/
  scp root@YOUR_SERVER_IP:/opt/relaybox/.env ~/RelayBoxBackups/relaybox.env
  ```

**Restoring:**

1. Stop Relay Box: `systemctl stop relaybox` (or `docker compose stop relaybox`).
2. Get a backup:
   - **From Telegram:** open the `[BACKUP] <channel name>` channel, download the newest file, and copy it
     to the server: `scp relaybox-<time>.db.gz.enc root@YOUR_SERVER_IP:/opt/relaybox/data/`.
   - **From the server:** the files in `/opt/relaybox/data/backups`.
3. Restore it. `npm run restore` decrypts it with the `ENCRYPTION_KEY` in `.env` (older `.db.gz` backups
   and the plain copies in `data/backups` work too), checks it, and keeps the database it replaces as
   `data/relaybox.db.before-restore-<time>`:
   ```sh
   cd /opt/relaybox
   sudo -u relaybox node scripts/restore.js data/relaybox-<time>.db.gz.enc      # B (one-line installer too)
   docker compose run --rm relaybox node scripts/restore.js /data/relaybox-<time>.db.gz.enc   # A
   ```
4. Start it again: `systemctl start relaybox` (or `docker compose start relaybox`).

Moving to a new server, or the old one is gone? Install Relay Box there with your saved `.env` copied to
`/opt/relaybox/.env` first (see [On a Linux server](#on-a-linux-server-with-one-command)), sign in to
Telegram when asked, stop it, and restore the index as above.

Files uploaded after that backup was made are not in the restored index.

## Updating

Your settings, data and Telegram sign-in are always kept.

| Installed with | Update with |
|---|---|
| The Linux one-line installer | `sudo relaybox-update` |
| The Windows installer | `irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/update.ps1 \| iex` |
| Docker | `cd /opt/relaybox && git pull && docker compose up -d --build && docker image prune -f` (add `--profile public` if you use your own domain) |
| By hand, without Docker | see below |

`relaybox-update` and `update.ps1` check for a newer release first and say so when you are up to date;
nothing else is asked. `sudo RELAYBOX_FORCE=yes relaybox-update` (or `$env:RELAYBOX_FORCE = '1'` on
Windows) reinstalls the latest release anyway.

By hand, without Docker:

```sh
cd /opt/relaybox
rm -rf src public scripts node_modules windows deploy docs
curl -fsSL https://github.com/mikesaraus/relaybox/releases/latest/download/relaybox.tar.gz | tar -xz --strip-components=1
systemctl restart relaybox
```

## Changing settings

Run the install command again (on Windows, the Windows install command):

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
```

It sees that Relay Box is already set up and asks the same questions, each showing the current value:

```
    Relay Box is already set up. Each question shows the current value: Enter keeps it.
    Your encryption key and S3 keys are never changed.
    api_id [12345]:
    api_hash (hidden as you type; Enter keeps the current one):
    Channel name [Relay Box Storage]:
    Backup time [03:00]: 21:30
    Encrypt files (on/off) [on]:
    Web page password (hidden as you type; Enter keeps the current one):
    Changed: backup time. Saved in /opt/relaybox/.env
```

- Press Enter to keep a value. Only what you change is written to `.env`; everything else in it stays
  exactly as it was, including your own lines.
- It never changes the encryption key, the S3 keys or the port, so your files and your apps keep working.
- It also installs the latest release and restarts Relay Box, so the changes take effect.
- The channel name is used for channels Relay Box creates from now on. It does not rename existing
  channels: rename those in the Telegram app.
- Without a terminal, only the `RELAYBOX_` variables you pass are changed, for example
  `curl ... | sudo RELAYBOX_TG_BACKUP_TIME=21:30 bash`.

You can also edit `.env` yourself (`sudo nano /opt/relaybox/.env`, then
`sudo systemctl restart relaybox`). `.env.example` explains every setting. **Never delete or replace
`.env`:** a new one comes with a new encryption key, and your stored files could no longer be read.

## Everyday commands

| What | Linux server | Docker (in `/opt/relaybox`) |
|---|---|---|
| Status | `systemctl status relaybox` | `docker compose ps` |
| Live logs | `journalctl -u relaybox -f` | `docker compose logs -f relaybox` |
| Restart (after editing `.env`) | `sudo systemctl restart relaybox` | `docker compose up -d` |
| Stop | `sudo systemctl stop relaybox` | `docker compose down` |
| Show the S3 secret key | `sudo grep S3_SECRET_KEY /opt/relaybox/.env` | `grep S3_SECRET_KEY .env` |
| Disk use | `df -h /` and `du -sh /opt/relaybox/data` | same |

On Windows, the logs are in `%LOCALAPPDATA%\RelayBox\logs`.

## Removing it

Your settings and data are kept unless you type `DELETE` when asked. Your files in Telegram are never
touched.

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/uninstall.sh | sudo bash
```

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/uninstall.ps1 | iex
```

The Linux uninstaller also removes the Caddy site it added. Node.js, Caddy and Tailscale stay installed;
if you used Tailscale, `tailscale serve reset` stops sharing the old port.

## Troubleshooting

**Relay Box keeps restarting, or won't start.** Read the logs (see [Everyday commands](#everyday-commands)).
The most common causes:

- *"Not signed in to Telegram"*: sign in, then start it:
  ```sh
  cd /opt/relaybox && sudo runuser -u relaybox -- node scripts/login.js && sudo systemctl start relaybox
  ```
  (Docker: `docker compose run --rm relaybox node scripts/login.js`, then `docker compose up -d`.)
- *"The saved Telegram session is no longer valid"*: this session was signed out in Telegram
  (Settings → Devices). Sign in again as above.
- *"EACCES: permission denied"* for the data folder: `chown -R relaybox:relaybox /opt/relaybox/data`
  (Docker: `chown -R 1000:1000`).
- A setting missing from `.env`, or one too weak (`S3_SECRET_KEY` under 32 characters): the log names it.

**The web page says it is locked because the password is too short.** `WEB_PASSWORD` must be at least
12 characters. Run the install command again (it asks for a new one), or change it in `.env` and restart
Relay Box. S3 tools and the Windows drive keep working meanwhile.

**The web page says *"Relay Box does not answer to …"*.** To stop other websites from reaching Relay Box
through your browser, the web page only answers to IP addresses, `localhost`, Tailscale names
(`*.ts.net`), `RELAYBOX_DOMAIN` and `ALLOWED_HOSTS`. The installers and updaters add the names that a
Caddy, nginx, Apache or Cloudflare Tunnel setup on the same machine passes on to Relay Box, so running the
update (or the install command) again usually fixes it. Otherwise add the name to `ALLOWED_HOSTS` in
`.env` yourself, comma-separated, and restart Relay Box:
```sh
sudo sh -c "printf '\nALLOWED_HOSTS=files.example.com\n' >> /opt/relaybox/.env" && sudo systemctl restart relaybox
```
(Docker: add the line to `.env` and run `docker compose up -d`. Windows: add it to
`%LOCALAPPDATA%\RelayBox\.env` and run the install command again.) S3 tools are not affected: their
requests are signed, so they work under any name.

**"Too many wrong passwords."** Wait the time it shows. Signing in with the right password resets it.

**Caddy can't get a certificate.** The domain's A record must point at this server, and ports 80 and 443
must be open, both in `ufw status` and in your provider's firewall panel. Check `journalctl -u caddy -f`.

**An S3 app says the signature doesn't match.** The endpoint must be exactly the address you open in the
browser, including `https://`, and path-style addressing must be on.

**Uploads are slow or pause.** Telegram rate-limits busy accounts; Relay Box waits and retries by itself.
Use large parts with S3 tools (see [S3 tools](#s3-tools)).

**The server is running out of disk.** Each upload is held on disk until Telegram has it, so very large
parallel uploads need room. With Docker, old images add up too: `docker image prune -f`.

## How it works

- Everything is encrypted with AES-256-GCM on your machine before it is sent to Telegram, each piece
  with its own key. That includes the file names in message captions and the daily backups of the file
  index; Telegram sees only encrypted pieces, their sizes and when they were sent. With encryption
  switched off (see [Encrypted or not](#encrypted-or-not)) new files and backups are sent as they are;
  each piece records which way it was stored.
- Buckets and folders exist only in the local database (`data/relaybox.db`); Telegram has no folders.
  Renaming, moving and copying are instant because no data is sent again.
- Each file is split into pieces of up to about 1.9 GB (`CHUNK_SIZE`), the largest a regular Telegram
  account can upload, and each piece is one message in the channel. The message caption records, encrypted,
  the bucket, key and piece number the data was *uploaded* under. That is a last-resort clue, not a backup:
  renames happen only in the database, and Relay Box has no tool to rebuild the database from the
  channel.
- Downloads stream straight from Telegram and support byte ranges, so videos can be seeked without
  downloading the whole file.
- Web sign-ins last until you sign out, 7 days without use, or 30 days at most. Signing out ends the
  session on the server, so a copied cookie stops working too; **Sign out → Everywhere** ends every
  session, and changing `WEB_PASSWORD` does the same. Over HTTPS the cookie is `Secure` and the page sends
  `Strict-Transport-Security`. `SECURE_COOKIES=on` (set by the installer for Tailscale and Caddy) makes
  the cookie `Secure` on every name but `localhost` and IP addresses; `off` never does.
- Releases are signed. `SHA256SUMS` carries an Ed25519 signature (`SHA256SUMS.sig`), and the installers
  and updaters refuse a download whose signature or checksum does not match the key they hold.

## Things to know

- **Telegram may object.** Using Telegram as bulk storage is outside its intended use. Accounts can be
  rate-limited (Relay Box waits and retries) or restricted. Don't keep the only copy of anything
  important here.
- **Disk space:** while an upload is in progress, up to two pieces (about 3.8 GB) are buffered in
  `data/tmp`.
- **Security:** Relay Box listens on `127.0.0.1` by default. To reach it from other devices, put it behind
  HTTPS (Tailscale or Caddy, as above) instead of exposing plain HTTP. Signatures on individual
  `aws-chunked` body chunks are not checked; the request signature is.
- **Settings:** `.env.example` lists every setting with an explanation.

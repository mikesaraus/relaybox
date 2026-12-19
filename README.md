# Relay Box

Personal file storage that keeps its bytes in a private Telegram channel. You get a web interface
(folders, upload, download, video preview) and an Amazon S3-compatible API, so the `aws` CLI,
rclone, boto3, Cyberduck and anything else that speaks S3 work against it unchanged.

Everything is encrypted (AES-256-GCM) on your machine before it is sent to Telegram.

## Setup

Requires Node.js 26 or newer. On Windows, the [one-line installer](#use-it-on-windows) does all of
this for you.

1. **Get Telegram API credentials.** Sign in at <https://my.telegram.org>, open
   *API development tools*, and create an app. Note the **api_id** and **api_hash**.
2. **Get Relay Box.** Either download `relaybox.tar.gz` (or `.zip`) from the
   [latest release](https://github.com/mikesaraus/relaybox/releases/latest) and unpack it (the packages
   it needs are included), or clone the source and install the packages:
   ```sh
   git clone https://github.com/mikesaraus/relaybox.git && cd relaybox
   npm install
   ```
3. **Configure.**
   ```sh
   cp .env.example .env
   openssl rand -hex 32     # paste the output as ENCRYPTION_KEY
   ```
   Fill in `.env`: the Telegram id and hash, an S3 access key and secret of your choosing,
   the encryption key, and a web password. `.env.example` explains every setting.
4. **Sign in to Telegram once.**
   ```sh
   npm run login
   ```
   Enter your phone number, the code Telegram sends you, and your two-step verification password if
   you have one. This creates a private channel called **Relay Box Storage**. Don't post in it.
5. **Start the server.**
   ```sh
   npm start
   ```
   Open <http://127.0.0.1:8080> and sign in with your web password.

## Using S3 tools

Relay Box *is* the S3 server. Nothing goes to Amazon: any app or tool that can talk to S3 can use
Relay Box instead, and the files end up encrypted in your Telegram channel. In the app's storage
settings, give it these five values:

| Setting | Value |
|---|---|
| Endpoint | `http://127.0.0.1:8080` (the same address as the web interface) |
| Access key | your `S3_ACCESS_KEY` |
| Secret key | your `S3_SECRET_KEY` |
| Region | `us-east-1` (any name works; this one is the safest default) |
| Path-style addressing | on (often called "force path style") |

Create the bucket first (in the web interface, or with the app if it can), then point the app at
it. The examples below use common S3 tools; the `aws` command is Amazon's S3 client, used here
only to talk to Relay Box.

By default only apps on this computer can connect. To let apps on other machines or in Docker
containers connect, set `HOST=0.0.0.0` in `.env` and use this computer's LAN address as the
endpoint. Keep it off the public internet unless you put it behind HTTPS.

**Node.js (@aws-sdk/client-s3)**
```js
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
const s3 = new S3Client({
  endpoint: "http://127.0.0.1:8080", region: "us-east-1", forcePathStyle: true,
  credentials: { accessKeyId: "YOUR_S3_ACCESS_KEY", secretAccessKey: "YOUR_S3_SECRET_KEY" },
});
await s3.send(new PutObjectCommand({ Bucket: "backups", Key: "hello.txt", Body: "hi" }));
```

**AWS CLI**
```sh
aws configure --profile relaybox          # your S3_ACCESS_KEY / S3_SECRET_KEY, region us-east-1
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
```

**boto3**
```python
import boto3
s3 = boto3.client("s3", endpoint_url="http://127.0.0.1:8080",
                  aws_access_key_id="...", aws_secret_access_key="...", region_name="us-east-1",
                  config=boto3.session.Config(s3={"addressing_style": "path"}))
```

Supported: list/create/delete/head bucket, bucket location, list objects (v1 and v2, prefix,
delimiter, pagination), put/get/head/delete object, ranged GET, bulk delete, copy, multipart
uploads, user metadata (`x-amz-meta-*`), presigned URLs, and SigV4 auth (including the streaming
`aws-chunked` uploads newer SDKs send). Not supported: ACLs, policies, versioning, tagging,
lifecycle rules, UploadPartCopy, and setting CORS through the S3 API (use `CORS_ORIGINS` instead).

## Using it from your app

Point your app's S3 settings at Relay Box:

```env
S3_ENDPOINT=https://files.example.com     # your Relay Box address, no bucket, no trailing slash
S3_REGION=us-east-1                       # any value works; us-east-1 is the safest
S3_BUCKET=myapp                           # create it first in the Relay Box web interface
S3_ACCESS_KEY_ID=...                      # S3_ACCESS_KEY from Relay Box's .env
S3_SECRET_ACCESS_KEY=...                  # S3_SECRET_KEY from Relay Box's .env
S3_FORCE_PATH_STYLE=1                     # required
```

**Links for browsers (presigned URLs).** Every request to Relay Box needs a signature; there are no
public links. To let a browser show or download a file, or upload one, your app's *server* creates a
presigned link with its S3 library. The library signs the link locally with the secret key: no request
to Relay Box, and no signature code of your own. The link looks like
`https://files.example.com/myapp/photo.jpg?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=…&X-Amz-Date=…&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=…`
and works until it expires (at most 7 days). Never put the secret key in browser code.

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

**Browser uploads and `fetch()` need CORS.** List your app's websites in Relay Box's `.env` and restart:

```env
CORS_ORIGINS=https://myapp.com,https://www.myapp.com
```

Use exact addresses (scheme and host, plus the port if it isn't the default; no path). `*` allows any
website, which is safe in the sense that every request still needs a valid signature. `<img>`,
`<video>` and plain links work without CORS. CORS covers the S3 side only: the Relay Box web interface is
never opened to other websites.

## Deploy to your VPS

To use Relay Box from anywhere, run it on a small always-on Linux server (1 vCPU, 1 GB RAM; Ubuntu or
Debian). **One command** installs it, as root or with sudo on the server:

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
```

It installs the latest release into `/opt/relaybox` (checking its checksum) and runs it as a systemd
service that starts after reboots, with a nightly backup. Step by step, it:

- checks for Node.js 26 and offers to install it;
- asks for your Telegram `api_id` and `api_hash`, a name for the storage channel (Enter keeps
  "Relay Box Storage") and a web password, and makes up the S3 keys and
  encryption key;
- signs in to Telegram;
- offers HTTPS: privately with Tailscale, publicly on your domain with Caddy, or later;
- prints your address and keys.

To update to the latest release later (it says so when you are already up to date):

```sh
sudo relaybox-update
```

Your settings, files and sign-in are kept, and it asks nothing. On a server installed before this
command existed, use `curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/update.sh | sudo bash`
once. To remove Relay Box:

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/uninstall.sh | sudo bash
```

**Already using Relay Box on your computer?** Before running the installer, stop Relay Box on your
computer and copy its `.env` and `data` folder to the server. The installer then keeps your existing
files and Telegram sign-in:

```sh
ssh root@YOUR_SERVER_IP mkdir -p /opt/relaybox
rsync -av --exclude tmp .env data root@YOUR_SERVER_IP:/opt/relaybox/
```

Never run two copies on the same data: each keeps its own file index.

**Prefer Docker, or doing it by hand?** The [server setup guide](docs/DEPLOY.md) covers Docker
(`git clone` + `docker compose up`), the manual steps the installer automates, HTTPS, backups and updates.

| | One-line installer (release + systemd) | Docker (whole repo) |
|---|---|---|
| Installs | Node.js 26 and a ~3 MB release | Docker, then builds an image on the server |
| Disk and RAM | Smallest | Docker itself adds 500 MB+ and some RAM |
| Updates | `sudo relaybox-update` (seconds) | `git pull` and rebuild |
| On the server | Only what runs: no source tests or tools | The full source |
| Isolation | systemd limits it to writing its `data` folder | Its own container |

## Use it on Windows

**As a drive letter.** Your buckets appear as folders on a drive (for example `R:`, labelled
"Relay Box"). Explorer shows 1 PB of space, because Relay Box has no fixed limit. In PowerShell on
the Windows PC:

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install-drive.ps1 | iex
```

It asks for the Relay Box address and the S3 keys, then installs two free tools:
[WinFsp](https://winfsp.dev), the driver that lets programs add drives (Windows asks once to allow
it), and [rclone](https://rclone.org), which talks to Relay Box over S3. The drive comes back every
time you sign in. Notes:

- Files open and save like on any drive. Recently used files are cached in
  `%LOCALAPPDATA%\RelayBox\drive\cache` (up to 10 GB) so videos play smoothly.
- A new top-level folder becomes a new bucket, so its name must follow bucket rules: lowercase
  letters, numbers, dots and hyphens, 3 to 63 characters.
- The secret key is stored encrypted for your Windows account (`drive\secret.dat`), not in plain text.
- Run the command again to change the address, keys or drive letter.

**The whole of Relay Box on the PC.** This installs the server itself on Windows, signs it in to
Telegram, starts it in the background at every sign-in, and adds the drive. It needs
[Node.js 26 or newer](https://nodejs.org/en/download) and stops with instructions if Node.js is
missing or too old.

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install.ps1 | iex
```

It asks for your Telegram `api_id` and `api_hash`, a name for the storage channel (Enter keeps
"Relay Box Storage") and a web page password, and makes up the S3 keys
and the encryption key. Everything lives in `%LOCALAPPDATA%\RelayBox`. Back up the `.env` file and the
`data` folder there.

To update to the latest release (it says so when you are already up to date):

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/update.ps1 | iex
```

Your settings, files, sign-in and drive are kept.
Each installation keeps its own list of files, so run one Relay Box per Telegram account, or give
each its own `TG_CHANNEL_TITLE`.

To remove either one: `irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/uninstall.ps1 | iex`.
It keeps your settings and data unless you type `DELETE`.

The installer downloads the [latest release](https://github.com/mikesaraus/relaybox/releases/latest)
(or the latest code, if no release is published yet). To install from a copy instead, for example
without internet access to GitHub, copy the project folder or an unpacked release to the PC and run
`powershell -ExecutionPolicy Bypass -File windows\install.ps1` from inside it.

## How it works

- Buckets and folders exist only in the local SQLite database (`data/relaybox.db`); Telegram has no
  folders. Renaming and copying are instant because no data is re-sent.
- Each file is split into pieces of up to about 1.9 GB (`CHUNK_SIZE`), the largest a regular
  Telegram account can upload. Each piece is encrypted with its own key and sent as one document
  message. The message caption records the bucket, key and piece number the data was *uploaded*
  under. That is a last-resort clue for recovery, not a backup: renames and copies happen only in the
  database, so captions can show old names. Relay Box has no tool to rebuild the database from the
  channel. Back up `data/relaybox.db`.
- Downloads stream straight from Telegram and support byte ranges, so videos can be seeked in the
  browser without downloading the whole file.

## Things to know

- **Back up `ENCRYPTION_KEY` and `data/relaybox.db`.** Without the key the data in Telegram is
  unreadable. Without the database you lose the folder structure. `npm run backup` makes a safe copy
  of the database even while Relay Box is running. Keep copies somewhere other than this machine.
- **Telegram may object.** Using Telegram as bulk storage is outside its intended use. Accounts
  can be rate-limited (the server waits and retries automatically) or restricted. Don't keep the
  only copy of anything important here.
- **Disk space:** while an upload is in progress, up to two pieces (about 3.8 GB) are buffered in
  `data/tmp`.
- **Part sizes for S3 tools:** every multipart part becomes at least one Telegram message. The AWS
  CLI (8 MB parts) and rclone (5 MB parts) would turn one large file into thousands of messages and
  hit Telegram's rate limits. Raise the part size: `aws configure set default.s3.multipart_chunksize 512MB`,
  or `--s3-chunk-size 512M` (or `chunk_size = 512M` in the config) for rclone.
- **Large single uploads:** the server answers a plain (non-multipart) upload only after its last
  piece has reached Telegram. For files over a few hundred MB, prefer tools that use multipart
  uploads (the AWS CLI and rclone do this automatically).
- **Security:** the server listens on `127.0.0.1` by default. To reach it from other devices, put
  it behind HTTPS (Tailscale or a reverse proxy such as Caddy; see the
  [server setup guide](docs/DEPLOY.md)) instead of exposing plain HTTP. Signatures on
  individual `aws-chunked` body chunks are not checked; the request signature is.

## Development

```sh
npm test
```

The tests run the full stack, including the AWS SDK against the S3 API, with an in-memory stand-in
for Telegram. No account is needed.

### Making a release

```sh
npm test                                   # everything passes
npm version patch -m "Release %s"          # 0.1.0 -> 0.1.1: updates package.json, commits, tags v0.1.1
git push --follow-tags                     # sends the commit and the tag to GitHub
npm run release                            # builds dist/relaybox.zip, dist/relaybox.tar.gz, dist/SHA256SUMS
gh release create v$(node -p "require('./package.json').version") dist/relaybox.zip dist/relaybox.tar.gz dist/SHA256SUMS --generate-notes
```

Use `npm version minor` for new features (0.1.x -> 0.2.0) and `npm version major` for changes that need
people to do something when they update (0.x -> 1.0.0). `npm version` needs every change committed first.

The release files hold the server, web page, sign-in and backup scripts, the Windows installer, the
systemd service and the production packages, ready to run with Node.js 26 on Linux, macOS or Windows,
plus `LICENSE` and `THIRD-PARTY-NOTICES.md` (every bundled package and its license). No tests, Docker
files or development tools. The Windows installer and the no-Docker server setup download the latest
release, so publishing one updates what new installs get.

## License

[MIT](LICENSE). The release files also bundle third-party packages under their own licenses (listed in
`THIRD-PARTY-NOTICES.md`), including one under GPL-3.0-or-later that the Telegram library uses for
encryption.

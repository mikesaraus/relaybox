# Running Relay Box on a server (VPS)

This guide puts Relay Box on a small always-on Linux server, so you can reach it from anywhere and your
S3 apps can use it around the clock. It takes about 30 minutes.

You will end up with:

- Relay Box running either in **Docker** (option A) or directly with **Node.js and systemd** using the
  release files (option B), restarting by itself after crashes and reboots.
- HTTPS, either private to your own devices (Tailscale) or public on your own domain (Caddy).
- A nightly backup of the file index, plus a way to copy it to your own computer.

> **The quick way: one command.** On the server, as root or with sudo:
>
> ```sh
> curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
> ```
>
> It does option B for you: steps 1 to 4, HTTPS (step 5A or 5B, your choice), and the nightly backup
> (step 7, as a systemd timer instead of cron). Update it with `sudo relaybox-update`; `deploy/uninstall.sh` removes it.
> The rest of this guide covers Docker and doing each step by hand.

Steps marked **A** or **B** apply to that option only. Everything else is the same for both.

## Before you start

**A server.** Any VPS from Hetzner, DigitalOcean, Vultr, Linode or similar, running **Ubuntu 24.04**:

| | Minimum | Why |
|---|---|---|
| CPU / RAM | 1 vCPU, 1 GB | Relay Box itself is light: encryption and the upload to Telegram are the main work. |
| Disk | 20 GB **plus 2× your largest single upload**, up to about 4 GB per upload | Each upload is held on disk briefly, in pieces of up to about 1.9 GB, while it is encrypted and sent to Telegram. |
| Location | Anywhere | Pick one close to you for faster uploads and downloads. |

**Pick how you will run it:**

| | A. Docker | B. Without Docker |
|---|---|---|
| Installs | Docker | Node.js 26 |
| Gets Relay Box from | The source code (`git clone`) | The release files (no source, packages included) |
| Updates | `git pull`, then rebuild | `sudo relaybox-update` (or download the new release) |
| Best for | If you already use Docker | The smallest setup, and servers without Docker |

**Pick how you will reach it:**

| | 5A. Private, with Tailscale (recommended) | 5B. Public, with your own domain |
|---|---|---|
| Who can reach it | Only your own devices that have Tailscale | Anyone on the internet (they still need your password and keys) |
| You need | A free Tailscale account | A domain name you can add DNS records to |
| HTTPS | Automatic (`https://<server>.<tailnet>.ts.net`) | Automatic, from Caddy |
| Best for | Just you, on your own laptop and phone | Apps or servers that can't run Tailscale |

**From your computer you need:** your `.env` file if you already use Relay Box (or the values for a new
one: see `.env.example`), and your `data/` folder if you want to keep what you have already stored.

> **Never run two copies of Relay Box on the same data.** Once the server is running, stop the copy on
> your computer. Each copy keeps its own file index, so files uploaded through one would be invisible to
> the other.

---

## 1. Prepare the server

Connect from your computer (your provider shows the IP address and the root login):

```sh
ssh root@YOUR_SERVER_IP
```

Update it and turn on the firewall (SSH only for now):

```sh
apt update && apt upgrade -y
ufw allow OpenSSH && ufw --force enable
```

**A. Docker:** install Docker.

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

## 2. Get Relay Box

**A. Docker:** get the source code.

```sh
git clone https://github.com/mikesaraus/relaybox.git /opt/relaybox
```

**B. Without Docker:** get the latest release files.

```sh
mkdir -p /opt/relaybox && cd /opt/relaybox
curl -fsSL https://github.com/mikesaraus/relaybox/releases/latest/download/relaybox.tar.gz | tar -xz --strip-components=1
ls                            # src, public, scripts, node_modules, deploy, .env.example ...
```

**Settings.** If you already use Relay Box, send your `.env` from your **computer**:

```sh
scp .env root@YOUR_SERVER_IP:/opt/relaybox/.env
```

For a new setup, create it on the **server** and fill in the six required values (`.env.example`
explains each one; `openssl rand -hex 32` makes an `ENCRYPTION_KEY`):

```sh
cd /opt/relaybox && cp .env.example .env && nano .env
```

Then lock it down so only Relay Box can read it:

```sh
chmod 600 /opt/relaybox/.env
chown relaybox:relaybox /opt/relaybox/.env     # B only
```

Leave `HOST`, `PORT` and `DATA_DIR` as they are. (With Docker, the compose file sets them itself.)

## 3. Bring your data, or start fresh

**To keep what you already stored** (recommended if you have used Relay Box before): stop Relay Box on
your computer first (Ctrl+C), then copy the data folder from your **computer**:

```sh
rsync -av --exclude tmp ./data/ root@YOUR_SERVER_IP:/opt/relaybox/data/
```

That includes your Telegram sign-in, so you don't need to sign in again. Telegram may show a
"new login" notice from the server's location; that is expected.

Then give the data folder to the user that runs Relay Box, on the **server**:

```sh
mkdir -p /opt/relaybox/data
chown -R 1000:1000 /opt/relaybox/data               # A: the user inside the container
chown -R relaybox:relaybox /opt/relaybox/data       # B
```

**To start fresh instead**, create the folder as above, then sign in to Telegram on the server. It asks
for your phone number, the code Telegram sends you, and your two-step verification password if you have
one:

```sh
cd /opt/relaybox
docker compose run --rm relaybox node scripts/login.js     # A
sudo -u relaybox node scripts/login.js                     # B
```

## 4. Start it

**A. Docker:**

```sh
cd /opt/relaybox
docker compose up -d --build
docker compose ps             # "healthy" after about 30 seconds
docker compose logs -f        # Ctrl+C to stop watching; it keeps running
```

**B. Without Docker:** install the systemd service that comes with the release.

```sh
cp /opt/relaybox/deploy/relaybox.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now relaybox
systemctl status relaybox     # "active (running)"
journalctl -u relaybox -f     # Ctrl+C to stop watching; it keeps running
```

Relay Box now listens on `127.0.0.1:8080` on the server. That address is reachable only from the
server itself, so the next step decides how you reach it.

## 5A. Reach it privately with Tailscale (recommended)

On the **server**:

```sh
curl -fsSL https://tailscale.com/install.sh | sh
tailscale up                  # open the link it prints and sign in
tailscale serve --bg 8080     # HTTPS on your tailnet, kept across reboots
tailscale serve status        # shows your address, e.g. https://relaybox.tail1234.ts.net
```

The first time, `tailscale serve` may ask you to enable HTTPS for your tailnet. Follow its link.

Install Tailscale on your computer and phone and sign in with the same account. Then open the address
from `tailscale serve status`. Nothing is open to the public internet: the firewall still only allows SSH.

## 5B. Or reach it publicly on your own domain

1. At your domain's DNS provider, add an **A record**, e.g. `files.example.com`, pointing to
   `YOUR_SERVER_IP`. Wait until `ping files.example.com` shows that IP.
2. On the **server**, open the web ports:

   ```sh
   ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 443/udp
   ```

3. Put Caddy in front. It gets the HTTPS certificate by itself.

   **A. Docker:** Caddy is already in the compose file.

   ```sh
   echo 'RELAYBOX_DOMAIN=files.example.com' >> /opt/relaybox/.env
   cd /opt/relaybox
   docker compose --profile public up -d --build
   docker compose --profile public logs -f caddy   # look for "certificate obtained successfully"
   ```

   **B. Without Docker:** install Caddy and point it at Relay Box.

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

4. Open `https://files.example.com`.

Because anyone can reach the sign-in page, use a long random `WEB_PASSWORD` (for example the output of
`openssl rand -base64 24`) and a random `S3_SECRET_KEY`. After changing `.env`, restart Relay Box (see
"Everyday commands").

## 6. Connect your apps

Use the same settings as before, with the new address:

| Setting | Value |
|---|---|
| Endpoint | `https://relaybox.tail1234.ts.net` (5A) or `https://files.example.com` (5B) |
| Access key / secret key | `S3_ACCESS_KEY` / `S3_SECRET_KEY` from `.env` |
| Region | `us-east-1` (any value works) |
| Path-style addressing | on |

If your app's web pages upload files straight to Relay Box, or read them with `fetch()`, allow your app's
websites in `/opt/relaybox/.env` and restart Relay Box:

```sh
echo 'CORS_ORIGINS=https://myapp.com,https://www.myapp.com' >> /opt/relaybox/.env
```

See "Using it from your app" in the README for presigned links (the signed links browsers use). To use
the server as a drive letter on Windows, see "Use it on Windows" in the README.

## 7. Backups

Your files are in Telegram, but **the file index (`data/relaybox.db`) is the only map to them**. Without
it, and without `ENCRYPTION_KEY`, the files cannot be found or decrypted. Back up both.

**Nightly backup on the server.** This makes a safe copy while Relay Box keeps running, and keeps the
newest 14 (set `KEEP` in `.env` to change that):

```sh
crontab -e
```

Add one line:

```
# A. Docker
0 3 * * * cd /opt/relaybox && docker compose exec -T relaybox node scripts/backup.js >> /var/log/relaybox-backup.log 2>&1
# B. Without Docker
0 3 * * * cd /opt/relaybox && sudo -u relaybox node scripts/backup.js >> /var/log/relaybox-backup.log 2>&1
```

Test it once by hand (run the command after `0 3 * * *`), then check `ls /opt/relaybox/data/backups/`.

**Copy the backups off the server** (a backup that only lives on the server goes down with it). From your
**computer**:

```sh
rsync -av root@YOUR_SERVER_IP:/opt/relaybox/data/backups/ ~/RelayBoxBackups/
```

Run that every week or so, or set it up as a scheduled job.

**Keep `ENCRYPTION_KEY` in your password manager.** It is not in the backups, by design.

### Restoring

1. Stop Relay Box: `docker compose stop relaybox` (A) or `systemctl stop relaybox` (B).
2. Replace the index with a backup:
   ```sh
   cd /opt/relaybox
   cp data/backups/relaybox-<time>.db data/relaybox.db
   rm -f data/relaybox.db-wal data/relaybox.db-shm
   chown 1000:1000 data/relaybox.db              # A
   chown relaybox:relaybox data/relaybox.db      # B
   ```
3. Start it again: `docker compose start relaybox` (A) or `systemctl start relaybox` (B).

Files uploaded after that backup was made are not in the restored index.

## 8. Updating Relay Box

Your `.env` and `data/` are kept either way.

**A. Docker:**

```sh
cd /opt/relaybox
git pull
docker compose up -d --build                  # add --profile public if you use 5B
docker image prune -f                         # removes the old image and frees disk space
```

**B. Without Docker:** if you used the one-line installer, run `sudo relaybox-update`. It checks for a
newer release, installs it and restarts Relay Box. By hand:

```sh
cd /opt/relaybox
rm -rf src public scripts node_modules windows deploy docs
curl -fsSL https://github.com/mikesaraus/relaybox/releases/latest/download/relaybox.tar.gz | tar -xz --strip-components=1
systemctl restart relaybox
```

## Everyday commands

| What | A. Docker (in `/opt/relaybox`) | B. Without Docker |
|---|---|---|
| Status | `docker compose ps` | `systemctl status relaybox` |
| Live logs | `docker compose logs -f relaybox` | `journalctl -u relaybox -f` |
| Restart (e.g. after editing `.env`) | `docker compose up -d` | `systemctl restart relaybox` |
| Stop | `docker compose down` | `systemctl stop relaybox` |
| Disk use | `df -h /` and `du -sh data` | same |

## Troubleshooting

**Relay Box keeps restarting** (`docker compose ps` shows "unhealthy", or `systemctl status relaybox`
shows "activating (auto-restart)"). Read the logs (see "Everyday commands"). The most common causes:

- *"Not signed in to Telegram"*: do step 3 (copy `data/`, or run the sign-in command).
- *"The saved Telegram session is no longer valid"*: you signed this session out in Telegram (Settings →
  Devices). Run the sign-in command from step 3 again, then restart Relay Box.
- *"EACCES: permission denied"* for the data folder: run the `chown` command from step 3 again.
- A setting missing from `.env`: the log names it.

**Caddy can't get a certificate.** The domain's A record must point at this server, and ports 80 and 443
must be open (`ufw status`). Check Caddy's log (step 5B).

**An S3 app says the signature doesn't match.** The endpoint must be exactly the address you open in the
browser, including `https://`, and path-style addressing must be on.

**The server is running out of disk.** Each upload is held on disk until Telegram has it, so very large
parallel uploads need room. With Docker, old images also add up: `docker image prune -f`.

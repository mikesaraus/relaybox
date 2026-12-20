# Relay Box

Personal file storage that keeps your files in a private Telegram channel, encrypted (or, if you choose,
as they are, to open them in the Telegram app). Use it from a web page, or through an Amazon
S3-compatible API, so the `aws` CLI, rclone, boto3, Cyberduck and your own apps work with it unchanged.

- **Web page:** buckets and folders, upload files or whole folders by drag and drop, search, move,
  image and video preview, light and dark theme. **Settings** holds the encryption switch, the Telegram
  backup, your S3 connection details and a button to cancel shared links.
- **S3 API:** multipart uploads, ranged downloads, presigned links and CORS, for your apps and tools.
- **Windows drive letter:** your buckets as folders in Explorer.
- **Private:** everything is encrypted (AES-256-GCM) before it leaves your machine, file names and
  backups included. Large files are split into pieces, so there is no size limit.
- **Or open them in Telegram:** switch off **Encrypt new files** in the web page's **Settings** (or set
  `ENCRYPT_FILES=off`) and new files go to Telegram as they are, under their own names, so the Telegram
  app can show photos and play videos. Faster, but Telegram can read them too. Files already stored stay
  as they were, and the web page tags each one sent this way **Not encrypted**.
- **Backed up daily:** the index of your files goes to a second Telegram channel, `[BACKUP] <name>`
  (encrypted, unless file encryption is off). **Back up now** in **Settings** sends one at any time.

![The Relay Box web page: buckets in the sidebar with Settings marked Encrypted, and the folders and files of the photos bucket with their sizes](docs/images/files-light.png)

<p>
  <img src="docs/images/settings-light.png" alt="The Settings popup with Encrypt new files switched on, the Telegram backup with a Back up now button, the S3 connection details and Cancel all for shared links" width="49%">
  <img src="docs/images/settings-dark.png" alt="The Settings popup in the dark theme with Encrypt new files switched off, shown in amber as Not encrypted" width="49%">
</p>
<p>
  <img src="docs/images/files-dark.png" alt="The dark theme with encryption off: a bucket of videos where the two newest files carry a Not encrypted tag" width="49%">
  <img src="docs/images/preview-dark.png" alt="A photo open in the preview, with a Download button" width="49%">
</p>

## Install

You need Telegram API keys: sign in at <https://my.telegram.org>, open *API development tools*, create
an app, and note the **api_id** and **api_hash**. The installers ask for them (and whether to encrypt
your files), sign you in to Telegram and make up everything else.

**Linux server (VPS),** Ubuntu or Debian:

```sh
curl -fsSL https://raw.githubusercontent.com/mikesaraus/relaybox/main/deploy/install.sh | sudo bash
```

It runs Relay Box as a service with a nightly backup and offers HTTPS (Tailscale or your own domain).
Update later with `sudo relaybox-update`.

**Windows PC,** in PowerShell:

```powershell
irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/install.ps1 | iex
```

It runs Relay Box in the background and adds it as a drive. Update later with
`irm https://raw.githubusercontent.com/mikesaraus/relaybox/main/windows/update.ps1 | iex`.

Run the install command again to change your answers: each question shows the current value, and Enter
keeps it. Both need Node.js 26 or newer (the Linux installer offers to install it). For macOS, Docker, manual
setups and the drive letter on its own, see the guide.

## Guide

**[docs/DEPLOY.md](docs/DEPLOY.md)** covers everything else:

- **Install:** the Linux installer step by step, Windows, your own computer, Docker, and by hand.
- **Use:** the web page and its Settings, S3 settings and examples (AWS CLI, rclone, Node.js, Python),
  your own apps (presigned links, CORS), the Windows drive.
- **Run:** encrypted or not, backups and restoring, updating, changing settings, everyday commands,
  removing, troubleshooting.

## Before you rely on it

- **Keep a copy of `.env`.** It holds the encryption key: without it, your encrypted files in Telegram
  cannot be read. Relay Box backs up the index of your files (`data/relaybox.db`) to Telegram every day, but never
  `.env`.
- **Telegram may object.** Using Telegram as bulk storage is outside its intended use, and accounts can be
  rate-limited or restricted. Don't keep the only copy of anything important here.
- **Use a Telegram account just for Relay Box** if you can. Relay Box keeps that account's sign-in on the
  machine it runs on, and the sign-in can read every chat of the account.

## Development

```sh
npm install
npm test        # the full stack, with an in-memory stand-in for Telegram; no account needed
npm start       # needs a filled-in .env (see .env.example) and `npm run login` once
```

**Making a release:**

```sh
npm test                                   # everything passes
npm version patch -m "Release %s"          # 0.1.0 -> 0.1.1: updates package.json, commits, tags v0.1.1
git push --follow-tags                     # sends the commit and the tag to GitHub
npm run release                            # builds and signs dist/relaybox.zip, relaybox.tar.gz, SHA256SUMS(.sig)
gh release create v$(node -p "require('./package.json').version") dist/relaybox.zip dist/relaybox.tar.gz dist/SHA256SUMS dist/SHA256SUMS.sig --generate-notes
```

`npm run release` signs `SHA256SUMS` with the release signing key, `~/.config/relaybox/release-signing-key.pem`
(or the file `RELAYBOX_SIGNING_KEY` names), and refuses any other key. The installers and updaters hold its
public half (`RELEASE_PUBLIC_KEY` in `scripts/release.js`) and refuse downloads without a valid signature.
Keep the key file only on your own computer, with a copy in your password manager. If it is ever lost or
leaked, make a new one, put its public half in `scripts/release.js` and the four installer and updater
scripts (`npm test` checks they agree), and release again.

Use `npm version minor` for new features and `npm version major` for changes people must act on.
`npm version` needs every change committed first. The release files hold everything needed to run with
Node.js 26 (packages included, no tests or tools); the installers and updaters download the latest one.

## License

[MIT](LICENSE). The release files also bundle third-party packages under their own licenses (listed in
`THIRD-PARTY-NOTICES.md`), including one under GPL-3.0-or-later that the Telegram library uses for
encryption.

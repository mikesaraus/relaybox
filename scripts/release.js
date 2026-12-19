// Builds the release files in dist/: relaybox.zip, relaybox.tar.gz, SHA256SUMS and SHA256SUMS.sig.
// They hold what is needed to run Relay Box with Node.js 26 or newer: the server, the web page, the
// sign-in and backup scripts, the Windows installer and the production packages. No tests, Docker files
// or development tools. The packages are plain JavaScript, so one release runs on Linux, macOS and Windows.
// SHA256SUMS is signed (Ed25519) with the release signing key, which never leaves the maintainer's computer:
// RELAYBOX_SIGNING_KEY names the key file, default ~/.config/relaybox/release-signing-key.pem. The installers
// and updaters hold RELEASE_PUBLIC_KEY and refuse a download whose signature or checksum does not match.
//   npm run release
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, lstatSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeZip, writeTarGz } from './archive.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// The public half of the release signing key (Ed25519, JWK "x"). deploy/install.sh, deploy/update.sh,
// windows/install.ps1 and windows/update.ps1 hold the same value (a test checks it).
export const RELEASE_PUBLIC_KEY = '9zwLpxzOLHJ61SGn1U7MCWMg7CzX-L5nGZpLKo1i6eU';
const DEFAULT_KEY_FILE = join(homedir(), '.config', 'relaybox', 'release-signing-key.pem');

/** The release signing key, checked against RELEASE_PUBLIC_KEY so a release is never signed with another key. */
export function loadSigningKey(file = process.env.RELAYBOX_SIGNING_KEY || DEFAULT_KEY_FILE, publicKey = RELEASE_PUBLIC_KEY) {
  if (!existsSync(file)) {
    throw new Error(`No release signing key at ${file}. Releases must be signed: restore the key from your backup, `
      + 'or set RELAYBOX_SIGNING_KEY to where it is.');
  }
  const key = createPrivateKey(readFileSync(file));
  const x = createPublicKey(key).export({ format: 'jwk' }).x;
  if (x !== publicKey) throw new Error(`The key in ${file} is not the release signing key the installers trust (${publicKey}).`);
  return key;
}
const INCLUDE = [
  'src', 'public', 'windows', 'scripts/login.js', 'scripts/backup.js', 'scripts/restore.js', 'scripts/find-proxy-hosts.js', 'scripts/encryption.js',
  'deploy/relaybox.service', 'deploy/install.sh', 'deploy/uninstall.sh', 'deploy/update.sh', 'docs/DEPLOY.md', '.env.example', 'README.md', 'LICENSE', 'licenses',
];
// Standard texts in licenses/, for bundled packages that ship no license file of their own.
const STANDARD_TEXT = { MIT: 'licenses/MIT.txt', 'GPL-3.0': 'licenses/GPL-3.0.txt', 'GPL-3.0-only': 'licenses/GPL-3.0.txt', 'GPL-3.0-or-later': 'licenses/GPL-3.0.txt' };
const SHIPPED_SCRIPTS = ['start', 'login', 'backup', 'restore'];

function npmInstall(dir) {
  const r = spawnSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: dir, stdio: 'inherit', shell: process.platform === 'win32',
  });
  if (r.status !== 0) throw new Error('npm ci failed');
}

// Every folder and file under `dir`, sorted, as archive entries named `${top}/...`.
function collect(dir, top) {
  const entries = [{ path: `${top}/`, dir: true }];
  const walk = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      const full = join(abs, name);
      const rel = relative(dir, full).split(sep).join('/');
      if (name === '.DS_Store' || rel === 'node_modules/.bin') continue;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        entries.push({ path: `${top}/${rel}/`, dir: true });
        walk(full);
      } else {
        entries.push({ path: `${top}/${rel}`, data: readFileSync(full), mode: st.mode & 0o111 ? 0o755 : 0o644 });
      }
    }
  };
  walk(dir);
  return entries;
}

function licenseOf(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license?.type) return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => l.type || l).join(' OR ');
  return 'see package';
}

// THIRD-PARTY-NOTICES.md: every bundled package, its license, and where its license text is.
function thirdPartyNotices(stage) {
  const rows = [];
  const visit = (modules) => {
    let names;
    try { names = readdirSync(modules).sort(); } catch { return; }
    for (const name of names) {
      if (name.startsWith('.')) continue;
      if (name.startsWith('@')) { visit(join(modules, name)); continue; }
      const dir = join(modules, name);
      let pkg;
      try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { continue; }
      const text = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|-|$)/i.test(f));
      const rel = (f) => relative(stage, join(dir, f)).split(sep).join('/');
      const license = licenseOf(pkg);
      const author = typeof pkg.author === 'string' ? pkg.author.replace(/\s*[<(].*$/, '') : pkg.author?.name;
      let where = 'see the package\'s package.json';
      if (text) where = `\`${rel(text)}\``;
      else if (STANDARD_TEXT[license]) where = `\`${STANDARD_TEXT[license]}\`${author ? ` (copyright ${author})` : ''}`;
      rows.push(`| ${pkg.name} | ${pkg.version} | ${license} | ${where} |`);
      visit(join(dir, 'node_modules'));
    }
  };
  visit(join(stage, 'node_modules'));
  return [
    '# Third-party packages',
    '',
    'Relay Box is MIT-licensed (see LICENSE). This release also includes the packages below, each under',
    'its own license. Their full license texts are in the files listed. Notably, `@cryptography/aes`',
    '(used by the Telegram library for its encryption) is licensed GPL-3.0-or-later; its source code is',
    'included in full in `node_modules/@cryptography/aes`, and the license text is in `licenses/GPL-3.0.txt`.',
    '',
    '| Package | Version | License | License text |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/**
 * @param {{outDir?: string, installDeps?: (dir: string) => void | Promise<void>, log?: (msg: string) => void}} opts
 * @returns {Promise<{version: string, files: string[]}>}
 */
export async function buildRelease({ outDir = join(ROOT, 'dist'), installDeps = npmInstall, log = console.log, signingKey = null } = {}) {
  const key = signingKey || loadSigningKey();
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const top = `relaybox-${pkg.version}`;
  const stage = join(outDir, top);
  mkdirSync(outDir, { recursive: true });
  rmSync(stage, { recursive: true, force: true });
  try {
    mkdirSync(stage);
    for (const item of INCLUDE) {
      cpSync(join(ROOT, item), join(stage, item), { recursive: true, filter: (src) => basename(src) !== '.DS_Store' });
    }
    // Install with the real manifest and lockfile, then ship a trimmed manifest without them.
    cpSync(join(ROOT, 'package.json'), join(stage, 'package.json'));
    cpSync(join(ROOT, 'package-lock.json'), join(stage, 'package-lock.json'));
    log('Installing production packages...');
    await installDeps(stage);
    rmSync(join(stage, 'package-lock.json'), { force: true });
    const { devDependencies, scripts = {}, ...rest } = pkg;
    const shipped = { ...rest, scripts: Object.fromEntries(SHIPPED_SCRIPTS.filter((s) => scripts[s]).map((s) => [s, scripts[s]])) };
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(shipped, null, 2)}\n`);
    writeFileSync(join(stage, 'THIRD-PARTY-NOTICES.md'), thirdPartyNotices(stage));

    const entries = collect(stage, top);
    // Packages that ship prebuilt add-ons for every platform (in prebuilds/) and fall back to JavaScript are fine.
    const native = entries.filter((e) => e.path.endsWith('.node') && !e.path.includes('/prebuilds/'));
    if (native.length) log(`Warning: native add-ons found; this release may only run on ${process.platform}: ${native.map((e) => e.path).join(', ')}`);

    const outputs = { 'relaybox.zip': writeZip(entries), 'relaybox.tar.gz': writeTarGz(entries) };
    const sums = [];
    for (const [name, buf] of Object.entries(outputs)) {
      writeFileSync(join(outDir, name), buf);
      sums.push(`${createHash('sha256').update(buf).digest('hex')}  ${name}`);
    }
    const sumsText = Buffer.from(`${sums.join('\n')}\n`);
    writeFileSync(join(outDir, 'SHA256SUMS'), sumsText);
    writeFileSync(join(outDir, 'SHA256SUMS.sig'), `${sign(null, sumsText, key).toString('base64')}\n`);
    return { version: pkg.version, files: [...Object.keys(outputs), 'SHA256SUMS', 'SHA256SUMS.sig'].map((n) => join(outDir, n)) };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const { version, files } = await buildRelease();
    console.log(`\nRelay Box ${version} release files:`);
    for (const f of files) console.log(`  ${relative(process.cwd(), f)}  (${(lstatSync(f).size / 1024 / 1024).toFixed(1)} MB)`);
  } catch (err) {
    console.error(`Release failed: ${err.message}`);
    process.exitCode = 1;
  }
}

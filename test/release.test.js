import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync, gunzipSync, crc32 } from 'node:zlib';
import { writeZip, writeTarGz } from '../scripts/archive.js';
import { generateKeyPairSync, verify, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildRelease, loadSigningKey, RELEASE_PUBLIC_KEY } from '../scripts/release.js';

// Independent readers, so the tests check the formats rather than trusting the writers.
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'has an end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central directory entry');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const mode = buf.readUInt32LE(p + 38) >>> 16;
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50, `local header for ${name}`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(crc32(data), crc, `crc of ${name}`);
    files.set(name, { data, mode });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function readTarGz(buf) {
  const tar = gunzipSync(buf);
  const files = new Map();
  for (let p = 0; p + 512 <= tar.length;) {
    const h = tar.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    const field = (o, n) => h.toString('utf8', o, o + n).replace(/\0.*$/s, '');
    const sum = h.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0);
    assert.equal(parseInt(field(148, 8), 8), sum, 'header checksum');
    assert.equal(field(257, 6), 'ustar', 'ustar magic');
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : '') + field(0, 100);
    const size = parseInt(field(124, 12), 8);
    const mode = parseInt(field(100, 8), 8);
    files.set(name, { data: tar.subarray(p + 512, p + 512 + size), mode, type: field(156, 1) });
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

const sample = () => {
  const longDir = 'relaybox-1.0.0/node_modules/some-package-with-a-long-name/dist/esm/internal/helpers';
  return [
    { path: 'relaybox-1.0.0/', dir: true },
    { path: 'relaybox-1.0.0/README.md', data: Buffer.from('# Hello\n'.repeat(50)) },
    { path: 'relaybox-1.0.0/empty.txt', data: Buffer.alloc(0) },
    { path: 'relaybox-1.0.0/bin/run.sh', data: Buffer.from('#!/bin/sh\necho hi\n'), mode: 0o755 },
    { path: `${longDir}/really-quite-long-file-name-for-testing-the-ustar-prefix-field.js`, data: Buffer.from('export {};\n') },
  ];
};

test('zip archives round-trip: names, contents, folders and file modes', () => {
  const files = readZip(writeZip(sample()));
  for (const e of sample()) {
    assert.ok(files.has(e.path), e.path);
    if (!e.dir) assert.deepEqual(files.get(e.path).data, e.data, e.path);
  }
  assert.equal(files.get('relaybox-1.0.0/bin/run.sh').mode & 0o777, 0o755);
  assert.equal(files.get('relaybox-1.0.0/README.md').mode & 0o777, 0o644);
  assert.equal(files.get('relaybox-1.0.0/').mode & 0o170000, 0o040000, 'folders are marked as folders');
});

test('tar.gz archives round-trip, including paths longer than 100 characters', () => {
  const files = readTarGz(writeTarGz(sample()));
  for (const e of sample()) {
    assert.ok(files.has(e.path), e.path);
    if (!e.dir) assert.deepEqual(files.get(e.path).data, e.data, e.path);
  }
  assert.equal(files.get('relaybox-1.0.0/').type, '5');
  assert.equal(files.get('relaybox-1.0.0/bin/run.sh').mode, 0o755);
});

test('a release holds what is needed to run Relay Box, and nothing private or for development', async (t) => {
  const out = mkdtempSync(join(tmpdir(), 'relaybox-release-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  // Stand in for `npm ci --omit=dev` so the test needs no network.
  const installDeps = (dir) => {
    const pkgDir = (name) => { const d = join(dir, 'node_modules', ...name.split('/')); mkdirSync(d, { recursive: true }); return d; };
    const tg = pkgDir('telegram');
    writeFileSync(join(tg, 'index.js'), 'module.exports = {};\n');
    writeFileSync(join(tg, 'package.json'), JSON.stringify({ name: 'telegram', version: '2.26.22', license: 'MIT' }));
    writeFileSync(join(tg, 'LICENSE'), 'MIT License\n');
    const aes = pkgDir('@cryptography/aes');
    // Ships no license file of its own, like the real package.
    writeFileSync(join(aes, 'package.json'), JSON.stringify({ name: '@cryptography/aes', version: '0.1.1', license: 'GPL-3.0-or-later', author: 'Konstantin Darutkin' }));
    const store = pkgDir('store2');
    writeFileSync(join(store, 'package.json'), JSON.stringify({ name: 'store2', version: '2.14.4', license: 'MIT', author: { name: 'Nathan Bubna', email: 'n@example.com' } }));
    const nested = pkgDir('telegram/node_modules/old-dep');
    writeFileSync(join(nested, 'package.json'), JSON.stringify({ name: 'old-dep', version: '1.0.0', licenses: [{ type: 'BSD-2-Clause' }] }));
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const { version, files: written } = await buildRelease({ outDir: out, installDeps, log: () => {}, signingKey: privateKey });
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(version, pkg.version);
  assert.deepEqual(written.map((f) => f.replace(out, '').replace(/^[\\/]/, '')).sort(), ['SHA256SUMS', 'SHA256SUMS.sig', 'relaybox.tar.gz', 'relaybox.zip']);

  const root = `relaybox-${pkg.version}/`;
  const zip = readZip(readFileSync(join(out, 'relaybox.zip')));
  const tgz = readTarGz(readFileSync(join(out, 'relaybox.tar.gz')));
  assert.deepEqual([...zip.keys()].sort(), [...tgz.keys()].sort(), 'zip and tar.gz hold the same files');
  const names = [...zip.keys()];
  for (const must of ['src/main.js', 'src/web/api.js', 'public/index.html', 'public/theme.js', 'scripts/login.js', 'scripts/backup.js', 'scripts/restore.js',
    'windows/install.ps1', 'windows/install-drive.ps1', 'deploy/relaybox.service', 'deploy/install.sh', 'deploy/uninstall.sh', 'deploy/update.sh', 'windows/update.ps1',
    '.env.example', 'README.md',
    'docs/DEPLOY.md', 'package.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'node_modules/telegram/index.js']) {
    assert.ok(names.includes(root + must), `includes ${must}`);
  }
  for (const name of names) {
    assert.ok(name.startsWith(root), `${name} is inside ${root}`);
    const rel = name.slice(root.length);
    assert.doesNotMatch(rel, /^(test|data|docs\/superpowers|\.superpowers|\.vscode)\//, `leaves out ${rel}`);
    assert.doesNotMatch(rel, /^(\.env|Dockerfile|compose\.yaml|package-lock\.json|scripts\/release\.js|scripts\/archive\.js)$/, `leaves out ${rel}`);
    assert.doesNotMatch(rel, /(^|\/)\.DS_Store$/, `leaves out ${rel}`);
  }
  for (const script of ['deploy/install.sh', 'deploy/uninstall.sh', 'deploy/update.sh']) {
    assert.equal(zip.get(root + script).mode & 0o777, 0o755, `${script} is executable in the zip`);
    assert.equal(tgz.get(root + script).mode, 0o755, `${script} is executable in the tar.gz`);
  }
  const shipped = JSON.parse(zip.get(`${root}package.json`).data);
  assert.equal(shipped.devDependencies, undefined, 'no development packages listed');
  assert.equal(shipped.scripts.test, undefined, 'no test script');
  assert.equal(shipped.scripts.start, 'node src/main.js');
  assert.equal(shipped.license, 'MIT');
  assert.match(zip.get(`${root}LICENSE`).data.toString(), /^MIT License/);

  // Every bundled package is listed with its license and where its license text is.
  const notices = zip.get(`${root}THIRD-PARTY-NOTICES.md`).data.toString();
  assert.match(notices, /\| telegram \| 2\.26\.22 \| MIT \| `node_modules\/telegram\/LICENSE` \|/);
  // Packages without their own license file point to the standard text, shipped in licenses/.
  assert.match(notices, /\| @cryptography\/aes \| 0\.1\.1 \| GPL-3\.0-or-later \| `licenses\/GPL-3\.0\.txt` \(copyright Konstantin Darutkin\) \|/);
  assert.match(notices, /\| store2 \| 2\.14\.4 \| MIT \| `licenses\/MIT\.txt` \(copyright Nathan Bubna\) \|/);
  assert.match(zip.get(`${root}licenses/GPL-3.0.txt`).data.toString(), /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(zip.get(`${root}licenses/MIT.txt`).data.toString(), /Permission is hereby granted/);
  assert.match(notices, /\| old-dep \| 1\.0\.0 \| BSD-2-Clause \|/, 'old-style "licenses" arrays and nested packages are covered');

  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
  assert.match(sums, /^[0-9a-f]{64} {2}relaybox\.zip$/m);
  assert.match(sums, /^[0-9a-f]{64} {2}relaybox\.tar\.gz$/m);
  const sig = Buffer.from(readFileSync(join(out, 'SHA256SUMS.sig'), 'utf8').trim(), 'base64');
  assert.ok(verify(null, Buffer.from(sums), publicKey, sig), 'SHA256SUMS is signed');
  assert.ok(!existsSync(join(out, `relaybox-${pkg.version}`)), 'the staging folder is cleaned up');
});

// ---------- release signatures ----------

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const INSTALLERS = ['deploy/install.sh', 'deploy/update.sh', 'windows/install.ps1', 'windows/update.ps1'];
const verifierOf = (text) => {
  const m = /(\/\/ verify-release\.js FILE NAME[\s\S]*?\n})\n(?:VERIFY|'@)/.exec(text);
  assert.ok(m, 'has the verifier');
  return m[1];
};

test('every installer and updater trusts the same release key and carries the same verifier', () => {
  const texts = INSTALLERS.map(read);
  for (const [i, t] of texts.entries()) {
    assert.ok(t.includes(RELEASE_PUBLIC_KEY), `${INSTALLERS[i]} holds the release public key`);
  }
  const verifiers = texts.map(verifierOf);
  for (const v of verifiers) assert.equal(v, verifiers[0]);
  const pins = texts.map((t) => /PINNED_SHA256=([0-9a-f,]+)|\$PinnedSha256 = '([0-9a-f,]+)'/.exec(t)).map((m) => m[1] || m[2]);
  for (const p of pins) assert.equal(p, pins[0], 'same pinned releases everywhere');
  assert.doesNotMatch(read('windows/install.ps1'), /archive\/refs\/heads\/main/, 'never falls back to unreleased code');
});

test('a release is signed only with the key the installers trust', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relaybox-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => loadSigningKey(join(dir, 'missing.pem')), /No release signing key/);
  const other = join(dir, 'other.pem');
  writeFileSync(other, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }));
  assert.throws(() => loadSigningKey(other), /not the release signing key/);
});

test('the installers\' verifier accepts signed and pinned releases and refuses everything else', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relaybox-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'verify-release.js');
  writeFileSync(script, verifierOf(read('deploy/install.sh')));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'jwk' }).x;
  const file = join(dir, 'relaybox.tar.gz');
  writeFileSync(file, 'release bytes');
  const hash = createHash('sha256').update('release bytes').digest('hex');
  const sums = join(dir, 'SHA256SUMS');
  const sig = join(dir, 'SHA256SUMS.sig');
  const signSums = (text, key = privateKey) => {
    writeFileSync(sums, text);
    writeFileSync(sig, (/** @type {Buffer} */ (spawnSync(process.execPath, ['-e', `
      const c = require('node:crypto');
      process.stdout.write(c.sign(null, Buffer.from(process.argv[1]), c.createPrivateKey(process.argv[2])).toString('base64'));`,
    text, key.export({ type: 'pkcs8', format: 'pem' })]).stdout)).toString());
  };
  const run = (pinned = '') => spawnSync(process.execPath, [script, file, 'relaybox.tar.gz', sums, sig, pub, pinned], { encoding: 'utf8' });

  signSums(`${hash}  relaybox.tar.gz\n`);
  assert.equal(run().status, 0, 'signed and matching');
  assert.equal(run().stdout.trim(), 'signed');

  signSums(`${'0'.repeat(64)}  relaybox.tar.gz\n`);
  assert.notEqual(run().status, 0, 'file changed after signing');

  signSums(`${hash}  relaybox.tar.gz\n`, generateKeyPairSync('ed25519').privateKey);
  assert.match(run().stderr, /signature is not valid/, 'signed by someone else');

  signSums(`${hash}  relaybox.tar.gz\n`);
  writeFileSync(sums, `${hash}  relaybox.tar.gz\n${'1'.repeat(64)}  extra\n`);
  assert.notEqual(run().status, 0, 'checksums changed after signing');

  rmSync(sig);
  assert.match(run().stderr, /not signed/, 'unsigned and not pinned');
  assert.equal(run(`abc,${hash}`).stdout.trim(), 'pinned', 'a pinned old release');
});

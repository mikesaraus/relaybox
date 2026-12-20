// JSON API and static files for the web UI.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readLimited } from '../body.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { Errors, S3Error } from '../errors.js';
import { parseRange } from '../s3/router.js';
import { createSessions, sessionCookie, clearCookies } from './auth.js';
import { createLoginThrottle } from './throttle.js';
import { clientAddress, hstsHeaders } from './security.js';
import { MIN_WEB_PASSWORD } from '../config.js';

// The running release, shown on the web page (to signed-in users only).
const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? null; } catch { return null; }
})();

const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const PAGE_CSP = "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const INLINE_SAFE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/[\w.+-]+|audio\/[\w.+-]+|application\/pdf|text\/plain)$/;
const MAX_JSON = 1024 * 1024;
const MAX_LOGIN_JSON = 4096;
// The login body is read before the sender is known, so it must arrive quickly (see readLimited).
const LOGIN_BODY_MS = 10_000;

/** Sessions and the login throttle for one server (createServer makes it once). */
export function createWebState({ config, storage }) {
  return { sessions: createSessions({ db: storage.db, config }), throttle: createLoginThrottle() };
}

const stateFor = new WeakMap();
function webState(config, storage) {
  let s = stateFor.get(storage);
  if (!s) stateFor.set(storage, (s = createWebState({ config, storage })));
  return s;
}

export async function handleWeb(req, res, { config, storage, log = console, web = webState(config, storage), backup = null }) {
  const url = new URL(req.url, 'http://local');
  const path = url.pathname;
  for (const [k, v] of Object.entries(hstsHeaders(req, config))) res.setHeader(k, v);

  if (!path.startsWith('/api/')) return serveStatic(req, res, path);

  const { sessions, throttle } = web;
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
      return json(res, 403, { error: 'Forbidden', message: 'Cross-site request refused.' });
    }
    if (path === '/api/login' && req.method === 'POST') return await handleLogin(req, res, { config, sessions, throttle, log });
    if (path === '/api/logout' && req.method === 'POST') {
      // "Everywhere" ends every session, so only a signed-in browser may ask for it.
      if (url.searchParams.get('everywhere') === '1' && sessions.isAuthed(req)) sessions.endAll();
      else sessions.end(req);
      res.writeHead(204, { 'Set-Cookie': clearCookies(req, config) }).end();
      return;
    }
    if (!sessions.isAuthed(req)) return json(res, 401, { error: 'Unauthorized', message: 'Sign in to continue.' });

    const p = Object.fromEntries(url.searchParams);
    switch (`${req.method} ${path}`) {
      case 'GET /api/session':
        return json(res, 200, { ok: true });
      case 'GET /api/info':
        return json(res, 200, { accessKey: config.s3AccessKey, region: 'us-east-1', linksCancelledBefore: storage.presignedNotBefore(), encryptFiles: storage.encrypt !== false, version: VERSION });
      case 'POST /api/settings/encryption': {
        const { encrypt, password } = await readJson(req, { max: MAX_LOGIN_JSON });
        if (typeof encrypt !== 'boolean') throw Errors.InvalidArgument('Send {"encrypt": true} or {"encrypt": false}.');
        // Turning encryption off hands new files to Telegram, so it takes the password again: a browser left
        // signed in is not enough. Wrong guesses count toward the same throttle as the sign-in page.
        if (!encrypt && storage.encrypt) {
          const client = clientAddress(req);
          const wait = throttle.wait(client);
          if (wait > 0) tooManyAttempts(res, wait);
          if (typeof password !== 'string' || !sessions.checkPassword(password)) {
            if (typeof password === 'string' && password) { throttle.failed(client); await sleep(400); }
            return json(res, 403, { error: 'WrongPassword', message: password ? 'That password is not right.' : 'Enter your password to turn encryption off.' });
          }
          throttle.succeeded(client);
        }
        return json(res, 200, { encryptFiles: storage.setEncrypt(encrypt) });
      }
      case 'GET /api/backup':
        return json(res, 200, backupStatus(config, backup));
      case 'POST /api/backup':
        if (!backup) return json(res, 409, { error: 'BackupOff', message: 'The daily Telegram backup is off (TG_BACKUP in .env).' });
        backup.runNow();
        return json(res, 202, backupStatus(config, backup));
      case 'POST /api/links/cancel':
        return json(res, 200, { cancelledBefore: storage.cancelPresignedLinks() });
      case 'GET /api/buckets':
        return json(res, 200, { buckets: storage.bucketStats() });
      case 'POST /api/buckets': {
        const { name } = await readJson(req);
        storage.createBucket(name);
        return json(res, 201, { name });
      }
      case 'DELETE /api/buckets':
        storage.deleteBucket(p.name);
        return empty(res);
      case 'GET /api/list':
        return json(res, 200, listFolder(storage, p.bucket, p.prefix || ''));
      case 'GET /api/search':
        return json(res, 200, searchFolder(storage, p.bucket, p.prefix || '', p.q, p.limit));
      case 'POST /api/folder': {
        const { bucket, path: folder } = await readJson(req);
        const clean = String(folder || '').replace(/^\/+|\/+$/g, '');
        if (!clean) throw Errors.InvalidArgument('Folder name must not be empty.');
        await storage.putObject(bucket, `${clean}/`, emptyStream(), { contentType: 'application/x-directory' });
        return json(res, 201, { prefix: `${clean}/` });
      }
      case 'PUT /api/object': {
        const r = await storage.putObject(p.bucket, p.key, req, { contentType: req.headers['content-type'] });
        return json(res, 201, r);
      }
      case 'GET /api/object':
        // Awaited so its errors reach the catch below.
        return await download(req, res, storage, p);
      case 'DELETE /api/object':
        if (String(p.key).endsWith('/')) await storage.deletePrefix(p.bucket, p.key);
        else await storage.deleteObject(p.bucket, p.key);
        return empty(res);
      case 'POST /api/move': {
        const { bucket, keys, dest, overwrite, destBucket } = await readJson(req);
        const moved = await storage.moveItems(bucket, keyList(keys), String(dest ?? ''), {
          overwrite: overwrite === true, toBucket: destBucket ? String(destBucket) : bucket,
        });
        return json(res, 200, { moved });
      }
      case 'POST /api/delete': {
        const { bucket, keys } = await readJson(req);
        return json(res, 200, { deleted: await storage.deleteItems(bucket, keyList(keys)) });
      }
      case 'POST /api/rename': {
        const { bucket, from, to, overwrite } = await readJson(req);
        await storage.renamePrefix(bucket, from, to, { overwrite: overwrite === true });
        return empty(res);
      }
      default:
        return json(res, 404, { error: 'NotFound', message: 'No such API endpoint.' });
    }
  } catch (err) {
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    if (err instanceof S3Error) {
      return json(res, err.status, { error: err.code, message: err.message, ...(err.conflicts && { conflicts: err.conflicts }) });
    }
    log.error?.(`Web ${req.method} ${path} failed:`, err);
    return json(res, 500, { error: 'InternalError', message: 'Something went wrong on the server. Check its log for details.' });
  } finally {
    if (!req.complete) req.resume();
  }
}

function tooManyAttempts(res, wait) {
  const minutes = Math.ceil(wait / 60_000);
  res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
  throw Errors.TooManyAttempts(`Too many wrong passwords. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`);
}

async function handleLogin(req, res, { config, sessions, throttle, log }) {
  const client = clientAddress(req);
  const wait = throttle.wait(client);
  // Not read: the request is refused whatever it says. The server closes the connection after answering.
  if (wait > 0) tooManyAttempts(res, wait);
  const { password } = await readJson(req, { max: MAX_LOGIN_JSON, timeoutMs: LOGIN_BODY_MS });
  if (config.webPasswordTooShort) {
    log.warn?.(`Web sign-in refused: WEB_PASSWORD is shorter than ${MIN_WEB_PASSWORD} characters.`);
    return json(res, 403, {
      error: 'WeakPassword',
      message: `The web page is locked because its password is shorter than ${MIN_WEB_PASSWORD} characters. `
        + 'Set a longer WEB_PASSWORD in .env (or run the install command again) and restart Relay Box.',
    });
  }
  if (!sessions.checkPassword(password)) {
    throttle.failed(client);
    await sleep(400);
    return json(res, 401, { error: 'Unauthorized', message: 'That password is not correct.' });
  }
  throttle.succeeded(client);
  res.writeHead(204, { 'Set-Cookie': sessionCookie(sessions.create(), req, config) }).end();
}

/** What the web page shows about the daily Telegram backup. */
function backupStatus(config, backup) {
  if (!backup) return { enabled: false };
  const s = backup.status();
  return {
    enabled: true, time: config.tgBackup?.time ?? null, running: s.running,
    lastRun: s.lastRun ? s.lastRun.toISOString() : null,
    lastError: s.lastError ? { at: s.lastError.at.toISOString(), message: s.lastError.message } : null,
  };
}

// One pass over everything under `prefix`: direct files are listed, deeper keys roll up into their
// top-level folder's totals (size and file count of everything inside it, and its latest change).
// This reads only the local database, never Telegram. plain marks files stored without encryption.
function listFolder(storage, bucket, prefix) {
  const folders = new Map();
  const files = [];
  const plain = storage.plainKeys(bucket, prefix);
  let after = '';
  for (;;) {
    const r = storage.listObjects(bucket, { prefix, after, maxKeys: 1000 });
    for (const o of r.contents) {
      if (o.key === prefix) continue;
      const rest = o.key.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash < 0) {
        files.push({
          key: o.key, name: rest, size: o.size, lastModified: o.lastModified, contentType: o.contentType, etag: o.etag,
          ...(plain.has(o.key) ? { plain: true } : {}),
        });
        continue;
      }
      const name = rest.slice(0, slash);
      let f = folders.get(name);
      if (!f) folders.set(name, f = { name, prefix: `${prefix}${name}/`, size: 0, files: 0, lastModified: null });
      if (o.key.endsWith('/')) continue; // folder marker, not a file
      f.size += o.size;
      f.files += 1;
      if (!f.lastModified || new Date(o.lastModified) > new Date(f.lastModified)) f.lastModified = o.lastModified;
    }
    if (!r.isTruncated) break;
    after = r.next;
  }
  return { bucket, prefix, folders: [...folders.values()], files };
}

const MAX_BATCH = 1000;
function keyList(keys) {
  if (!Array.isArray(keys) || !keys.length || keys.length > MAX_BATCH || !keys.every((k) => typeof k === 'string' && k)) {
    throw Errors.InvalidArgument(`Send "keys" as a list of 1 to ${MAX_BATCH} file or folder names.`);
  }
  return keys;
}

const SEARCH_LIMIT = 500;
const fold = (s) => s.normalize('NFC').toLowerCase();

/**
 * Find files and folders under `prefix`, at any depth, whose own name contains `query` (case-insensitive).
 * `dir` is each match's parent folder relative to `prefix` ('' when it sits directly in it).
 */
function searchFolder(storage, bucket, prefix, query, limit) {
  const needle = fold(String(query || '').trim());
  if (!needle) throw Errors.InvalidArgument('Enter something to search for.');
  const max = Math.min(Math.max(Number.parseInt(limit, 10) || SEARCH_LIMIT, 1), SEARCH_LIMIT);
  const folders = [];
  const files = [];
  const seenFolders = new Set();
  const plain = storage.plainKeys(bucket, prefix);
  let truncated = false;
  const add = (list, item) => {
    if (folders.length + files.length >= max) { truncated = true; return false; }
    list.push(item);
    return true;
  };
  let after = '';
  scan: for (;;) {
    const r = storage.listObjects(bucket, { prefix, after, maxKeys: 1000 });
    for (const o of r.contents) {
      const parts = o.key.slice(prefix.length).split('/');
      const fileName = parts.pop(); // '' for a folder marker such as "a/b/"
      for (let i = 0; i < parts.length; i++) {
        const folderPrefix = prefix + parts.slice(0, i + 1).join('/') + '/';
        if (!parts[i] || seenFolders.has(folderPrefix)) continue;
        seenFolders.add(folderPrefix);
        if (!fold(parts[i]).includes(needle)) continue;
        const dir = i ? parts.slice(0, i).join('/') + '/' : '';
        if (!add(folders, { name: parts[i], prefix: folderPrefix, dir })) break scan;
      }
      if (!fileName || !fold(fileName).includes(needle)) continue;
      const dir = parts.length ? parts.join('/') + '/' : '';
      const file = {
        key: o.key, name: fileName, dir, size: o.size, lastModified: o.lastModified, contentType: o.contentType, etag: o.etag,
        ...(plain.has(o.key) ? { plain: true } : {}),
      };
      if (!add(files, file)) break scan;
    }
    if (!r.isTruncated) break;
    after = r.next;
  }
  return { bucket, prefix, query: String(query).trim(), folders, files, truncated };
}

async function download(req, res, storage, p) {
  const info = storage.headObject(p.bucket, p.key);
  const range = parseRange(req.headers.range, info.size);
  const name = info.key.split('/').filter(Boolean).pop() || 'download';
  let type = info.contentType;
  if (/^text\//.test(type) || !INLINE_SAFE.test(type)) type = /^text\/|json|xml|javascript|svg/.test(type) ? 'text/plain; charset=utf-8' : 'application/octet-stream';
  // A PDF cannot be sandboxed (browsers refuse to show it), so it is shown inline only inside the web
  // page's own preview frame. Opened any other way (a link, a new tab) it is downloaded instead.
  const dest = req.headers['sec-fetch-dest'];
  const inline = p.inline === '1' && (type !== 'application/pdf' || dest === undefined || ['iframe', 'embed', 'object'].includes(dest));
  const headers = {
    'Content-Type': type,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${rfc5987(name)}; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
    'Accept-Ranges': 'bytes',
    ETag: `"${info.etag}"`,
    'Last-Modified': info.lastModified.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-cache',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Frame-Options': 'SAMEORIGIN',
  };
  // Stored files never run script in this origin. Chrome's PDF viewer refuses sandboxed documents, so a
  // PDF only gets frame-ancestors: no other website can frame it.
  headers['Content-Security-Policy'] = type === 'application/pdf' ? "frame-ancestors 'self'" : "sandbox; frame-ancestors 'self'";
  const { stream, start, end } = await storage.getObject(p.bucket, p.key, range || undefined);
  if (range) {
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end - 1}/${info.size}`, 'Content-Length': end - start });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': info.size });
  }
  await pipeline(stream, res);
}

async function serveStatic(req, res, path) {
  const entry = STATIC[path];
  if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  const body = await readFile(join(PUBLIC_DIR, entry[0]));
  res.writeHead(200, {
    'Content-Type': entry[1],
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': PAGE_CSP,
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function readJson(req, { max = MAX_JSON, timeoutMs = 0 } = {}) {
  const body = await readLimited(req, max, req.headers['content-length'], { timeoutMs });
  try {
    return JSON.parse(body.toString('utf8') || '{}');
  } catch {
    throw Errors.InvalidArgument('Request body must be JSON.');
  }
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

const empty = (res) => res.writeHead(204).end();
const rfc5987 = (s) => encodeURIComponent(s).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

async function* emptyGen() {}
const emptyStream = () => emptyGen();

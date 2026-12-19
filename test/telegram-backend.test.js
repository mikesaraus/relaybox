import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramBackend } from '../src/backends/telegram.js';

const REQ = 512 * 1024;

/** Minimal stand-in for a GramJS client that serves one document of `data`. */
function fakeClient(data, { expireOnce = false } = {}) {
  const calls = { sendFile: [], getMessages: 0 };
  let expired = false;
  return {
    calls,
    async sendFile(peer, opts) { calls.sendFile.push(opts); return { id: 42 }; },
    async getMessages() { calls.getMessages++; return [{ id: 7, media: { doc: true } }]; },
    iterDownload({ offset, requestSize, limit }) {
      const start = Number(offset.toString());
      return (async function* () {
        for (let i = 0; i < limit; i++) {
          const a = start + i * requestSize;
          if (a >= data.length) return;
          if (expireOnce && !expired && i === 1) {
            expired = true;
            throw Object.assign(new Error('FILE_REFERENCE_EXPIRED'), { errorMessage: 'FILE_REFERENCE_EXPIRED' });
          }
          yield data.subarray(a, Math.min(data.length, a + requestSize));
        }
      })();
    },
  };
}

const collect = async (it) => { const out = []; for await (const b of it) out.push(b); return Buffer.concat(out); };

test('captions are sent as plain text, not Markdown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-'));
  const file = join(dir, 'c.bin');
  writeFileSync(file, 'x');
  const client = fakeClient(Buffer.alloc(0));
  const b = new TelegramBackend(client, null, {});
  b.peer = {};
  assert.equal(await b.uploadChunk(file, '{"k":"src/__init__.py"}'), 42);
  const opts = client.calls.sendFile[0];
  assert.equal(opts.parseMode, false);
  assert.equal(opts.caption, '{"k":"src/__init__.py"}');
  rmSync(dir, { recursive: true });
});

test('pieces go up as documents: chunk.bin when encrypted, the file name and type when not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-'));
  const file = join(dir, 'c.bin');
  writeFileSync(file, 'x');
  const client = fakeClient(Buffer.alloc(0));
  const b = new TelegramBackend(client, null, {});
  b.peer = {};
  await b.uploadChunk(file, 'c1');
  await b.uploadChunk(file, 'c2', { name: 'clip.mp4', mimeType: 'video/mp4' });
  const [enc, plainOpts] = client.calls.sendFile;
  assert.equal(enc.file.name, 'chunk.bin');
  assert.equal('mimeType' in enc, false);
  assert.equal(plainOpts.file.name, 'clip.mp4');
  assert.equal(plainOpts.mimeType, 'video/mp4');
  assert.equal(enc.forceDocument && plainOpts.forceDocument, true, 'documents keep their bytes (photo messages get recompressed)');
  rmSync(dir, { recursive: true });
});

test('ranged download returns exactly the requested bytes', async () => {
  const data = randomBytes(3 * REQ + 123);
  const b = new TelegramBackend(fakeClient(data), null, {});
  b.peer = {};
  const got = await collect(b.downloadChunk(7, REQ - 10, 2 * REQ + 50));
  assert.ok(got.equals(data.subarray(REQ - 10, 2 * REQ + 50)));
});

test('an expired file reference mid-download is refreshed and the download resumes', async () => {
  const data = randomBytes(3 * REQ + 123);
  const client = fakeClient(data, { expireOnce: true });
  const b = new TelegramBackend(client, null, {});
  b.peer = {};
  const got = await collect(b.downloadChunk(7, 100, data.length));
  assert.ok(got.equals(data.subarray(100)));
  assert.equal(client.calls.getMessages, 2);
});

/** Stand-in GramJS client for the "[BACKUP]" channel: records channel creation, sends, lists and deletes. */
function backupClient({ reachable = true, lookupError = 'CHANNEL_INVALID' } = {}) {
  const calls = { created: [], lookups: 0, sendFile: [], deleted: [] };
  const messages = [
    { id: 3, file: { name: 'relaybox-2026-12-19T03-00-00Z.db.gz' } },
    { id: 2, message: 'a text post' },
  ];
  return {
    calls,
    async invoke(req) {
      if (req.className === 'channels.CreateChannel') {
        calls.created.push({ title: req.title, broadcast: req.broadcast });
        return { chats: [{ id: 900 + calls.created.length, accessHash: 77 }] };
      }
      if (req.className === 'channels.GetChannels') {
        calls.lookups++;
        if (!reachable) throw Object.assign(new Error(lookupError), { errorMessage: lookupError });
        return {};
      }
      throw new Error(`unexpected ${req.className}`);
    },
    async sendFile(peer, opts) { calls.sendFile.push({ peer, opts }); return { id: 4 }; },
    async getMessages() { return messages; },
    async deleteMessages(peer, ids, opts) { calls.deleted.push({ ids, opts }); },
  };
}

function settingsDb(initial = {}) {
  const s = new Map(Object.entries(initial));
  return { s, getSetting: (k) => s.get(k) ?? null, setSetting: (k, v) => s.set(k, String(v)) };
}

test('the backup channel is created once, named after the storage channel, and reused', async () => {
  const client = backupClient();
  const db = settingsDb();
  const b = new TelegramBackend(client, db, { channelTitle: 'Mike Files' });
  const target = await b.backupTarget();
  assert.equal(target.title, '[BACKUP] Mike Files');
  assert.deepEqual(client.calls.created, [{ title: '[BACKUP] Mike Files', broadcast: true }]);
  assert.equal(db.s.get('backup_channel_id'), '901');
  await b.backupTarget();
  assert.equal(client.calls.created.length, 1, 'not created twice');
  assert.equal(client.calls.lookups, 1, 'the saved channel is checked');
});

test('a deleted backup channel is replaced; other lookup errors are not', async () => {
  const gone = backupClient({ reachable: false });
  const b = new TelegramBackend(gone, settingsDb({ backup_channel_id: '5', backup_channel_hash: '6' }), { channelTitle: 'X' });
  await b.backupTarget();
  assert.equal(gone.calls.created.length, 1);

  const offline = backupClient({ reachable: false, lookupError: 'Connection closed' });
  const b2 = new TelegramBackend(offline, settingsDb({ backup_channel_id: '5', backup_channel_hash: '6' }), { channelTitle: 'X' });
  await assert.rejects(b2.backupTarget(), /Connection closed/);
  assert.equal(offline.calls.created.length, 0, 'no duplicate channel on a network error');
});

test('backups are sent as named documents with plain captions, listed by file name, and deleted for everyone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-'));
  const file = join(dir, 'b.gz');
  writeFileSync(file, 'zz');
  const client = backupClient();
  const target = await new TelegramBackend(client, settingsDb(), { channelTitle: 'X' }).backupTarget();
  assert.equal(await target.send(file, 'relaybox-2026-12-20T03-00-00Z.db.gz', 'Relay Box backup'), 4);
  const { opts } = client.calls.sendFile[0];
  assert.equal(opts.file.name, 'relaybox-2026-12-20T03-00-00Z.db.gz');
  assert.equal(opts.forceDocument, true);
  assert.equal(opts.parseMode, false);
  assert.deepEqual(await target.list(), [{ id: 3, name: 'relaybox-2026-12-19T03-00-00Z.db.gz' }]);
  await target.remove([3]);
  assert.deepEqual(client.calls.deleted, [{ ids: [3], opts: { revoke: true } }]);
  rmSync(dir, { recursive: true });
});

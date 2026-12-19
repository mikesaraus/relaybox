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

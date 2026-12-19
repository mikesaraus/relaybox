// ChunkBackend on a real Telegram account (GramJS / MTProto). Each chunk is one document
// message in a private channel that the server creates on first run.
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { CustomFile } from 'telegram/client/uploads.js';
import { returnBigInt } from 'telegram/Helpers.js';

const REQUEST_SIZE = 512 * 1024; // Telegram's maximum upload.getFile request
const DELETE_BATCH = 100;

/** Retry fn when Telegram asks us to wait (FLOOD_WAIT); anything else is rethrown at once. */
export async function withFloodRetry(fn, { maxRetries = 5, sleep = (ms) => delay(ms) } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (typeof err?.seconds !== 'number' || attempt >= maxRetries) throw err;
      await sleep(err.seconds * 1000 + 1000);
    }
  }
}

/** Download window for bytes [start, end): request-aligned offset, bytes to skip, and request count. */
export function alignedWindow(start, end, requestSize = REQUEST_SIZE) {
  const offset = Math.floor(start / requestSize) * requestSize;
  return { offset, skip: start - offset, limit: Math.ceil((end - offset) / requestSize) };
}

export const sessionPath = (config) => join(config.dataDir, 'session.txt');

export function createTelegramClient(config) {
  const file = sessionPath(config);
  const saved = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  const client = new TelegramClient(new StringSession(saved), config.tgApiId, config.tgApiHash, {
    connectionRetries: 5,
    floodSleepThreshold: 300,
  });
  client.setLogLevel('error');
  return client;
}

export function saveSession(config, client) {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(sessionPath(config), client.session.save(), { mode: 0o600 });
}

export class TelegramBackend {
  constructor(client, db, config) {
    this.client = client;
    this.db = db;
    this.config = config;
    this.peer = null;
  }

  static async connect(config, db) {
    if (!existsSync(sessionPath(config)) || statSync(sessionPath(config)).size === 0) {
      throw new Error('Not signed in to Telegram. Run: npm run login');
    }
    const client = createTelegramClient(config);
    await client.connect();
    if (!(await client.checkAuthorization())) {
      await client.disconnect();
      throw new Error('The saved Telegram session is no longer valid. Run: npm run login');
    }
    const backend = new TelegramBackend(client, db, config);
    await backend.ensureChannel();
    return backend;
  }

  /** Find the storage channel recorded in the database, or create it. */
  async ensureChannel() {
    let id = this.db.getSetting('channel_id');
    let hash = this.db.getSetting('channel_hash');
    if (id && hash) {
      const peer = new Api.InputChannel({ channelId: returnBigInt(id), accessHash: returnBigInt(hash) });
      try {
        await withFloodRetry(() => this.client.invoke(new Api.channels.GetChannels({ id: [peer] })));
      } catch (err) {
        throw new Error(
          `The storage channel (id ${id}) can no longer be reached: ${err.message}. `
          + 'If you deleted it, the files stored in it are gone; remove data/relaybox.db to start over.',
        );
      }
    } else {
      const res = await withFloodRetry(() => this.client.invoke(new Api.channels.CreateChannel({
        title: this.config.channelTitle,
        about: 'Relay Box storage. Do not post here: every message is part of a stored file.',
        broadcast: true,
      })));
      const ch = res.chats[0];
      id = ch.id.toString();
      hash = ch.accessHash.toString();
      this.db.setSetting('channel_id', id);
      this.db.setSetting('channel_hash', hash);
    }
    this.peer = new Api.InputPeerChannel({ channelId: returnBigInt(id), accessHash: returnBigInt(hash) });
    return { id, title: this.config.channelTitle };
  }

  async uploadChunk(filePath, caption) {
    const size = statSync(filePath).size;
    const msg = await withFloodRetry(() => this.client.sendFile(this.peer, {
      file: new CustomFile('chunk.bin', size, filePath),
      caption,
      parseMode: false, // the caption is recovery JSON; Markdown parsing would mangle "__init__.py"
      forceDocument: true,
      workers: 4,
    }));
    return msg.id;
  }

  async *downloadChunk(messageId, start, end) {
    let pos = start;
    let refreshes = 0;
    while (pos < end) {
      // A fresh message carries a fresh file reference. References expire (FILE_REFERENCE_EXPIRED),
      // which can happen during a long stream, so on that error we re-fetch and resume from pos.
      const [msg] = await withFloodRetry(() => this.client.getMessages(this.peer, { ids: [messageId] }));
      if (!msg?.media) throw new Error(`Telegram message ${messageId} is missing; the stored file is damaged.`);
      const { offset, skip, limit } = alignedWindow(pos, end);
      let toSkip = skip;
      try {
        const iter = this.client.iterDownload({
          file: msg.media,
          offset: returnBigInt(offset),
          requestSize: REQUEST_SIZE,
          limit,
        });
        for await (const raw of iter) {
          let buf = Buffer.from(raw);
          if (toSkip) {
            const cut = Math.min(toSkip, buf.length);
            buf = buf.subarray(cut);
            toSkip -= cut;
          }
          if (buf.length > end - pos) buf = buf.subarray(0, end - pos);
          if (buf.length) {
            pos += buf.length;
            yield buf;
          }
          if (pos >= end) return;
        }
        if (pos < end) throw new Error(`Telegram returned ${pos - start} of ${end - start} bytes for message ${messageId}.`);
      } catch (err) {
        const expired = String(err?.errorMessage || err?.message || '').includes('FILE_REFERENCE_EXPIRED');
        if (!expired || ++refreshes > 3) throw err;
      }
    }
  }

  async deleteChunks(messageIds) {
    for (let i = 0; i < messageIds.length; i += DELETE_BATCH) {
      const batch = messageIds.slice(i, i + DELETE_BATCH);
      await withFloodRetry(() => this.client.deleteMessages(this.peer, batch, { revoke: true }));
    }
  }

  async close() {
    await this.client.disconnect().catch(() => {});
  }
}

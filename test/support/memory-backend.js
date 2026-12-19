import { readFile } from 'node:fs/promises';

/** In-memory stand-in for the "[BACKUP]" Telegram channel. */
export class MemoryBackupTarget {
  constructor(title = '[BACKUP] Relay Box Storage') {
    this.title = title;
    this.messages = [];
    this.nextId = 1;
    this.failSend = false;
  }

  async send(filePath, name, caption) {
    if (this.failSend) throw new Error('simulated Telegram failure');
    const id = this.nextId++;
    this.messages.push({ id, name, caption, data: await readFile(filePath) });
    return id;
  }

  async list() { return this.messages.map(({ id, name }) => ({ id, name })); }

  async remove(ids) { this.messages = this.messages.filter((m) => !ids.includes(m.id)); }
}

/** In-memory stand-in for Telegram that implements the ChunkBackend interface. */
export class MemoryBackend {
  constructor() {
    this.messages = new Map();
    this.nextId = 1;
    this.uploadCount = 0;
    this.failOnUpload = null; // throw on the Nth upload (1-based)
  }

  async uploadChunk(filePath, caption, { name = 'chunk.bin', mimeType } = {}) {
    this.uploadCount++;
    if (this.failOnUpload === this.uploadCount) throw new Error('simulated Telegram failure');
    const data = await readFile(filePath);
    const id = this.nextId++;
    this.messages.set(id, { data, caption, name, mimeType });
    return id;
  }

  async *downloadChunk(messageId, start, end) {
    const m = this.messages.get(messageId);
    if (!m) throw new Error(`message ${messageId} not found`);
    for (let i = start; i < end; i += 40000) yield m.data.subarray(i, Math.min(end, i + 40000));
  }

  async deleteChunks(ids) {
    for (const id of ids) this.messages.delete(id);
  }
}

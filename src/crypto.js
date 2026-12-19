// Seekable authenticated encryption: AES-256-GCM over fixed 64 KiB plaintext blocks.
// Each stored chunk has its own key (HKDF of the master key with a random salt), so a simple
// block counter is a safe nonce. The AAD byte marks the final block, so truncation is detected.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { Transform } from 'node:stream';

export const BLOCK = 65536;
export const TAG = 16;
const CBLOCK = BLOCK + TAG;
const FINAL = Buffer.from([1]);
const MIDDLE = Buffer.from([0]);

export const newSalt = () => randomBytes(16);

export function deriveKey(master, salt, info = 'relaybox-chunk') {
  return Buffer.from(hkdfSync('sha256', master, salt, info, 32));
}

const blockCount = (n) => (n === 0 ? 1 : Math.ceil(n / BLOCK));

export function encryptedSize(plainSize) {
  return plainSize + TAG * blockCount(plainSize);
}

function nonce(index) {
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(index, 8);
  return iv;
}

function sealBlock(key, index, plain, final) {
  const c = createCipheriv('aes-256-gcm', key, nonce(index));
  c.setAAD(final ? FINAL : MIDDLE);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([body, c.getAuthTag()]);
}

function openBlock(key, index, sealed, final) {
  const d = createDecipheriv('aes-256-gcm', key, nonce(index));
  d.setAAD(final ? FINAL : MIDDLE);
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
}

/** Transform that encrypts a plaintext stream into the block format. */
export function createEncryptStream(key) {
  let pending = [];
  let pendingLen = 0;
  let index = 0;

  const take = (n) => {
    const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen);
    const head = all.subarray(0, n);
    const rest = all.subarray(n);
    pending = rest.length ? [rest] : [];
    pendingLen = rest.length;
    return head;
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      pending.push(chunk);
      pendingLen += chunk.length;
      // Hold back at least one byte so the final block is known at flush time.
      while (pendingLen > BLOCK) this.push(sealBlock(key, index++, take(BLOCK), false));
      cb();
    },
    flush(cb) {
      this.push(sealBlock(key, index++, take(pendingLen), true));
      cb();
    },
  });
}

/**
 * Decrypt plaintext bytes [start, end) of a chunk.
 * fetchCipher(cStart, cEnd) must yield the ciphertext bytes in that range, in order.
 */
export async function* decryptRange(key, plainSize, fetchCipher, start, end) {
  end = Math.min(end, plainSize);
  if (start >= end) return;
  const total = blockCount(plainSize);
  const first = Math.floor(start / BLOCK);
  const last = Math.floor((end - 1) / BLOCK);
  const cStart = first * CBLOCK;
  const cEnd = Math.min(encryptedSize(plainSize), (last + 1) * CBLOCK);

  const sealedLen = (i) => (i === total - 1 ? plainSize - i * BLOCK : BLOCK) + TAG;
  let i = first;
  let buf = [];
  let bufLen = 0;

  const emit = (plain) => {
    const blockStart = i * BLOCK;
    const from = Math.max(start - blockStart, 0);
    const to = Math.min(end - blockStart, plain.length);
    return plain.subarray(from, to);
  };

  for await (const piece of fetchCipher(cStart, cEnd)) {
    buf.push(piece);
    bufLen += piece.length;
    while (i <= last && bufLen >= sealedLen(i)) {
      const all = buf.length === 1 ? buf[0] : Buffer.concat(buf, bufLen);
      const need = sealedLen(i);
      const plain = openBlock(key, i, all.subarray(0, need), i === total - 1);
      const rest = all.subarray(need);
      buf = rest.length ? [rest] : [];
      bufLen = rest.length;
      yield emit(plain);
      i++;
    }
    if (i > last) return;
  }
  if (i <= last) throw new Error('Encrypted chunk is truncated');
}

/**
 * Transform that decrypts the block format back into plaintext (the reverse of createEncryptStream).
 * The last block is only known at the end, so one sealed block is always held back until more arrives.
 */
export function createDecryptStream(key) {
  let pending = [];
  let pendingLen = 0;
  let index = 0;

  const take = (n) => {
    const all = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLen);
    const head = all.subarray(0, n);
    const rest = all.subarray(n);
    pending = rest.length ? [rest] : [];
    pendingLen = rest.length;
    return head;
  };

  return new Transform({
    transform(chunk, _enc, cb) {
      pending.push(chunk);
      pendingLen += chunk.length;
      try {
        while (pendingLen > CBLOCK) this.push(openBlock(key, index++, take(CBLOCK), false));
        cb();
      } catch {
        cb(new Error('The data cannot be decrypted: wrong key, or damaged.'));
      }
    },
    flush(cb) {
      try {
        if (pendingLen < TAG) throw new Error('truncated');
        this.push(openBlock(key, index++, take(pendingLen), true));
        cb();
      } catch {
        cb(new Error('The data cannot be decrypted: wrong key, or damaged.'));
      }
    },
  });
}

// Telegram message captions: the recovery details of a stored piece (bucket, key, upload, piece number)
// sealed with a key derived from the master key and the piece's own salt.
export function sealCaption(masterKey, salt, text) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', deriveKey(masterKey, salt, 'relaybox-caption'), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64url');
}

export function openCaption(masterKey, salt, sealed) {
  const buf = Buffer.from(sealed, 'base64url');
  const d = createDecipheriv('aes-256-gcm', deriveKey(masterKey, salt, 'relaybox-caption'), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(buf.length - TAG));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - TAG)), d.final()]).toString('utf8');
}

// Minimal .zip and .tar.gz writers for release files, so building a release needs nothing but Node.
// An entry is { path, data } for a file (optional mode, default 0o644) or { path: 'dir/', dir: true }.
import { deflateRawSync, gzipSync, crc32 } from 'node:zlib';

const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

function dosDateTime(date) {
  const d = new Date(Math.max(date.getTime(), Date.UTC(1980, 0, 1)));
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const day = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, day };
}

/** @returns {Buffer} a zip archive (UTF-8 names, deflate, Unix file modes) */
export function writeZip(entries, { mtime = new Date() } = {}) {
  const { time, day } = dosDateTime(mtime);
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path, 'utf8');
    const data = e.dir ? Buffer.alloc(0) : e.data;
    const packed = data.length ? deflateRawSync(data, { level: 9 }) : data;
    const deflate = packed.length < data.length;
    const body = deflate ? packed : data;
    const crc = crc32(data);
    const mode = e.dir ? (0o040000 | DIR_MODE) : (0o100000 | (e.mode ?? FILE_MODE));

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE((3 << 8) | 20, 4); // made by Unix, so the file modes below are honoured
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(deflate ? 8 : 0, 10);
    dir.writeUInt16LE(time, 12);
    dir.writeUInt16LE(day, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(((mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);

    offset += local.length + name.length + body.length;
    if (offset > 0xffffffff) throw new Error('Release archive is over 4 GB, which this zip writer does not support.');
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ustar keeps names up to 100 bytes, plus a 155-byte prefix for the folders in front.
function splitTarPath(path) {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: '' };
  const trailing = path.endsWith('/') ? 1 : 0;
  for (let i = path.length - 1 - trailing; i > 0; i--) {
    if (path[i] !== '/') continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return { name, prefix };
  }
  throw new Error(`Path too long for a tar archive: ${path}`);
}

function tarHeader(e, size, mtime) {
  const h = Buffer.alloc(512);
  const { name, prefix } = splitTarPath(e.path);
  const octal = (value, offset, length) => h.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
  h.write(name, 0, 100, 'utf8');
  octal(e.dir ? DIR_MODE : (e.mode ?? FILE_MODE), 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.floor(mtime.getTime() / 1000), 136, 12);
  h.write(e.dir ? '5' : '0', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'utf8');
  h.fill(' ', 148, 156);
  const sum = h.reduce((s, b) => s + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

/** @returns {Buffer} a gzipped ustar archive */
export function writeTarGz(entries, { mtime = new Date() } = {}) {
  const parts = [];
  for (const e of entries) {
    const data = e.dir ? Buffer.alloc(0) : e.data;
    parts.push(tarHeader(e, data.length, mtime), data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

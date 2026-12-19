import { XMLParser } from 'fast-xml-parser';
import { Errors } from '../errors.js';

const NS = 'http://s3.amazonaws.com/doc/2006-03-01/';

export const escapeXml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  // Control characters are not legal in XML 1.0; S3 clients use encoding-type=url for such keys.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Build an element. Values: string/number/boolean/Date, arrays (repeated), objects (nested), undefined/null (skipped). */
export function el(name, value) {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map((v) => el(name, v)).join('');
  if (value instanceof Date) return `<${name}>${value.toISOString()}</${name}>`;
  if (typeof value === 'object') {
    const inner = Object.entries(value).map(([k, v]) => el(k, v)).join('');
    return `<${name}>${inner}</${name}>`;
  }
  return `<${name}>${escapeXml(value)}</${name}>`;
}

export function doc(root, fields) {
  const inner = Object.entries(fields).map(([k, v]) => el(k, v)).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="${NS}">${inner}</${root}>`;
}

export function errorDoc(code, message, resource, requestId) {
  const inner = el('Code', code) + el('Message', message) + el('Resource', resource) + el('RequestId', requestId);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Error>${inner}</Error>`;
}

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: false,
  // The parser does not decode numeric references (&#34;), which Go clients such as rclone send,
  // so all references are decoded below in a single pass.
  processEntities: false,
  isArray: (name) => name === 'Part' || name === 'Object',
});

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (m, ref) => {
    if (ref[0] !== '#') return NAMED[ref];
    const cp = ref[1] === 'x' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

function decodeTree(v) {
  if (typeof v === 'string') return decodeEntities(v);
  if (Array.isArray(v)) return v.map(decodeTree);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeTree(x)]));
  return v;
}

export function parseXml(text) {
  let tree;
  try {
    tree = parser.parse(text);
  } catch {
    throw Errors.MalformedXML();
  }
  return decodeTree(tree);
}

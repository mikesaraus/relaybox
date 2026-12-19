import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseXml, doc } from '../src/s3/xml.js';

test('numeric character references are decoded (Go clients such as rclone send them)', () => {
  const r = parseXml('<CompleteMultipartUpload><Part><ETag>&#34;abc&#34;</ETag><PartNumber>1</PartNumber></Part></CompleteMultipartUpload>');
  assert.equal(r.CompleteMultipartUpload.Part[0].ETag, '"abc"');
});

test('named, decimal and hex references all decode, exactly once', () => {
  const r = parseXml('<Delete><Object><Key>it&#39;s &amp;&#x26; &lt;b&gt; &quot;q&quot; &apos;a&apos; &amp;lt;&#xA;</Key></Object></Delete>');
  assert.equal(r.Delete.Object[0].Key, `it's && <b> "q" 'a' &lt;\n`);
});

test('a key survives an encode/decode round trip', () => {
  const key = `dir one/it's "x" & <y> ü #%+.txt`;
  const xml = doc('Delete', { Object: [{ Key: key }] });
  assert.equal(parseXml(xml).Delete.Object[0].Key, key);
});

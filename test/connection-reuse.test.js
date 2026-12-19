import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request, Agent } from 'node:http';
import { startServer } from './support/harness.js';

let srv;
before(async () => { srv = await startServer(); });
after(async () => srv.close());

// Send raw requests over ONE keep-alive socket, the way clients reuse connections.
function onOneSocket(steps) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const { port } = new URL(srv.url);
  const send = ({ method, path, headers = {}, body, stopAfter }) => new Promise((resolve, reject) => {
    const req = request({ agent, port, host: '127.0.0.1', method, path, headers, timeout: 2000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, connection: res.headers.connection, body: Buffer.concat(chunks).toString() }));
    });
    req.on('timeout', () => req.destroy(new Error(`${method} ${path} got no answer on the reused connection`)));
    req.on('error', reject);
    if (body === undefined) return req.end();
    // Like a client that gives up sending once the server has answered: only part of the declared body goes out.
    req.write(body.subarray(0, stopAfter ?? body.length));
    if (stopAfter === undefined) req.end();
  });
  return (async () => {
    const out = [];
    try { for (const s of steps) out.push(await send(s)); } finally { agent.destroy(); }
    return out;
  })();
}
const big = Buffer.alloc(3 * 1024 * 1024, 120);

test('a refused web request with an unread body does not break the next request on that connection', async () => {
  const [refused, next] = await onOneSocket([
    { method: 'POST', path: '/api/login', headers: { 'content-type': 'application/json', 'content-length': big.length }, body: big, stopAfter: 64 * 1024 },
    { method: 'GET', path: '/api/session' },
  ]);
  assert.equal(refused.status, 413);
  assert.equal(refused.connection, 'close', 'the server must not reuse a connection whose request body it did not read');
  assert.equal(next.status, 401);
});

test('a refused S3 upload with an unread body does not break the next request on that connection', async () => {
  const auth = 'AWS4-HMAC-SHA256 Credential=WRONGKEY/20261219/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=00';
  const [refused, next] = await onOneSocket([
    {
      method: 'PUT', path: '/bkt/file.bin', body: big, stopAfter: 64 * 1024,
      headers: { authorization: auth, 'x-amz-date': '20261219T000000Z', 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'content-length': big.length },
    },
    { method: 'GET', path: '/api/session' },
  ]);
  assert.equal(refused.status, 403);
  assert.equal(refused.connection, 'close');
  assert.equal(next.status, 401);
});

test('ordinary requests still keep the connection open', async () => {
  const [a, b] = await onOneSocket([{ method: 'GET', path: '/api/session' }, { method: 'GET', path: '/api/session' }]);
  assert.equal(a.status, 401);
  assert.notEqual(a.connection, 'close');
  assert.equal(b.status, 401);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cleanHost, hostsFromApache, hostsFromCaddy, hostsFromCloudflared, hostsFromNginx, makeTarget,
} from '../scripts/find-proxy-hosts.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/proxy/${name}`, import.meta.url), 'utf8');
const isTarget = makeTarget(8080, new Set(['localhost', '127.0.0.1', '::1', '', '172.17.0.1']));
const names = (list) => [...new Set(list.map(cleanHost).filter(Boolean))].sort();

test('upstream addresses: only port 8080 on this machine counts as Relay Box', () => {
  for (const yes of ['localhost:8080', '127.0.0.1:8080', '127.0.1.1:8080', '[::1]:8080', ':8080', 'http://localhost:8080',
    'http://127.0.0.1:8080/', 'https://localhost:8080/path', '172.17.0.1:8080']) assert.equal(isTarget(yes), true, yes);
  for (const no of ['localhost:3000', '10.0.0.5:8080', 'example.com:8080', 'http://localhost', 'localhost', 'unix//run/x.sock', '', undefined,
    '{http.request.host}:8080']) assert.equal(isTarget(no), false, String(no));
  assert.equal(makeTarget(80, new Set(['localhost']))('http://localhost'), true); // the scheme's default port
});

test('names are cleaned, and wildcards, IPs and always-allowed names are left out', () => {
  assert.equal(cleanHost('S3.Freedom-Portal.com.'), 's3.freedom-portal.com');
  assert.equal(cleanHost('https://files.example.com:443/x'), 'files.example.com');
  assert.equal(cleanHost('.dotted.example.com'), 'dotted.example.com');
  for (const skip of ['*.wild.example.com', '~^regex$', '_', '$host', '10.0.0.5', 'localhost', 'box.tail1234.ts.net', '', '"quoted.example.com']) {
    assert.equal(cleanHost(skip), skip === '"quoted.example.com' ? 'quoted.example.com' : null, skip);
  }
});

test('Caddy: the sites that reverse_proxy to Relay Box (real caddy adapt output, same as its admin API)', () => {
  // Caddyfile: s3.freedom-portal.com + www.files.example.org -> localhost:8080, other.example.com -> :3000,
  // *.wild.example.com -> 8080 (a wildcard: left out), media.example.net -> [::1]:8080 under /api/* only.
  const config = JSON.parse(fixture('caddy.json'));
  assert.deepEqual(names(hostsFromCaddy(config, isTarget)), ['media.example.net', 's3.freedom-portal.com', 'www.files.example.org']);
  assert.deepEqual(hostsFromCaddy(config, makeTarget(9999, new Set(['localhost']))), []);
  assert.deepEqual(hostsFromCaddy(null, isTarget), []);
});

test('nginx: server blocks with proxy_pass to Relay Box, directly or through an upstream (real nginx -T output)', () => {
  assert.deepEqual(names(hostsFromNginx(fixture('nginx-T.txt'), isTarget)),
    ['dotted.example.com', 'included.example.com', 'quoted.example.com', 's3.freedom-portal.com']);
});

test('Apache: VirtualHosts with ProxyPass to Relay Box', () => {
  const conf = `
<VirtualHost *:443>
    ServerName s3.freedom-portal.com
    ServerAlias files.example.com
    ProxyPreserveHost On
    ProxyPass "/" "http://127.0.0.1:8080/"
    ProxyPassReverse / http://127.0.0.1:8080/
</VirtualHost>
# <VirtualHost *:80>
#   ServerName commented.example.com
#   ProxyPass / http://127.0.0.1:8080/
# </VirtualHost>
<VirtualHost *:80>
    ServerName other.example.com
    ProxyPass / http://127.0.0.1:3000/
</VirtualHost>`;
  assert.deepEqual(names(hostsFromApache(conf, isTarget)), ['files.example.com', 's3.freedom-portal.com']);
});

test('Cloudflare Tunnel: ingress rules whose service is Relay Box', () => {
  const yml = `tunnel: 6ff42ae2-765d-4adf-8112-31c55c1551ef
credentials-file: /root/.cloudflared/6ff42ae2.json
ingress:
  - hostname: s3.freedom-portal.com
    service: http://localhost:8080
  - hostname: "other.example.com"
    service: http://localhost:3000
  - service: http://localhost:8080
    originRequest:
      noTLSVerify: true
  - service: http_status:404
`;
  assert.deepEqual(names(hostsFromCloudflared(yml, isTarget)), ['s3.freedom-portal.com']);
});

test('the command prints the names it finds and nothing else, and refuses a bad port', async () => {
  const run = promisify(execFile);
  const script = new URL('../scripts/find-proxy-hosts.js', import.meta.url).pathname;
  // A port nothing here proxies to: whatever this machine runs, no names.
  const { stdout } = await run(process.execPath, [script, '1']);
  assert.equal(stdout, '');
  await assert.rejects(run(process.execPath, [script, 'abc']), (err) => err.code === 2 && /Usage/.test(err.stderr));
});

test('a Caddy admin API answering on this machine is read', async (t) => {
  // Only when port 2019 is free: then a stand-in Caddy admin API serves the captured config.
  const config = fixture('caddy.json');
  const server = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(config); });
  const listening = await new Promise((done) => server.once('error', () => done(false)).listen(2019, '127.0.0.1', () => done(true)));
  if (!listening) { t.skip('port 2019 is in use'); return; }
  t.after(() => server.close());
  const { findProxyHosts } = await import('../scripts/find-proxy-hosts.js');
  const found = await findProxyHosts(8080, { isTarget });
  for (const name of ['media.example.net', 's3.freedom-portal.com', 'www.files.example.org']) assert.ok(found.includes(name), name);
});

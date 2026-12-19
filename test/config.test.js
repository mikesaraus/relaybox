import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const REQUIRED = ['TG_API_ID', 'TG_API_HASH', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'ENCRYPTION_KEY', 'WEB_PASSWORD'];

const valid = () => ({
  TG_API_ID: '12345',
  TG_API_HASH: 'abcdef',
  S3_ACCESS_KEY: 'AKIDTEST',
  S3_SECRET_KEY: 's'.repeat(40),
  ENCRYPTION_KEY: 'a'.repeat(64),
  WEB_PASSWORD: 'a long web password',
});

test('missing config lists every required name', () => {
  assert.throws(() => loadConfig({}, { envFile: null }), (err) => {
    for (const name of REQUIRED) assert.match(err.message, new RegExp(name));
    return true;
  });
});

test('ENCRYPTION_KEY must be 64 hex chars', () => {
  assert.throws(() => loadConfig({ ...valid(), ENCRYPTION_KEY: 'abc' }, { envFile: null }), /ENCRYPTION_KEY/);
});

test('defaults are applied to optional settings', () => {
  const c = loadConfig(valid(), { envFile: null });
  assert.equal(c.port, 8080);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.chunkSize, 1992294400);
  assert.equal(c.channelTitle, 'Relay Box Storage');
  assert.equal(c.encryptionKey.length, 32);
  assert.equal(c.tgApiId, 12345);
  assert.ok(c.dataDir.startsWith('/'));
});

test('CHUNK_SIZE must stay within Telegram\'s 4000-part file limit once encrypted', () => {
  assert.throws(() => loadConfig({ ...valid(), CHUNK_SIZE: '2139095040' }, { envFile: null }), /CHUNK_SIZE/);
  assert.equal(loadConfig({ ...valid(), CHUNK_SIZE: '2096000000' }, { envFile: null }).chunkSize, 2096000000);
});

test('CORS is off unless CORS_ORIGINS lists websites', () => {
  assert.deepEqual(loadConfig(valid(), { envFile: null }).corsOrigins, []);
  const c = loadConfig({ ...valid(), CORS_ORIGINS: ' https://myapp.com , https://WWW.MyApp.com/ ,http://localhost:3000' }, { envFile: null });
  assert.deepEqual(c.corsOrigins, ['https://myapp.com', 'https://www.myapp.com', 'http://localhost:3000']);
  assert.deepEqual(loadConfig({ ...valid(), CORS_ORIGINS: '*' }, { envFile: null }).corsOrigins, ['*']);
});

test('S3_SECRET_KEY must be long enough to resist offline guessing from a presigned link', () => {
  assert.throws(() => loadConfig({ ...valid(), S3_SECRET_KEY: 'b' }, { envFile: null }), /S3_SECRET_KEY must be at least 32/);
  assert.throws(() => loadConfig({ ...valid(), S3_SECRET_KEY: 'x'.repeat(31) }, { envFile: null }), /S3_SECRET_KEY/);
  assert.equal(loadConfig({ ...valid(), S3_SECRET_KEY: 'x'.repeat(32) }, { envFile: null }).s3SecretKey.length, 32);
});

test('a short WEB_PASSWORD is flagged (it locks the web page) without stopping the server', () => {
  assert.equal(loadConfig(valid(), { envFile: null }).webPasswordTooShort, false);
  assert.equal(loadConfig({ ...valid(), WEB_PASSWORD: '1' }, { envFile: null }).webPasswordTooShort, true);
  assert.equal(loadConfig({ ...valid(), WEB_PASSWORD: 'x'.repeat(11) }, { envFile: null }).webPasswordTooShort, true);
  assert.equal(loadConfig({ ...valid(), WEB_PASSWORD: 'x'.repeat(12) }, { envFile: null }).webPasswordTooShort, false);
});

test('ALLOWED_HOSTS and RELAYBOX_DOMAIN name the hosts the web page answers to', () => {
  assert.deepEqual(loadConfig(valid(), { envFile: null }).allowedHosts, []);
  const c = loadConfig({ ...valid(), RELAYBOX_DOMAIN: 'Files.Example.com', ALLOWED_HOSTS: 'nas, https://box.lan:8080/ ,files.example.com' }, { envFile: null });
  assert.deepEqual(c.allowedHosts, ['files.example.com', 'nas', 'box.lan']);
  assert.throws(() => loadConfig({ ...valid(), ALLOWED_HOSTS: 'bad host!' }, { envFile: null }), /ALLOWED_HOSTS/);
});

test('SECURE_COOKIES is auto, on or off', () => {
  assert.equal(loadConfig(valid(), { envFile: null }).secureCookies, 'auto');
  assert.equal(loadConfig({ ...valid(), SECURE_COOKIES: 'ON' }, { envFile: null }).secureCookies, 'on');
  assert.throws(() => loadConfig({ ...valid(), SECURE_COOKIES: 'maybe' }, { envFile: null }), /SECURE_COOKIES/);
});

test('CORS_ORIGINS entries must be plain website addresses', () => {
  for (const bad of ['myapp.com', 'https://myapp.com/uploads', 'ftp://myapp.com', 'https://*.myapp.com']) {
    assert.throws(() => loadConfig({ ...valid(), CORS_ORIGINS: bad }, { envFile: null }), /CORS_ORIGINS/, bad);
  }
});

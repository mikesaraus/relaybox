import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';

const REQUIRED = ['TG_API_ID', 'TG_API_HASH', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'ENCRYPTION_KEY', 'WEB_PASSWORD'];

const valid = () => ({
  TG_API_ID: '12345',
  TG_API_HASH: 'abcdef',
  S3_ACCESS_KEY: 'AKIDTEST',
  S3_SECRET_KEY: 'secret',
  ENCRYPTION_KEY: 'a'.repeat(64),
  WEB_PASSWORD: 'pw',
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

test('CORS_ORIGINS entries must be plain website addresses', () => {
  for (const bad of ['myapp.com', 'https://myapp.com/uploads', 'ftp://myapp.com', 'https://*.myapp.com']) {
    assert.throws(() => loadConfig({ ...valid(), CORS_ORIGINS: bad }, { envFile: null }), /CORS_ORIGINS/, bad);
  }
});

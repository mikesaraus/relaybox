import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { login, isAuthed } from '../src/web/auth.js';

const reqWith = (cookie) => ({ headers: { cookie: `rb_session=${cookie}` } });

test('changing the web password signs out existing sessions', () => {
  const key = randomBytes(32);
  const token = login('old password', { encryptionKey: key, webPassword: 'old password' });
  assert.ok(isAuthed(reqWith(token), { encryptionKey: key, webPassword: 'old password' }));
  assert.equal(isAuthed(reqWith(token), { encryptionKey: key, webPassword: 'new password' }), false);
});

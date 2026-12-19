import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFloodRetry, alignedWindow } from '../src/backends/telegram.js';

const flood = (seconds) => Object.assign(new Error(`A wait of ${seconds} seconds is required`), { seconds });

test('flood waits are slept through and retried', async () => {
  const slept = [];
  let calls = 0;
  const r = await withFloodRetry(async () => {
    calls++;
    if (calls <= 2) throw flood(2);
    return 'ok';
  }, { sleep: async (ms) => { slept.push(ms); } });
  assert.equal(r, 'ok');
  assert.deepEqual(slept, [3000, 3000]);
});

test('other errors are not retried', async () => {
  let calls = 0;
  await assert.rejects(withFloodRetry(async () => { calls++; throw new Error('boom'); }, { sleep: async () => {} }), /boom/);
  assert.equal(calls, 1);
});

test('gives up after maxRetries', async () => {
  let calls = 0;
  await assert.rejects(
    withFloodRetry(async () => { calls++; throw flood(1); }, { maxRetries: 3, sleep: async () => {} }),
    (e) => e.seconds === 1,
  );
  assert.equal(calls, 4);
});

test('download windows align to the request size and cover the range', () => {
  const R = 512 * 1024;
  assert.deepEqual(alignedWindow(0, 10, R), { offset: 0, skip: 0, limit: 1 });
  assert.deepEqual(alignedWindow(R + 5, R + 10, R), { offset: R, skip: 5, limit: 1 });
  assert.deepEqual(alignedWindow(R - 1, R + 1, R), { offset: 0, skip: R - 1, limit: 2 });
  assert.deepEqual(alignedWindow(3 * R, 5 * R, R), { offset: 3 * R, skip: 0, limit: 2 });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { captureBudget, FRAME_WINDOW } from '../server/stream-budget.js';

test('video pauses above 64 KiB or at the delivered frame limit and resumes below both', () => {
  assert.equal(captureBudget(65_536, FRAME_WINDOW - 1).drop, false);
  assert.equal(captureBudget(65_537, 0).drop, true);
  assert.equal(captureBudget(0, FRAME_WINDOW).drop, true);
  assert.equal(captureBudget(0, 0).drop, false);
});

test('buffer pressure and paint lag reduce capture cost within the requested WebP quality range', () => {
  const normal = captureBudget();
  const medium = captureBudget(20 * 1024);
  const slow = captureBudget(48 * 1024);
  assert.deepEqual(captureBudget(0, 0, 3), medium);
  assert.deepEqual(captureBudget(0, 0, 8), slow);
  assert.ok(slow.fps < medium.fps && medium.fps < normal.fps);
  assert.ok(slow.quality < medium.quality && medium.quality < normal.quality);
  assert.ok(slow.quality >= 55 && normal.quality <= 65);
});

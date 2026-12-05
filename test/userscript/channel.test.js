import assert from 'node:assert/strict';
import test from 'node:test';
import { captureWaitMs, nextCaptureProven } from '../../userscript/core/channel.js';

test('channel：未知给 8s 探测，成功过给 3s，确认失败则不再等', () => {
  assert.equal(captureWaitMs(null), 8000);
  assert.equal(captureWaitMs(true), 3000);
  assert.equal(captureWaitMs(false), 0);
});

test('channel：一旦成功过就保持乐观；失败则标记为不可用', () => {
  assert.equal(nextCaptureProven(null, 'capture'), true);
  assert.equal(nextCaptureProven(false, 'capture'), true);
  assert.equal(nextCaptureProven(null, 'dom'), false);
  assert.equal(nextCaptureProven(null, 'none'), false);
  assert.equal(nextCaptureProven(true, 'dom'), true);
});

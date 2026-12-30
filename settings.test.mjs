import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readSettings, refusalPause, isDue, isRefusal } from './settings.mjs';

const MINUTE = 60 * 1000;
const defaults = readSettings({});

test('unset and empty variables give the defaults', () => {
  assert.deepEqual(defaults, { intervalMs: 20 * MINUTE, pauseMs: 60 * MINUTE, pauseMaxMs: 360 * MINUTE });
  assert.deepEqual(readSettings({ MIN_INTERVAL_MINUTES: '', PAUSE_MINUTES: ' ' }), defaults);
  assert.equal(readSettings({ MIN_INTERVAL_MINUTES: '0' }).intervalMs, 0);
  assert.throws(() => readSettings({ PAUSE_MINUTES: 'soon' }), /PAUSE_MINUTES/);
});

test('the pause doubles with every refusal up to the limit', () => {
  assert.deepEqual([1, 2, 3, 4, 500].map((n) => refusalPause(defaults, n) / MINUTE), [60, 120, 240, 360, 360]);
});

test('a region is due after the interval, with room for a late start', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const ago = (m) => new Date(now - m * MINUTE).toISOString();
  assert.equal(isDue(defaults, undefined, now), true);
  assert.equal(isDue(defaults, ago(10), now), false);
  assert.equal(isDue(defaults, ago(18), now), true);
  assert.equal(isDue(readSettings({ MIN_INTERVAL_MINUTES: '0' }), ago(0.5), now), true);
});

test('a protection page is a refusal, a full page without a schedule is not', () => {
  const script = '<script src="/_Incapsula_Resource?x=1"></script>';
  assert.equal(isRefusal(200, script), true);
  assert.equal(isRefusal(403, ''), true);
  assert.equal(isRefusal(200, script + 'x'.repeat(300000)), false);
  assert.equal(isRefusal(0, ''), false);
});

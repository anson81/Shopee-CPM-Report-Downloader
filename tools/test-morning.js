/**
 * Morning refresh timing and outcomes, without a browser: lib/morning.js is
 * pure and loads alone in a vm sandbox, the way the worker's importScripts
 * loads it.
 *
 * Run: node tools/test-morning.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const sandbox = { self: {} };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'lib', 'morning.js'), 'utf8'), sandbox);
const M = sandbox.self.Morning;

const myt = (local) => Date.parse(local + '+08:00');

test('the alarm is set for 10:00 Malaysian time, today if it is still before, else tomorrow', () => {
  assert.strictEqual(M.nextMorning(myt('2026-12-08T07:30:00')), myt('2026-12-08T10:00:00'));
  assert.strictEqual(M.nextMorning(myt('2026-12-08T10:00:00')), myt('2026-12-09T10:00:00'));
  assert.strictEqual(M.nextMorning(myt('2026-12-08T23:59:00')), myt('2026-12-09T10:00:00'));
  // 00:30 MYT is still the day before in UTC; the alarm is that same MYT morning.
  assert.strictEqual(M.nextMorning(myt('2026-12-09T00:30:00')), myt('2026-12-09T10:00:00'));
});

test('Chrome opened after 10:00 with no attempt today catches up once', () => {
  assert.strictEqual(M.morningDue(myt('2026-12-08T11:23:00'), '2026-12-07'), true);
  assert.strictEqual(M.morningDue(myt('2026-12-08T11:23:00'), undefined), true);
  assert.strictEqual(M.morningDue(myt('2026-12-08T11:23:00'), '2026-12-08'), false, 'already tried today');
  assert.strictEqual(M.morningDue(myt('2026-12-08T09:59:00'), '2026-12-07'), false, 'before the hour');
});

test('the day is the Malaysian one', () => {
  assert.strictEqual(M.mytDay(myt('2026-12-09T00:30:00')), '2026-12-09');
  assert.strictEqual(M.mytDay(myt('2026-12-08T23:59:00')), '2026-12-08');
});

test('runs only the four reports Product Health compares', () => {
  assert.deepStrictEqual(Array.from(M.MORNING_IDS), [4, 5, 8, 11]);
});

test('each way a morning can end has its own reason', () => {
  const LOGIN = 'Please log in to Shopee Seller Center first, then click Download.';
  const o = (x) => M.morningOutcome(Object.assign({ done: 4, total: 4, loginError: LOGIN }, x));
  assert.deepStrictEqual({ ...o({}) }, { ok: true, reason: '' });
  assert.strictEqual(o({ runError: LOGIN }).reason, 'login');
  assert.strictEqual(o({ runError: 'Tab crashed' }).reason, 'error');
  assert.strictEqual(o({ done: 3 }).reason, 'failed');
  assert.strictEqual(o({ refusal: { ok: false, error: 'x' }, folderOk: false }).reason, 'folder');
  assert.strictEqual(o({ refusal: { ok: false, error: 'busy' }, folderOk: true }).reason, 'error');
});

test('the popup line says what happened and what to do', () => {
  const when = () => '8 Dec 2026, 10:00';
  assert.strictEqual(M.morningLine({ at: 1, ok: true }, when), 'Morning refresh: 8 Dec 2026, 10:00 ✓ sent to ProfitLens');
  assert.match(M.morningLine({ at: 1, ok: false, reason: 'folder' }, when), /allow the reports folder again/);
  assert.match(M.morningLine({ at: 1, ok: false, reason: 'login' }, when), /log in to Seller Centre/i);
  assert.match(M.morningLine({ at: 1, ok: false, reason: 'nonsense' }, when), /stopped with an error/);
  assert.strictEqual(M.morningLine(null, when), '');
  // Never a fallback: no reason mentions Downloads.
  for (const text of Object.values(M.MORNING_REASONS)) assert.doesNotMatch(text, /Downloads/);
});

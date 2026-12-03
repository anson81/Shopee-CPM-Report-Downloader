/**
 * The By Day / By Week calendar's day cell, on a grid laid out like Shopee's:
 * a first row padded with the previous month's last days, a last row padded
 * with the next month's first days.
 *
 * Why (3 Dec 2026, Anson's diagnostics): runs on 27 Nov, 30 Nov and 2 Dec asked
 * for 26, 28 and 30 November and saved 26, 28 and 30 October — the first
 * matching number on November's grid, which opens on 26–31 October.
 *
 * The function is lifted out of content/content.js by name, so this tests the
 * shipped code. Run: node tools/test-day-picker.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const text = fs.readFileSync(path.join(__dirname, '..', 'content', 'content.js'), 'utf8');
function lift(name) {
  const start = text.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`content.js has no function ${name}`);
  const end = text.indexOf('\n  }\n', start);
  return text.slice(start, end + 4);
}
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(`${lift('dayCellIndex')}\nthis.dayCellIndex = dayCellIndex;`, sandbox);
const { dayCellIndex } = sandbox;

/** A Monday-first grid for a month: neighbours' days around it, 6 rows of 7. */
function grid(year, month0) {
  const first = new Date(year, month0, 1);
  const lead = (first.getDay() + 6) % 7;
  const prevLast = new Date(year, month0, 0).getDate();
  const n = new Date(year, month0 + 1, 0).getDate();
  const cells = [];
  for (let i = lead; i > 0; i--) cells.push({ text: String(prevLast - i + 1), month: month0 - 1 });
  for (let d = 1; d <= n; d++) cells.push({ text: String(d), month: month0 });
  for (let d = 1; cells.length < 42; d++) cells.push({ text: ` ${d} `, month: month0 + 1 });
  return cells;
}

test('November 2026 opens on 26–31 October, and those are never clicked for November', () => {
  const nov = grid(2026, 10);
  assert.deepStrictEqual(nov.slice(0, 6).map((c) => c.text), ['26', '27', '28', '29', '30', '31']);
  for (const day of [26, 28, 30]) {
    const i = dayCellIndex(nov.map((c) => c.text), day);
    assert.strictEqual(nov[i].month, 10, `day ${day} must be November's`);
    assert.strictEqual(nov[i].text, String(day));
  }
});

test("every day of every month in 2026–2027 lands on that month's own cell", () => {
  for (let y = 2026; y <= 2027; y++) {
    for (let m = 0; m < 12; m++) {
      const g = grid(y, m);
      const n = new Date(y, m + 1, 0).getDate();
      for (let d = 1; d <= n; d++) {
        const i = dayCellIndex(g.map((c) => c.text), d);
        assert.ok(i >= 0 && g[i].month === m && g[i].text.trim() === String(d), `${y}-${m + 1}-${d}`);
      }
    }
  }
});

test('a day the month does not have is not found in the next month', () => {
  const feb = grid(2027, 1);
  assert.strictEqual(dayCellIndex(feb.map((c) => c.text), 30), -1);
});

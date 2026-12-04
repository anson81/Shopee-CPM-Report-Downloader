/**
 * Last Past 7 Days built from seven single days. Run: node tools/test-last-past7.js
 *
 * Infinite AI wants the 7 days before Past 7 Days. On 4 Dec 2026 no run seven
 * days earlier had kept that file, Infinite AI took By Week (16–22 Nov) instead
 * and warned "Dates do not match". Shopee will not export an arbitrary 7 days,
 * so the week is added up from its single days. The numbers here are made up;
 * the shape (columns, "-", "1,055.20", "6.91%") is Shopee's.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
require(path.join(ROOT, 'lib', 'xlsx-lite.js'));
require(path.join(ROOT, 'lib', 'last-past7.js'));
const X = globalThis.SRD_Xlsx;
const L = globalThis.SRD_LastPast7;

const MAIN_DAY = [
  'Item ID', 'Product', 'Current Item Status', 'Variation ID', 'Variation Name', 'Current Variation Status', 'SKU', 'Parent SKU',
  'Sales (Placed Order) (MYR)', 'Product Impression', 'Product Clicks', 'CTR', 'Order Conversion Rate (Placed Order)',
  'Placed Order', 'Units (Placed Order)', 'Buyers (Placed Order)', 'Conversion Rate (Placed Order)',
  'Sales per Order (Placed Order) (MYR)', 'Product Visitors (Visit)'
];
const MAIN_WEEK = [...MAIN_DAY, 'Repeat Order Rate (Placed Order)'];
const LIST = ['Item ID', 'Product', 'Current Price', 'Sales (Placed Order) (MYR)', 'Product Clicks', 'Placed Order'];

/** A product row and one variation row, as Shopee writes them. */
function dayRows(item, { sales, imp, clicks, orders, units, buyers, visitors }) {
  const pct = (a, b) => `${(b ? (a / b) * 100 : 0).toFixed(2)}%`;
  return [
    [item, `Top ${item}`, 'Normal', '-', '-', '-', '-', `P${item}`, sales.toLocaleString('en-US', { minimumFractionDigits: 2 }),
      String(imp), String(clicks), pct(clicks, imp), pct(orders, clicks), String(orders), String(units), String(buyers),
      pct(buyers, visitors), (orders ? sales / orders : 0).toFixed(2), String(visitors)],
    [item, `Top ${item}`, 'Normal', `${item}1`, 'Black', 'Normal', `${item}-Black`, `P${item}`, '-',
      '-', '-', '-', '-', '-', String(units), String(buyers), '-', '-', '-']
  ];
}

/** A minimal Shopee-shaped xlsx: two sheets, every cell a shared string. */
async function workbook(sheets) {
  const enc = new TextEncoder();
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const strings = [];
  const sid = (s) => { const i = strings.indexOf(s); if (i >= 0) return i; strings.push(s); return strings.length - 1; };
  const sheetXml = (rows) =>
    '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<dimension ref="A1"></dimension><sheetData>' +
    rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((v, ci) =>
      `<c r="${X.colName(ci)}${ri + 1}" s="${ri ? 3 : 2}" t="s"><v>${sid(v)}</v></c>`).join('') + '</row>').join('') +
    '</sheetData></worksheet>';
  const files = [
    ['[Content_Types].xml', '<?xml version="1.0"?><Types/>'],
    ['xl/workbook.xml', '<workbook xmlns:r="r"><sheets>' + sheets.map((s, i) =>
      `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"></sheet>`).join('') + '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships>' + sheets.map((s, i) =>
      `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + '</Relationships>'],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s.rows)])
  ];
  const sst = '<sst>' + strings.map((s) => `<si><t>${esc(s)}</t></si>`).join('') + '</sst>';
  files.push(['xl/sharedStrings.xml', sst]);
  return X.zip(files.map(([name, text]) => ({ name, data: enc.encode(text) })));
}

function days() {
  const out = [];
  for (let d = 0; d < 7; d++) {
    const a = dayRows('100', { sales: 1000.1 + d, imp: 1000, clicks: 50, orders: 3, units: 4, buyers: 3, visitors: 40 });
    const b = d === 6 ? [] : dayRows('200', { sales: 10, imp: 100, clicks: 8, orders: 1, units: 1, buyers: 1, visitors: 7 });
    out.push([
      { name: 'Top Performing Products', rows: [MAIN_DAY, ...a, ...b] },
      { name: 'Competitive Price', rows: [LIST, ...(d === 2 ? [['200', 'Top 200', '9.9', '1', '1', '1']] : [])] }
    ]);
  }
  return out;
}

const TEMPLATE = [
  { name: 'Top Performing Products', rows: [MAIN_WEEK] },
  { name: 'Competitive Price', rows: [LIST] }
];

test('adds up the seven days: sums exact, ratios redone, repeat-order left as "-"', () => {
  const [main] = L.buildWeek(TEMPLATE, days());
  assert.deepStrictEqual(main[0], MAIN_WEEK);
  const col = (h) => MAIN_WEEK.indexOf(h);
  const top = main[1];
  assert.strictEqual(top[0], '100', 'products by sales, the best first');
  assert.strictEqual(top[col('Sales (Placed Order) (MYR)')], '7,021.70');
  assert.strictEqual(top[col('Product Impression')], '7000');
  assert.strictEqual(top[col('Placed Order')], '21');
  assert.strictEqual(top[col('CTR')], '5.00%');
  assert.strictEqual(top[col('Order Conversion Rate (Placed Order)')], '6.00%');
  assert.strictEqual(top[col('Conversion Rate (Placed Order)')], '7.50%');
  assert.strictEqual(top[col('Sales per Order (Placed Order) (MYR)')], '334.37');
  assert.strictEqual(top[col('Repeat Order Rate (Placed Order)')], '-');
  // its variation follows it, "-" where Shopee writes "-"
  assert.strictEqual(main[2][3], '1001');
  assert.strictEqual(main[2][col('Units (Placed Order)')], '28');
  assert.strictEqual(main[2][col('CTR')], '-');
  assert.strictEqual(main[3][0], '200');
  assert.strictEqual(main[3][col('Placed Order')], '6', 'six days of item 200');
});

test("a short list keeps an item seen on any day, with the week's figures", () => {
  const [, list] = L.buildWeek(TEMPLATE, days());
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[1], ['200', 'Top 200', '9.9', '60.00', '48', '6']);
});

test('refuses when Shopee changes the columns rather than write a wrong file', () => {
  const broken = days();
  broken[3][0].rows[0] = MAIN_DAY.filter((h) => h !== 'Product Clicks');
  assert.throws(() => L.buildWeek(TEMPLATE, broken), /Shopee changed the "Top Performing Products" columns \(Product Clicks\)/);
});

test("ties round to even, as Shopee's own file does (0.62%, 46.12)", () => {
  assert.strictEqual(L.show('Order Conversion Rate (Placed Order)', 3 / 480), '0.62%');
  assert.strictEqual(L.show('Sales per Order (Placed Order) (MYR)', 184.5 / 4), '46.12');
  assert.strictEqual(L.show('Sales per Order (Placed Order) (MYR)', 46.135), '46.14');
  assert.strictEqual(L.show('Sales (Placed Order) (MYR)', 1234567.5), '1,234,567.50');
});

test('the xlsx round trip keeps every cell, sheet name and style', async () => {
  const bytes = await workbook(days()[0]);
  const book = await X.readWorkbook(bytes);
  assert.deepStrictEqual(book.sheets.map((s) => s.name), ['Top Performing Products', 'Competitive Price']);
  assert.deepStrictEqual(book.sheets[0].rows[1], dayRows('100', { sales: 1000.1, imp: 1000, clicks: 50, orders: 3, units: 4, buyers: 3, visitors: 40 })[0]);
  const rows = L.buildWeek(TEMPLATE.map((t, i) => ({ ...t, rows: [book.sheets[i].rows[0]] })), days());
  const written = await X.readWorkbook(await X.writeWorkbook(book, rows));
  assert.deepStrictEqual(written.sheets[0].rows, rows[0]);
  assert.deepStrictEqual(written.sheets[1].rows, rows[1]);
  assert.strictEqual(written.sheets[0].headerStyle[0], '2');
  assert.strictEqual(written.sheets[0].dataStyle[0], '3');
});

test('a "$" in a product name survives the write (no regex replacement patterns)', async () => {
  const sheets = days()[0];
  sheets[0].rows[1][1] = "Top $& $1 $' deal";
  const book = await X.readWorkbook(await workbook(sheets));
  const out = await X.readWorkbook(await X.writeWorkbook(book, book.sheets.map((s) => s.rows)));
  assert.strictEqual(out.sheets[0].rows[1][1], "Top $& $1 $' deal");
});

/* ------------------------------------------------------------------ *
 * pageExportDays is injected into Seller Centre as its own text alone.
 * ------------------------------------------------------------------ */
const bg = fs.readFileSync(path.join(ROOT, 'background', 'background.js'), 'utf8');
function lift(name) {
  const start = bg.indexOf(`async function ${name}(`);
  if (start === -1) throw new Error(`background.js has no function ${name}`);
  return bg.slice(start, bg.indexOf('\n}\n', start) + 2);
}

function shopee({ fileName = (u) => `parentskudetail.${u}.xlsx`, statuses = [1, 2], body = [0x50, 0x4b, 3, 4] } = {}) {
  const calls = [];
  let polls = 0;
  const ymd = (ts) => {
    const d = new Date((ts + 8 * 3600) * 1000);
    const s = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
    return `${s}_${s}`;
  };
  const sandbox = {
    document: { cookie: 'a=1; SPC_CDS=abc-123; b=2' },
    setTimeout: (fn) => fn(),
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    Uint8Array,
    async fetch(url) {
      calls.push(url);
      const json = (j) => ({ ok: true, status: 200, json: async () => j });
      if (url.startsWith('/api/mydata/v3/product/performance/export/')) {
        const start = +/start_ts=(\d+)/.exec(url)[1];
        return json({ code: 0, data: { report_id: start, status: 1, report_file_name: fileName(ymd(start)) } });
      }
      if (url.startsWith('/api/v3/settings/get_report/')) return json({ code: 0, data: { status: statuses[Math.min(polls++, statuses.length - 1)] } });
      if (url.startsWith('/api/v3/settings/download_report/')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(body).buffer };
      return { ok: false, status: 404 };
    }
  };
  vm.createContext(sandbox);
  return { run: vm.runInContext(`(${lift('pageExportDays')})`, sandbox), calls };
}

const NOV20 = Date.UTC(2026, 10, 20) / 1000 - 8 * 3600;
const ask = (n) => Array.from({ length: n }, (_, i) => {
  const s = new Date(Date.UTC(2026, 10, 20 + i)).toISOString().slice(0, 10).replace(/-/g, '');
  return { startTs: NOV20 + i * 86400, endTs: NOV20 + (i + 1) * 86400, name: `parentskudetail.${s}_${s}.xlsx` };
});

test('pageExportDays runs alone: exports each day as "day", waits, downloads', async () => {
  const s = shopee();
  const res = await s.run(ask(2), 5);
  assert.strictEqual(res.ok, true, res.error);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(res.files.map((f) => f.name))), ['parentskudetail.20261120_20261120.xlsx', 'parentskudetail.20261121_20261121.xlsx']);
  assert.strictEqual(res.files[0].base64, Buffer.from([0x50, 0x4b, 3, 4]).toString('base64'));
  assert.match(s.calls[0], /start_ts=1795104000&end_ts=1795190400&period=day&/);
  assert.match(s.calls[0], /SPC_CDS=abc-123&SPC_CDS_VER=2/);
});

test('pageExportDays refuses a file Shopee named for other dates', async () => {
  const res = await shopee({ fileName: () => 'parentskudetail.20261127_20261203.xlsx' }).run(ask(1), 5);
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /offered parentskudetail\.20261127_20261203\.xlsx when parentskudetail\.20261120_20261120\.xlsx was asked for/);
});

test('pageExportDays says so when Shopee fails a report or never finishes it', async () => {
  assert.match((await shopee({ statuses: [4] }).run(ask(1), 5)).error, /Shopee failed to make/);
  assert.match((await shopee({ statuses: [1] }).run(ask(1), 3)).error, /still not ready/);
});

test('pageExportDays refuses a download that is not a spreadsheet', async () => {
  const res = await shopee({ body: [0x3c, 0x68, 0x74, 0x6d] }).run(ask(1), 5);
  assert.match(res.error, /did not come back as a spreadsheet/);
});

test('the built file goes into the run folder itself, and an exact copy only from the run seven days ago', () => {
  assert.doesNotMatch(bg, /LAST_PAST7_FOLDER/, 'no sub-folder: Infinite AI is given the run folder\'s files');
  assert.match(bg, /folderPrefix: `\$\{dateFolder\(addDays\(startedAt, -7\)\)\}-`/);
  const off = fs.readFileSync(path.join(ROOT, 'offscreen', 'offscreen.js'), 'utf8');
  assert.match(off, /if \(folderPrefix && !name\.startsWith\(folderPrefix\)\) continue;/);
});

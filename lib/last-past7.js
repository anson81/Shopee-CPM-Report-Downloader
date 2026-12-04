/**
 * "Last Past 7 Days" built from seven single-day Shopee exports.
 *
 * Infinite AI wants the 7 days right before Past 7 Days next to it. Shopee
 * has no custom range: its export endpoint names a file for any 7 days but
 * fails to generate one unless it is a Mon–Sun week (tried on the live shop,
 * 4 Dec 2026: every other window came back as report status 4). Single days
 * always work. So when no run seven days ago kept the real file, the week is
 * put together here from that week's seven By Day files.
 *
 * What that gets right and wrong, measured on 27 Nov – 3 Dec 2026 against
 * Shopee's own Past 7 Days file:
 *   - exact: sales, orders, units, impressions, clicks, page views, likes,
 *     add-to-cart units, and the rates made only of those (CTR, order
 *     conversion, sales per order);
 *   - a little high: counts of distinct people, which a day file counts per
 *     day — someone who came back on two days is two (visitors +8%, unique
 *     impressions +13%, buyers +1.5%), and so the rates made from them;
 *   - absent: the repeat-order columns, which day files do not carry. They
 *     are written as "-", Shopee's own "no figure".
 *
 * Pure: rows of strings in, rows of strings out. lib/xlsx-lite.js does the
 * file part. Loaded by the service worker and tools/test-last-past7.js.
 */
(function (root) {
  'use strict';

  /** Columns that say what a row is rather than measure it. */
  const ID_COLS = new Set([
    'Item ID', 'Product', 'Current Item Status', 'Variation ID', 'Variation Name',
    'Current Variation Status', 'SKU', 'Parent SKU', 'Created Date', 'Days Created',
    'Current Price', 'Uncompetitive Variations', 'Competitive Variations'
  ]);

  /** Ratios Shopee shows, recomputed from the summed parts. */
  const RATIOS = {
    'CTR': ['Product Clicks', 'Product Impression'],
    'Order Conversion Rate (Placed Order)': ['Placed Order', 'Product Clicks'],
    'Order Conversion Rate (Confirmed Order)': ['Confirmed Order', 'Product Clicks'],
    'Conversion Rate (Placed Order)': ['Buyers (Placed Order)', 'Product Visitors (Visit)'],
    'Conversion Rate (Confirmed Order)': ['Buyers (Confirmed Order)', 'Product Visitors (Visit)'],
    'Sales per Order (Placed Order) (MYR)': ['Sales (Placed Order) (MYR)', 'Placed Order'],
    'Sales per Order (Confirmed Order) (MYR)': ['Sales (Confirmed Order) (MYR)', 'Confirmed Order'],
    'Product Bounce Rate': ['Product Bounce Visitors', 'Product Visitors (Visit)'],
    'Conversion Rate (Add to Cart)': ['Product Visitors (Add to Cart)', 'Product Visitors (Visit)']
  };

  /** Only a whole-week file can know these; a day file has no such column. */
  const UNKNOWABLE = new Set([
    'Repeat Order Rate (Placed Order)', 'Repeat Order Rate (Confirmed Order)',
    'Average Days to Repeat Order (Placed Order)', 'Average Days to Repeat Order (Confirmed Order)'
  ]);

  /** Summed per day, so a person seen on two days counts twice. */
  const PEOPLE = new Set([
    'Unique Product Impressions', 'Unique Product Clicks', 'Product Visitors (Visit)',
    'Product Bounce Visitors', 'Buyers (Placed Order)', 'Buyers (Confirmed Order)',
    'Product Visitors (Add to Cart)', 'Search Clicks'
  ]);

  const MAIN = 'Top Performing Products';
  const NONE = '-';

  function num(s) {
    if (s == null) return null;
    const t = String(s).trim().replace(/,/g, '');
    if (t === '' || t === NONE) return null;
    const pct = t.endsWith('%');
    const n = Number(pct ? t.slice(0, -1) : t);
    if (!Number.isFinite(n)) return null;
    return pct ? n / 100 : n;
  }

  /**
   * Two decimals, a tie going to the even digit: Shopee shows 3/480 as 0.62%
   * and 184.50/4 as 46.12 (checked against its own file, 4 Dec 2026).
   */
  function fixed2(n) {
    const r = n * 100;
    const f = Math.floor(r);
    const d = r - f;
    const cents = Math.abs(d - 0.5) < 1e-7 ? (f % 2 === 0 ? f : f + 1) : Math.round(r);
    return (cents / 100).toFixed(2);
  }
  const money = (n) => fixed2(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const isMoney = (h) => /\(MYR\)$/.test(h);
  const isRate = (h) => /(Rate|CTR)\b/.test(h) && !isMoney(h);

  function show(header, n) {
    if (n == null) return NONE;
    if (isRate(header)) return `${fixed2(n * 100)}%`;
    if (isMoney(header)) return money(n);
    return String(Math.round(n));
  }

  /** One row per key, summed over the days; ratios redone from the sums. */
  function aggregate(days, header, keyOf) {
    const groups = new Map();
    days.forEach((rows, d) => {
      const pos = new Map(rows[0].map((h, i) => [h, i]));
      for (const r of rows.slice(1)) {
        const key = keyOf(r, pos);
        if (!groups.has(key)) groups.set(key, { last: null, lastDay: -1, sums: new Map() });
        const g = groups.get(key);
        if (d >= g.lastDay) { g.last = { r, pos }; g.lastDay = d; }
        for (const h of header) {
          if (ID_COLS.has(h) || RATIOS[h] || UNKNOWABLE.has(h) || !pos.has(h)) continue;
          const n = num(r[pos.get(h)]);
          if (n != null) g.sums.set(h, (g.sums.get(h) || 0) + n);
        }
      }
    });
    const out = new Map();
    for (const [key, g] of groups) {
      const row = header.map((h) => {
        if (ID_COLS.has(h)) {
          const i = g.last.pos.get(h);
          return i == null ? NONE : g.last.r[i] ?? '';
        }
        if (UNKNOWABLE.has(h)) return NONE;
        if (RATIOS[h]) {
          const [top, bottom] = RATIOS[h];
          if (!g.sums.has(top) || !g.sums.has(bottom)) return NONE;
          const b = g.sums.get(bottom);
          return show(h, b ? g.sums.get(top) / b : 0);
        }
        return show(h, g.sums.has(h) ? g.sums.get(h) : null);
      });
      out.set(key, row);
    }
    return out;
  }

  /**
   * template: the sheets of a real Shopee 7-day file — [{ name, rows }], only
   *   its header rows are used, so the result has exactly its columns.
   * days: seven workbooks' sheets, oldest first — [[{ name, rows }], …].
   * Returns rows for each template sheet, header first.
   */
  function buildWeek(template, days) {
    if (!days.length) throw new Error('no day files to build from');
    const sheetOf = (sheets, name) => sheets.find((s) => s.name === name);
    for (const t of template) {
      for (const [d, sheets] of days.entries()) {
        const s = sheetOf(sheets, t.name);
        if (!s) throw new Error(`day ${d + 1} has no "${t.name}" sheet`);
        const have = new Set(s.rows[0] || []);
        const missing = (t.rows[0] || []).filter((h) => !have.has(h) && !UNKNOWABLE.has(h));
        if (missing.length) throw new Error(`Shopee changed the "${t.name}" columns (${missing.join(', ')})`);
      }
    }

    const mainT = sheetOf(template, MAIN);
    if (!mainT) throw new Error(`the 7-day file has no "${MAIN}" sheet`);
    const mainHeader = mainT.rows[0];
    const mainDays = days.map((sheets) => sheetOf(sheets, MAIN).rows);
    const at = (r, pos, h) => r[pos.get(h)];
    const main = aggregate(mainDays, mainHeader, (r, pos) => `${at(r, pos, 'Item ID')}|${at(r, pos, 'Variation ID')}`);

    // Shopee lists each product's row, then its variations; products by sales.
    const col = (h) => mainHeader.indexOf(h);
    const iSales = col('Sales (Placed Order) (MYR)');
    const iUnits = col('Units (Placed Order)');
    const iImp = col('Product Impression');
    const parents = [...main.entries()].filter(([k]) => k.endsWith(`|${NONE}`));
    const score = (row) => [num(row[iSales]) || 0, num(row[iUnits]) || 0, num(row[iImp]) || 0];
    parents.sort((a, b) => {
      const x = score(a[1]);
      const y = score(b[1]);
      return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
    });
    const mainRows = [mainHeader];
    const byItem = new Map();
    for (const [k, row] of main) {
      if (k.endsWith(`|${NONE}`)) continue;
      const item = k.split('|')[0];
      if (!byItem.has(item)) byItem.set(item, []);
      byItem.get(item).push(row);
    }
    const parentRow = new Map();
    for (const [k, row] of parents) {
      const item = k.split('|')[0];
      parentRow.set(item, row);
      mainRows.push(row, ...(byItem.get(item) || []));
      byItem.delete(item);
    }
    for (const rows of byItem.values()) mainRows.push(...rows); // variations without a product row

    // The other sheets are Shopee's short lists. An item is on the week's list
    // if it was on any day's; its figures are the week's, from the main sheet.
    return template.map((t) => {
      if (t.name === MAIN) return mainRows;
      const header = t.rows[0] || [];
      const own = aggregate(days.map((sheets) => sheetOf(sheets, t.name).rows), header, (r, pos) => at(r, pos, 'Item ID'));
      const rows = [header];
      for (const [item, row] of own) {
        const whole = parentRow.get(item);
        rows.push(header.map((h, i) => {
          if (ID_COLS.has(h) || !whole) return row[i];
          const j = mainHeader.indexOf(h);
          return j < 0 ? row[i] : whole[j];
        }));
      }
      const iS = header.indexOf('Sales (Placed Order) (MYR)');
      if (iS >= 0) rows.splice(1, rows.length - 1, ...rows.slice(1).sort((a, b) => (num(b[iS]) || 0) - (num(a[iS]) || 0)));
      return rows;
    });
  }

  root.SRD_LastPast7 = { buildWeek, num, show, RATIOS, UNKNOWABLE, PEOPLE };
})(typeof self !== 'undefined' ? self : globalThis);

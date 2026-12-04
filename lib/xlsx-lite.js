/**
 * Just enough .xlsx to read Shopee's Product Performance export and write one
 * back in the same shape: a zip reader and writer (Compression Streams, which
 * Chrome's service worker and Node 18+ both have), shared strings, and plain
 * rows of text. Shopee writes every cell as a shared string — numbers too
 * ("1,055.20", "6.91%") — so rows of strings lose nothing.
 *
 * A plain script attaching to `self`, like lib/campaigns.js, so the service
 * worker and tools/test-last-past7.js can both load it.
 */
(function (root) {
  'use strict';

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function through(bytes, stream) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }
  const inflateRaw = (b) => through(b, new DecompressionStream('deflate-raw'));
  const deflateRaw = (b) => through(b, new CompressionStream('deflate-raw'));

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  /** { name -> bytes } plus the names in their original order. */
  async function unzip(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not an xlsx file (no zip directory)');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const files = {};
    const order = [];
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('broken zip directory');
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true);
      const xlen = dv.getUint16(p + 30, true);
      const clen = dv.getUint16(p + 32, true);
      const local = dv.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const raw = u8.subarray(start, start + csize);
      if (method === 0) files[name] = raw.slice();
      else if (method === 8) files[name] = await inflateRaw(raw);
      else throw new Error(`zip method ${method} is not supported`);
      order.push(name);
      p += 46 + nlen + xlen + clen;
    }
    return { files, order };
  }

  /** entries: [{ name, data: Uint8Array }] -> a zip, every entry deflated. */
  async function zip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, data } of entries) {
      const nameBytes = enc.encode(name);
      const packed = await deflateRaw(data);
      const crc = crc32(data);
      const head = new Uint8Array(30 + nameBytes.length);
      const h = new DataView(head.buffer);
      h.setUint32(0, 0x04034b50, true);
      h.setUint16(4, 20, true);
      h.setUint16(6, 0x0800, true); // names are UTF-8
      h.setUint16(8, 8, true);
      h.setUint16(10, 0, true);
      h.setUint16(12, 0x21, true); // 1 Jan 1980
      h.setUint32(14, crc, true);
      h.setUint32(18, packed.length, true);
      h.setUint32(22, data.length, true);
      h.setUint16(26, nameBytes.length, true);
      head.set(nameBytes, 30);
      const cen = new Uint8Array(46 + nameBytes.length);
      const c = new DataView(cen.buffer);
      c.setUint32(0, 0x02014b50, true);
      c.setUint16(4, 20, true);
      c.setUint16(6, 20, true);
      c.setUint16(8, 0x0800, true);
      c.setUint16(10, 8, true);
      c.setUint16(14, 0x21, true);
      c.setUint32(16, crc, true);
      c.setUint32(20, packed.length, true);
      c.setUint32(24, data.length, true);
      c.setUint16(28, nameBytes.length, true);
      c.setUint32(42, offset, true);
      cen.set(nameBytes, 46);
      locals.push(head, packed);
      centrals.push(cen);
      offset += head.length + packed.length;
    }
    const cenSize = centrals.reduce((n, b) => n + b.length, 0);
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true);
    e.setUint16(8, entries.length, true);
    e.setUint16(10, entries.length, true);
    e.setUint32(12, cenSize, true);
    e.setUint32(16, offset, true);
    const out = new Uint8Array(offset + cenSize + 22);
    let p = 0;
    for (const b of [...locals, ...centrals, end]) { out.set(b, p); p += b.length; }
    return out;
  }

  const unescapeXml = (s) =>
    s.replace(/&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-f]+));/gi, (m, name, d, x) =>
      d ? String.fromCodePoint(+d) : x ? String.fromCodePoint(parseInt(x, 16))
        : { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }[name.toLowerCase()]);
  const escapeXml = (s) =>
    String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const textOf = (xml) => unescapeXml(xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').replace(/<[^>]+>/g, ''));

  function colIndex(ref) {
    const letters = /^[A-Z]+/.exec(ref)[0];
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }
  function colName(i) {
    let s = '';
    for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  }

  /** Rows of strings, plus each column's style in the header and first data row. */
  function parseSheet(xml, strings) {
    const rows = [];
    const styles = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let m;
    while ((m = rowRe.exec(xml))) {
      const row = [];
      const style = [];
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let c;
      let next = 0;
      while ((c = cellRe.exec(m[1]))) {
        const attrs = c[1];
        const ref = /\br="([A-Z]+)\d+"/.exec(attrs);
        const i = ref ? colIndex(ref[1]) : next;
        const t = /\bt="(\w+)"/.exec(attrs);
        const s = /\bs="(\d+)"/.exec(attrs);
        const body = c[2] || '';
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        let val = '';
        if (t && t[1] === 's' && v) val = strings[+v[1]] ?? '';
        else if (t && t[1] === 'inlineStr') val = textOf(body);
        else if (v) val = unescapeXml(v[1]);
        while (row.length < i) row.push('');
        row[i] = val;
        style[i] = s ? s[1] : null;
        next = i + 1;
      }
      rows.push(row);
      if (styles.length < 2) styles.push(style);
    }
    return { rows, headerStyle: styles[0] || [], dataStyle: styles[1] || null };
  }

  /** Sheets in workbook order: [{ name, path, rows, headerStyle, dataStyle }]. */
  async function readWorkbook(bytes) {
    const zipped = await unzip(bytes);
    const file = (n) => (zipped.files[n] ? dec.decode(zipped.files[n]) : null);
    const strings = [];
    const sst = file('xl/sharedStrings.xml');
    if (sst) for (const si of sst.match(/<si>[\s\S]*?<\/si>/g) || []) strings.push(textOf(si));
    const wb = file('xl/workbook.xml');
    if (!wb) throw new Error('not an xlsx file (no workbook)');
    const rels = {};
    for (const r of (file('xl/_rels/workbook.xml.rels') || '').match(/<Relationship\b[^>]*>/g) || []) {
      const id = /\bId="([^"]+)"/.exec(r);
      const target = /\bTarget="([^"]+)"/.exec(r);
      if (id && target) rels[id[1]] = target[1].replace(/^\/?(xl\/)?/, 'xl/');
    }
    const sheets = [];
    for (const s of wb.match(/<sheet\b[^>]*>/g) || []) {
      const name = unescapeXml(/\bname="([^"]*)"/.exec(s)[1]);
      const rid = /\br:id="([^"]+)"/.exec(s);
      const path = (rid && rels[rid[1]]) || `xl/worksheets/sheet${sheets.length + 1}.xml`;
      const xml = file(path);
      if (xml == null) throw new Error(`sheet "${name}" is missing from the file`);
      sheets.push({ name, path, ...parseSheet(xml, strings) });
    }
    return { zipped, sheets };
  }

  /**
   * A copy of `template` (a readWorkbook result) with each sheet's rows
   * replaced by `rowsBySheet[i]` (header row included). Everything else —
   * styles, column widths, sheet names — stays the template's own.
   */
  async function writeWorkbook(template, rowsBySheet) {
    const strings = [];
    const index = new Map();
    const sid = (s) => {
      if (!index.has(s)) { index.set(s, strings.length); strings.push(s); }
      return index.get(s);
    };
    const fallbackData = (template.sheets.find((s) => s.dataStyle) || {}).dataStyle || [];
    const replaced = {};
    let total = 0;
    template.sheets.forEach((sheet, si) => {
      const rows = rowsBySheet[si];
      const width = Math.max(1, ...rows.map((r) => r.length));
      const dataStyle = sheet.dataStyle || fallbackData;
      const body = rows.map((row, ri) => {
        const style = ri === 0 ? sheet.headerStyle : dataStyle;
        const cells = row.map((val, ci) => {
          const s = style[ci] ?? style[style.length - 1];
          total++;
          return `<c r="${colName(ci)}${ri + 1}"${s != null ? ` s="${s}"` : ''} t="s"><v>${sid(String(val ?? ''))}</v></c>`;
        });
        return `<row r="${ri + 1}">${cells.join('')}</row>`;
      }).join('');
      let xml = dec.decode(template.zipped.files[sheet.path]);
      xml = xml.replace(/<sheetData\s*\/>|<sheetData\b[^>]*>[\s\S]*?<\/sheetData>/, () => `<sheetData>${body}</sheetData>`);
      xml = xml.replace(/<dimension ref="[^"]*"/, `<dimension ref="A1:${colName(width - 1)}${Math.max(1, rows.length)}"`);
      replaced[sheet.path] = enc.encode(xml);
    });
    const sst =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${total}" uniqueCount="${strings.length}">` +
      strings.map((s) => `<si><t${/^\s|\s$/.test(s) ? ' xml:space="preserve"' : ''}>${escapeXml(s)}</t></si>`).join('') +
      '</sst>';
    replaced['xl/sharedStrings.xml'] = enc.encode(sst);
    const names = [...template.zipped.order];
    if (!names.includes('xl/sharedStrings.xml')) throw new Error('template has no shared strings part');
    return zip(names.map((name) => ({ name, data: replaced[name] || template.zipped.files[name] })));
  }

  root.SRD_Xlsx = { unzip, zip, crc32, readWorkbook, writeWorkbook, colName, colIndex };
})(typeof self !== 'undefined' ? self : globalThis);

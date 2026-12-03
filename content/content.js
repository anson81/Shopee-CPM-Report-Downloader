/**
 * Isolated-world content script.
 *
 * Owns every DOM interaction described in the build spec: tab clicks, period
 * selection, the By Week calendar dance, the Ads dropdown, the GMV Max confirm
 * modal and API polling. The background service worker only navigates the tab
 * and writes files; all page knowledge lives here.
 *
 * One export == one message from the background == one page load. State is
 * never carried across navigations.
 */
'use strict';

(() => {
  if (window.__shopeeDlContentLoaded) return;
  window.__shopeeDlContentLoaded = true;

  /* ================================================================== *
   * Error messages (spec: ERROR HANDLING table)
   * ================================================================== */
  const ERR = {
    NOT_LOGGED_IN:
      'Please log in to Shopee Seller Center first, then click Download.',
    PAGE_TIMEOUT:
      'Shopee Seller Center took too long to load. Check your internet connection and try again.',
    NO_EXPORT_BUTTON:
      "Could not find the Export button on the page. Shopee's UI may have changed.",
    DOWNLOAD_TIMEOUT:
      'Report is still processing. Wait a moment and try again, or click Download again.',
    NO_BLOB: 'Download was triggered but no file was captured. Try again.',
    NO_GMV:
      'GMV Max report was not generated after 10 minutes. Try again later.',
    NO_CONFIRM:
      'Could not confirm GMV Max export. The modal may have been dismissed.',
    WEEK_FAILED:
      'Could not select the target week in the calendar. Try selecting it manually and re-run.',
    DAY_FAILED:
      'Could not select the target date in the calendar. Try selecting it manually and re-run.',
    MONTH_FAILED:
      'Could not select last month in the By Month calendar. Shopee may have changed it — ' +
      'run tools/inspect-shopee.js with that calendar open and send the output.',
    NO_NEW_REPORT:
      'Shopee did not start a new report after clicking Export. It may still be rate-limited — wait a minute and try again.',
    STALE_REPORT:
      'Shopee served an older report instead of the new one. Wait a minute and re-run this export.',
    CANCELLED: 'Cancelled.'
  };

  class AppError extends Error {
    constructor(message) {
      super(message);
      this.name = 'AppError';
      this.friendly = true;
    }
  }

  class Cancelled extends Error {
    constructor() {
      super(ERR.CANCELLED);
      this.name = 'Cancelled';
      this.friendly = true;
    }
  }

  /* ================================================================== *
   * Capture bus — messages relayed from the MAIN-world interceptor
   * ================================================================== */
  const TAG = '__SHOPEE_DL__';
  const captures = { blobs: [], anchors: [], links: [], apis: [] };
  const pageApiWaiting = new Map();

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d[TAG] !== true) return;
    switch (d.kind) {
      case 'blob':
        captures.blobs.push(d);
        break;
      case 'anchor':
        captures.anchors.push(d);
        break;
      case 'link':
        captures.links.push(d);
        break;
      case 'api':
        captures.apis.push(d);
        break;
      case 'pageApiResult': {
        const waiting = pageApiWaiting.get(d.id);
        if (waiting) {
          pageApiWaiting.delete(d.id);
          waiting(d);
        }
        break;
      }
      default:
        break;
    }
  });

  function clearCaptures() {
    captures.blobs.length = 0;
    captures.anchors.length = 0;
    captures.links.length = 0;
    captures.apis.length = 0;
  }

  /* ================================================================== *
   * Background plumbing: progress, heartbeat, cancellation
   * ================================================================== */
  let cancelled = false;
  let heartbeatTimer = null;

  async function bg(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (_) {
      // Service worker restarting, or extension reloaded mid-run.
      return null;
    }
  }

  function report(text) {
    bg({ type: 'progress', text });
  }

  /**
   * Tell the background what this report is called, so that a download the
   * PAGE starts (Shopee sometimes fires its own, via a CDN redirect with no
   * filename) can be rescued from Chrome's "download (2).csv".
   */
  function expectName(name) {
    if (name) bg({ type: 'expectName', name });
  }

  function startHeartbeat() {
    stopHeartbeat();
    // Every message resets the MV3 service worker's idle timer, which keeps
    // the orchestrator alive through the long polling loops below.
    heartbeatTimer = setInterval(async () => {
      const res = await bg({ type: 'heartbeat' });
      if (res && res.cancel) cancelled = true;
    }, 10000);
  }

  function stopHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }

  function checkCancel() {
    if (cancelled) throw new Cancelled();
  }

  /* ================================================================== *
   * DOM helpers
   * ================================================================== */
  const sleep = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  async function wait(ms) {
    // Cancellable sleep: checks roughly twice a second.
    const end = Date.now() + ms;
    while (Date.now() < end) {
      checkCancel();
      await sleep(Math.min(500, end - Date.now()));
    }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0'
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function $$(selector, root) {
    return Array.from((root || document).querySelectorAll(selector));
  }

  function $$vis(selector, root) {
    return $$(selector, root).filter(isVisible);
  }

  const SKIP_TAGS = new Set([
    'SCRIPT',
    'STYLE',
    'NOSCRIPT',
    'HEAD',
    'META',
    'LINK',
    'TITLE',
    'SVG',
    'PATH',
    'IFRAME'
  ]);

  /**
   * Playwright's `text=/regex/` engine, approximated: match the *innermost*
   * elements whose trimmed text matches, then keep only visible ones.
   * textContent (cheap) is used for the scan; innerText would force a reflow
   * per element and Shopee's DOM is enormous.
   */
  function queryText(re, opts) {
    const o = opts || {};
    const scope = o.scope || '*';
    const root = o.root || document;
    const maxLen = o.maxLen || 200;
    const matches = [];

    for (const el of root.querySelectorAll(scope)) {
      if (SKIP_TAGS.has(el.tagName)) continue;
      const raw = el.textContent;
      if (!raw) continue;
      const text = raw.replace(/\s+/g, ' ').trim();
      if (!text || text.length > maxLen) continue;
      re.lastIndex = 0;
      if (!re.test(text)) continue;
      matches.push(el);
    }

    const innermost = matches.filter(
      (el) => !matches.some((other) => other !== el && el.contains(other))
    );
    return o.visibleOnly === false ? innermost : innermost.filter(isVisible);
  }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** "Past 7 Days" -> /Past\s+7\s+Days/i, hyphens made optional. */
  function labelRe(label, anchored) {
    const body = label
      .trim()
      .split(/\s+/)
      .map((word) => escapeRe(word).replace(/-/g, '[-\\s]?'))
      .join('\\s+');
    return new RegExp(anchored ? `^${body}$` : body, 'i');
  }

  async function waitFor(fn, opts) {
    const o = opts || {};
    const timeout = o.timeout == null ? 15000 : o.timeout;
    const interval = o.interval || 250;
    const end = Date.now() + timeout;
    for (;;) {
      checkCancel();
      let value = null;
      try {
        value = await fn();
      } catch (_) {
        value = null;
      }
      if (value) return value;
      if (Date.now() >= end) return null;
      await sleep(Math.min(interval, Math.max(0, end - Date.now())));
    }
  }

  function mouseEvent(type, el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
      buttons: type === 'mousedown' || type === 'pointerdown' ? 1 : 0
    };
    const Ctor = type.startsWith('pointer') && window.PointerEvent
      ? PointerEvent
      : MouseEvent;
    if (Ctor === PointerEvent) {
      init.pointerId = 1;
      init.pointerType = 'mouse';
      init.isPrimary = true;
    }
    el.dispatchEvent(new Ctor(type, init));
  }

  /**
   * Shopee's EDS components listen on a mix of mousedown / mouseup / click,
   * so a bare el.click() is not always enough. Dispatch the full sequence.
   */
  function fullClick(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (_) {
      /* ignore */
    }
    for (const type of [
      'pointerover',
      'mouseover',
      'pointermove',
      'mousemove',
      'pointerdown',
      'mousedown',
      'pointerup',
      'mouseup'
    ]) {
      mouseEvent(type, el);
    }
    if (typeof el.click === 'function') el.click();
    else mouseEvent('click', el);
    return true;
  }

  /** The By Week calendar only renders on hover — a click would dismiss it. */
  function hover(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (_) {
      /* ignore */
    }
    for (const type of [
      'pointerover',
      'mouseover',
      'pointerenter',
      'mouseenter',
      'pointermove',
      'mousemove'
    ]) {
      mouseEvent(type, el);
    }
    return true;
  }

  /** Set an input's value in a way React/Vue controlled inputs notice. */
  function setNativeValue(el, value) {
    const proto = Object.getPrototypeOf(el);
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
  }

  async function typeInto(el, text) {
    el.focus();
    setNativeValue(el, '');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    for (const ch of text) {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key: ch, bubbles: true, cancelable: true })
      );
      setNativeValue(el, el.value + ch);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(
        new KeyboardEvent('keyup', { key: ch, bubbles: true, cancelable: true })
      );
      await sleep(25);
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true
        })
      );
    }
  }

  /* ================================================================== *
   * Login check (spec: Pre-flight)
   * ================================================================== */
  async function checkLogin() {
    await wait(10000);
    const url = window.location.href;
    if (/accounts\.shopee|\/login|captcha|verify/i.test(url)) {
      return { loggedIn: false, url, reason: 'auth-url' };
    }
    const text = (document.body && document.body.innerText) || '';
    if (/Business Insights|Export Data/i.test(text)) {
      return { loggedIn: true, url, reason: 'text' };
    }
    if (url.startsWith('https://seller.shopee.com.my') && !/login/i.test(url)) {
      return { loggedIn: true, url, reason: 'url' };
    }
    return { loggedIn: false, url, reason: 'unknown' };
  }

  /* ================================================================== *
   * Business Insights interactions (Exports 1-5)
   * ================================================================== */
  const PERIOD_RE =
    /^(Real[-\s]?Time|Today|Yesterday|Past 7 Days|Past 30 Days|By Day|By Week)$/i;

  async function openProductPerformanceTab() {
    report('Opening Product Performance…');
    const tab = await waitFor(
      () => queryText(/^Product Performance$/i)[0],
      { timeout: 15000 }
    );
    if (!tab) {
      throw new AppError(
        "Could not find the 'Product Performance' tab. Shopee's UI may have changed."
      );
    }
    fullClick(tab);
    await wait(5000); // spec: tab data load
  }

  async function selectPeriodBI(label) {
    report(`Selecting period "${label}"…`);

    const trigger = await waitFor(() => queryText(PERIOD_RE)[0], {
      timeout: 15000
    });

    if (trigger) {
      fullClick(trigger);
      await wait(1000);
      const exact = labelRe(label, true);
      const loose = labelRe(label, false);
      const option = await waitFor(
        () => {
          const hits = queryText(exact)
            .concat(queryText(loose))
            .filter(
              (el) =>
                el !== trigger && !el.contains(trigger) && !trigger.contains(el)
            );
          return hits[0] || null;
        },
        { timeout: 5000 }
      );
      if (option) {
        fullClick(option);
        await wait(2000); // spec: data reload
        return true;
      }
    }

    // Spec fallback: generic date/period/filter control.
    report(`Period "${label}": using fallback selector…`);
    const fallback = await waitFor(
      () => $$vis('[class*="date"], [class*="period"], [class*="filter"]')[0],
      { timeout: 5000 }
    );
    if (!fallback) {
      throw new AppError(
        `Could not find the period selector to choose "${label}". Shopee's UI may have changed.`
      );
    }
    fullClick(fallback);
    await sleep(500);
    const option = await waitFor(
      () => queryText(labelRe(label, false))[0],
      { timeout: 5000 }
    );
    if (!option) {
      throw new AppError(
        `Could not find the "${label}" option in the period menu. Shopee's UI may have changed.`
      );
    }
    fullClick(option);
    await wait(2000);
    return true;
  }

  /**
   * Open the BI date picker and hover one of its shortcuts ("By Day" /
   * "By Week") so the calendar panel renders.
   *
   * Deliberately does NOT go through selectPeriodBI — clicking the period
   * dropdown closes the calendar.
   */
  /**
   * The "Data Period" control, e.g. `Yesterday 03-08-2026 (GMT+08)` with a
   * calendar icon. Tried in order of specificity, because the class name is
   * the part most likely to change under us.
   */
  function findDateTrigger() {
    const byClass = $$vis('.bi-date-input')[0];
    if (byClass) return byClass;

    // "Data Period" label -> the clickable control beside it.
    const label = queryText(/^Data Period$/i)[0];
    if (label) {
      let node = label;
      for (let up = 0; up < 4 && node; up++) {
        node = node.parentElement;
        if (node && /\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2}/.test(node.innerText || '')) {
          return node;
        }
      }
    }

    // Last resort: the element showing the current period name.
    return queryText(PERIOD_RE)[0] || null;
  }

  async function openBiCalendar(shortcutRe, failMessage, panelSelector) {
    const input = await waitFor(() => findDateTrigger(), { timeout: 8000 });
    if (!input) throw new AppError(failMessage);
    fullClick(input);
    await wait(1000);

    const shortcut = await waitFor(
      () => {
        const scoped = $$vis('.bi-date-shortcuts li').filter((li) =>
          shortcutRe.test(squash(li.textContent))
        );
        if (scoped.length) return scoped[0];
        // The shortcut column is a plain list in the popup; match its text.
        const loose = queryText(shortcutRe).filter(
          (el) => squash(el.textContent).length < 20
        );
        return loose[0] || null;
      },
      { timeout: 5000 }
    );
    if (!shortcut) throw new AppError(failMessage);
    // The panel only appears on hover; a click would dismiss it.
    hover(shortcut);
    await wait(1000);

    const panel = await waitFor(
      () => $$vis(panelSelector || '.eds-date-picker-panel')[0],
      { timeout: 5000 }
    );
    if (!panel) throw new AppError(failMessage);
    return panel;
  }

  /**
   * Step the calendar back to the target month and click the day cell.
   * Shopee uses div.eds-date-table__cell, NOT td, and ships TWO prev arrows:
   * [0] = year, [1] = month. Clicking [0] jumps a whole year.
   */
  async function pickCalendarDay(panel, params, failMessage) {
    const datePanel =
      (await stepToMonth(params, failMessage)) || $$vis('.eds-date-picker-panel__date')[0] || panel;
    const target = String(params.targetDay);

    const cell = await waitFor(
      () => {
        const cells = $$('.eds-date-table__cell', datePanel).filter(isVisible);
        return cells[dayCellIndex(cells.map((c) => c.textContent), target)] || null;
      },
      { timeout: 5000 }
    );
    if (!cell) throw new AppError(failMessage);

    fullClick(cell);
    await wait(1000);
    return true;
  }

  /**
   * Which cell of a month grid is day `target` of THAT month, or -1.
   *
   * The grid pads its first row with the previous month's last days and its
   * last row with the next month's first days. Their class names never said
   * so in a way the old filter caught: November 2026's grid opens on 26–31
   * October, and the first "26", "28" or "30" clicked was October's — runs on
   * 27 Nov, 30 Nov and 2 Dec 2026 saved 26, 28 and 30 October. The month's own
   * days are the unbroken run 1, 2, 3 … that starts at the first "1".
   */
  function dayCellIndex(texts, target) {
    const t = String(target).trim();
    const days = texts.map((x) => String(x == null ? '' : x).trim());
    const first = days.indexOf('1');
    if (first === -1) return days.indexOf(t);
    let last = first;
    while (last + 1 < days.length && Number(days[last + 1]) === Number(days[last]) + 1) last++;
    for (let i = first; i <= last; i++) if (days[i] === t) return i;
    return -1;
  }

  /**
   * { month: 0-11, year } a By Day / By Week panel shows, from its header, or
   * null when the header says neither. Takes full or short month names
   * ("November 2026", "Nov 2026"): this calendar's header was never recorded.
   */
  function biPanelMonth(panel) {
    const header = panel.querySelector('.eds-picker-header');
    const text = squash(header ? header.innerText || header.textContent : '');
    const year = (text.match(/(20\d{2})/) || [])[1];
    if (!year) return null;
    const month = MONTH_NAMES.findIndex((name) =>
      new RegExp(`(^|[^a-z])(${name}|${name.slice(0, 3)})([^a-z]|$)`, 'i').test(text)
    );
    if (month < 0) return null;
    return { month, year: Number(year) };
  }

  /**
   * Bring the calendar to the target month by READING the month it shows,
   * and return the panel showing it.
   *
   * Until 1.35.1 this pressed the month-back arrow a counted number of times,
   * assuming the calendar opens on the real current month. It does not always:
   * on 28 Nov 2026 a run pinned to 27 Nov asked for 26 Nov with no presses and
   * saved parentskudetail.20261026_20261026.xlsx: the calendar had been on
   * October. A header nobody can read falls back to the count, and the file's
   * name is checked afterwards either way (assertExpectedDates in background).
   */
  async function stepToMonth(params, failMessage) {
    const panels = () => $$vis('.eds-date-picker-panel__date');
    const readable = () => panels().filter((p) => biPanelMonth(p));
    if (!params.targetYear || !params.targetMonth || !readable().length) {
      for (let i = 0; i < (params.monthsBack || 0); i++) {
        const prevs = $$('.eds-picker-header__prev').filter(isVisible);
        const monthPrev = prevs[1];
        if (!monthPrev) throw new AppError(failMessage);
        fullClick(monthPrev);
        await wait(1000);
      }
      return null;
    }

    const want = params.targetYear * 12 + params.targetMonth - 1;
    const at = (p) => {
      const m = biPanelMonth(p);
      return m ? m.year * 12 + m.month : null;
    };
    const label = (n) => `${MONTH_NAMES[n % 12]} ${Math.floor(n / 12)}`;
    for (let step = 0; step < 24; step++) {
      checkCancel();
      const hit = readable().find((p) => at(p) === want);
      if (hit) return hit;
      const panel = readable()[0];
      const have = at(panel);
      // Two arrows each side: prev = [year, month], next = [month, year].
      const scope = panel.closest('.eds-date-picker-panel') || document;
      const back = have > want;
      const arrows = $$(back ? '.eds-picker-header__prev' : '.eds-picker-header__next', scope).filter(isVisible);
      const arrow = arrows.length >= 2 ? (back ? arrows[1] : arrows[0]) : arrows[0];
      if (!arrow) throw new AppError(failMessage);
      fullClick(arrow);
      await wait(800);
      const after = readable()[0];
      const now = after ? at(after) : null;
      if (now === null || Math.abs(now - have) !== 1) {
        throw new AppError(
          `${failMessage} (the calendar went from ${label(have)} to ` +
            `${now === null ? 'a month it does not name' : label(now)} instead of one month towards ${label(want)})`
        );
      }
    }
    throw new AppError(failMessage);
  }

  /**
   * Export 3: By Day.
   *
   * Uses the calendar, NOT a text input. Typing into the first visible
   * input[type=text] hits Shopee's "Search product" box, which filters the
   * table to nothing and exports an empty sheet.
   */
  async function selectSpecificDate(params) {
    report(`Selecting date ${params.targetDate}…`);
    const panel = await openBiCalendar(/^by\s*day$/i, ERR.DAY_FAILED);
    return pickCalendarDay(panel, params, ERR.DAY_FAILED);
  }

  /** Export 5: By Week — same calendar, "By Week" shortcut. */
  async function selectSpecificWeek(params) {
    report('Selecting last week in the calendar…');
    const panel = await openBiCalendar(/^by\s*week$/i, ERR.WEEK_FAILED);
    return pickCalendarDay(panel, params, ERR.WEEK_FAILED);
  }

  /**
   * Export 11: By Month — last month, from the same calendar's month grid.
   *
   * WRITTEN BLIND. Nobody had seen Shopee's By Month panel when this went in,
   * so every step is defensive and the background checks the filename that
   * comes back (parentskudetail.<first>_<last>.xlsx). A wrong click therefore
   * fails loudly instead of saving the wrong month as if it were right.
   *
   * The year is read off the panel and stepped until it matches, rather than
   * pressing the arrow a counted number of times: the picker may open on the
   * current year or on whichever year was last chosen, and a count is only
   * right for one of those. The count is the fallback when no year is shown.
   */
  /**
   * The year a month panel is showing, or null if it does not say.
   *
   * Read from an element whose WHOLE text is a year — Shopee's year label,
   * `.eds-picker-header__label` — never by searching the header's text. The
   * header holds a month label, the year and a decade label run together:
   * "October20262020 – 2029". A search found 2029 there (the only year with a
   * gap before it) and v1.21.0/1 failed on a calendar that was showing 2026.
   */
  function panelYear(panel) {
    const labels = $$('.eds-picker-header__label, [class*="header"] *', panel)
      .filter(isVisible)
      .map((el) => squash(el.textContent))
      .filter((t) => /^20\d{2}$/.test(t));
    return labels.length ? Number(labels[0]) : null;
  }

  /** True when a cell's own text names month `n` (1–12). */
  function namesMonth(text, n) {
    const t = squash(text).toLowerCase().replace(/\.$/, '');
    if (!t || t.length > 12) return false;
    if (t === String(n) || t === `${n}月` || t === pad2(n)) return true;
    // The whole text must BE a month name, short or long. Matching the first
    // three letters also matched Shopee's row elements, whose text is three
    // months run together ("JulAugSep") — and clicking a row lands on its
    // middle month. MONTH_NAMES is the Orders calendar's list, further down.
    const full = MONTH_NAMES[n - 1].toLowerCase();
    return t.length >= 3 && full.startsWith(t);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  /** The twelve month cells, innermost element per cell. */
  function monthCells(panel) {
    const scoped = $$('[class*="month"]', panel).filter(isVisible);
    const pool = scoped.length ? scoped : $$('td, div, span', panel).filter(isVisible);
    return pool.filter((el) => {
      const own = squash(el.textContent);
      if (!own || own.length > 12) return false;
      // Keep only the element that holds the text, not every wrapper above it.
      return !Array.from(el.children).some((c) => squash(c.textContent) === own);
    });
  }

  const MONTH_PANEL_SELECTOR =
    '.eds-date-picker-panel, [class*="month-picker"], [class*="picker-panel"]';

  /**
   * The month panel as it is NOW. Looked up afresh every time, never held:
   * a calendar may redraw itself when its year changes, and a held element is
   * then a detached copy still showing the year it opened on.
   */
  function currentMonthPanel(fallback) {
    return $$vis(MONTH_PANEL_SELECTOR)[0] || fallback;
  }

  /**
   * What the month picker could see, in one line, for the error message.
   *
   * v1.21.0 failed on the P50 reading "2029" off a calendar that had to be
   * showing 2026, and nothing in the report said where 2029 came from. The
   * error lands in the diagnostics paste, so the next failure carries the
   * evidence with it rather than needing DevTools open over a hover menu.
   */
  function describeMonthPanel(panel, extra) {
    const cls = (el) => squash(el.className && el.className.baseVal != null
      ? el.className.baseVal
      : el.className).split(' ').filter(Boolean).slice(0, 3).join('.');
    const panels = $$vis(MONTH_PANEL_SELECTOR).map((p) => cls(p) || p.tagName).slice(0, 4);
    const headers = $$('[class*="header"]', panel)
      .filter(isVisible)
      .map((h) => `[${cls(h)}] "${squash(h.textContent).slice(0, 50)}"`)
      .slice(0, 4);
    const arrows = $$('[class*="prev"], [class*="next"]', panel)
      .filter(isVisible)
      .map(cls)
      .slice(0, 6);
    const cells = monthCells(panel)
      .map((c) => `${squash(c.textContent)}${/disabled/i.test(c.className || '') ? '(x)' : ''}`)
      .slice(0, 16);
    return (
      `Seen: ${extra}; panels=${JSON.stringify(panels)}; headers=${JSON.stringify(headers)}; ` +
      `arrows=${JSON.stringify(arrows)}; cells=${JSON.stringify(cells)}`
    );
  }

  async function selectSpecificMonth(params) {
    const label = `${MONTH_NAMES[params.targetMonth - 1]} ${params.targetYear}`;
    report(`Selecting ${label} in the calendar…`);
    const opened = await openBiCalendar(/^by\s*month$/i, ERR.MONTH_FAILED, MONTH_PANEL_SELECTOR);

    // Step back to the target year, with the arrow INSIDE this calendar. The
    // month view has one prev arrow, for the year (seen on the P50, 21 Oct
    // 2026). Searching the whole page found some other arrow first: five
    // presses went by with the calendar unmoved.
    const startYear = panelYear(currentMonthPanel(opened));
    let pressed = 0;
    for (let i = 0; i < 5; i++) {
      const shown = panelYear(currentMonthPanel(opened));
      if (shown != null && shown <= params.targetYear) break;
      if (shown == null && pressed >= (params.yearsBack || 0)) break;
      const prev = $$(
        '.eds-picker-header__prev, [class*="header"] [class*="prev"]',
        currentMonthPanel(opened)
      ).filter(isVisible)[0];
      if (!prev) {
        throw new AppError(
          `${ERR.MONTH_FAILED} ${describeMonthPanel(currentMonthPanel(opened), 'no year arrow')}`
        );
      }
      fullClick(prev);
      pressed++;
      await wait(1000);
    }
    const panel = currentMonthPanel(opened);
    const shown = panelYear(panel);
    if (shown != null && shown !== params.targetYear) {
      throw new AppError(
        `The By Month calendar shows ${shown}, not ${params.targetYear}. ${ERR.MONTH_FAILED} ` +
          describeMonthPanel(panel, `opened on ${startYear}, pressed back ${pressed}x`)
      );
    }

    const cell = await waitFor(
      () => {
        const cells = monthCells(currentMonthPanel(opened)).filter(
          (c) => !/disabled/i.test(c.className || '')
        );
        return cells.find((c) => namesMonth(c.textContent, params.targetMonth)) || null;
      },
      { timeout: 5000 }
    );
    if (!cell) {
      throw new AppError(
        `${ERR.MONTH_FAILED} ` +
          describeMonthPanel(currentMonthPanel(opened), `year ${shown}, no cell for month ${params.targetMonth}`)
      );
    }

    fullClick(cell);
    await wait(1000);
    return true;
  }

  /* --- Latest Reports panel ------------------------------------------ *
   *
   * The panel lists PREVIOUS reports, each with its own Download link. So
   * "is the word Download on the page" is not a readiness test — it is true
   * the instant the panel opens, against a stale row. Everything below exists
   * to identify the row our own Export click created.
   */

  /** The container that holds the report rows, if we can find it. */
  const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

  const FILE_EXT_RE = /\.(?:xlsx|xls|csv|zip)\b/i;
  /** A row's label ends with the extension, e.g. "…-04/08/2026.csv". */
  const NAME_END_RE = /\.(?:xlsx|xls|csv|zip)$/i;

  function countFiles(text) {
    const hits = String(text || '').match(/\.(?:xlsx|xls|csv|zip)\b/gi);
    return hits ? hits.length : 0;
  }

  /**
   * Turn a panel's DISPLAY name into the filename Shopee actually serves.
   *
   * The panel shows "Shop GMV MAX-Detail-Data-29/07/2026-04/08/2026.csv" but
   * the delivered file is "Shop+GMV+MAX-Detail-Data-29_07_2026-04_08_2026.csv":
   * slashes become underscores and spaces become plus signs.
   */
  function normalizeShopeeName(display) {
    return sanitizeFilename(
      String(display || '')
        .replace(/\//g, '_')
        .replace(/\s+/g, '+')
    );
  }

  function findReportsPanel() {
    const heads = queryText(/^Latest Reports$/i);
    for (const head of heads) {
      let node = head;
      for (let up = 0; up < 8 && node; up++) {
        node = node.parentElement;
        if (node && FILE_EXT_RE.test(node.innerText || '')) return node;
      }
    }
    return null;
  }

  /**
   * The Download control for one row.
   *
   * Must be an exact "Download" match. A row that has already been fetched
   * shows the STATUS TEXT "Downloaded" instead of a button, and the panel's
   * own notice reads "Here are the reports you have not downloaded" — a loose
   * /download/i test matches both and is why the old build clicked the wrong
   * row.
   */
  function findDownloadControl(root) {
    const candidates = $$('button, a, span, div', root).filter(
      (el) => isVisible(el) && /^download$/i.test(squash(el.textContent))
    );
    const innermost = candidates.filter(
      (el) => !candidates.some((o) => o !== el && el.contains(o))
    );
    return innermost[0] || null;
  }

  /**
   * Read the Latest Reports rows as {name, button}. Rows are anchored on the
   * filename, which is the only stable identity Shopee gives us — position is
   * not enough, because already-downloaded rows lose their button.
   */
  function readReportRows() {
    const panel = findReportsPanel();
    if (!panel) return [];

    const nameEls = $$('*', panel).filter((el) => {
      const text = squash(el.textContent);
      // The label IS the filename, so anchor on the extension at the end —
      // a substring match would truncate names containing "/" to "2026.csv".
      if (!text || text.length > 150 || !NAME_END_RE.test(text)) return false;
      // innermost element holding the filename
      return !Array.from(el.children).some((child) =>
        FILE_EXT_RE.test(squash(child.textContent))
      );
    });

    return nameEls.map((nameEl) => {
      const name = squash(nameEl.textContent);
      let row = nameEl;
      let button = null;
      for (let up = 0; up < 6; up++) {
        const parent = row.parentElement;
        if (!parent || parent === panel) break;
        // Stop at the row boundary. Climbing into the row LIST would happily
        // return the next row's Download button for a report that is still
        // generating — which is how the wrong file gets downloaded.
        if (countFiles(parent.innerText) > 1) break;
        row = parent;
        button = findDownloadControl(row);
        if (button) break;
      }
      return { name, row, button };
    });
  }

  function countNames(rows) {
    const counts = new Map();
    for (const r of rows) counts.set(r.name, (counts.get(r.name) || 0) + 1);
    return counts;
  }

  /** Rows present now that were not present before, newest first. */
  function newRows(before, after) {
    const had = countNames(before);
    const seen = new Map();
    const fresh = [];
    for (const row of after) {
      const n = (seen.get(row.name) || 0) + 1;
      seen.set(row.name, n);
      if (n > (had.get(row.name) || 0)) fresh.push(row);
    }
    return fresh;
  }

  // Shopee rejects a second export inside its cooldown window with a toast.
  const COOLDOWN_RE =
    /(please wait|try again|too frequent|too often|once (a|per) minute|1 minute|60 ?s|rate limit|slow down)/i;

  function cooldownToast() {
    const text = (document.body && document.body.innerText) || '';
    const hit = text.match(COOLDOWN_RE);
    return hit ? squash(hit[0]) : '';
  }

  async function clickExportBI() {
    const btn = await waitFor(() => $$vis('button.export')[0], {
      timeout: 15000
    });
    if (!btn) throw new AppError(ERR.NO_EXPORT_BUTTON);
    fullClick(btn);
    return true;
  }

  /**
   * Wait for a report row that did not exist before, and that offers a
   * Download button (i.e. has finished generating).
   */
  async function awaitNewReportRow(before, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    // If the panel was closed when we snapshotted, every row looks new. In
    // that case trust only the TOP row — Shopee lists newest first, and
    // "first row that has a button" would happily pick an older report while
    // ours is still generating.
    const haveBaseline = before.length > 0;
    let announced = '';

    while (Date.now() < deadline) {
      checkCancel();

      const toast = cooldownToast();
      if (toast) return { rateLimited: true, toast };

      const rows = readReportRows();
      if (rows.length) {
        const candidates = haveBaseline ? newRows(before, rows) : rows.slice(0, 1);
        const ready = candidates.find((r) => r.button);
        if (ready) {
          report(`${label}: ${ready.name} is ready.`);
          return { row: ready };
        }
        const pending = candidates[0];
        if (pending && pending.name !== announced) {
          announced = pending.name;
          report(`${label}: ${pending.name} is still generating…`);
        }
      }
      await wait(2000);
    }
    return {};
  }

  /* ================================================================== *
   * File capture
   * ================================================================== */
  /** Drop control characters without embedding any in this source file. */
  function stripControlChars(s) {
    let out = '';
    for (const ch of s) {
      const code = ch.charCodeAt(0);
      if (code >= 32 && code !== 127) out += ch;
    }
    return out;
  }

  /**
   * The one filename rule, shared with the worker and the offscreen writer.
   *
   * This used to be its own copy. Three copies is three chances to drift, and
   * a name sanitised one way here and another way at the disk boundary is a
   * file named differently from the one reported. lib/safe-name.js is loaded
   * ahead of this script by the manifest.
   */
  function sanitizeFilename(name) {
    return self.SRD_safeFileName(name);
  }

  function extFromMime(mime, dataUrl) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('spreadsheetml') || m.includes('excel')) return 'xlsx';
    if (m.includes('csv')) return 'csv';
    // Fallback per spec: PK magic bytes => xlsx (zip container), else csv.
    try {
      const b64 = String(dataUrl || '').split(',')[1] || '';
      const head = atob(b64.slice(0, 8));
      if (head.startsWith('PK')) return 'xlsx';
    } catch (_) {
      /* ignore */
    }
    return 'csv';
  }

  function filenameFromDisposition(disposition) {
    if (!disposition) return '';
    // filename*=UTF-8''... wins over filename="..."
    const star = /filename\*\s*=\s*([^;]+)/i.exec(disposition);
    if (star) {
      let v = star[1].trim();
      const parts = v.split("''");
      v = parts.length > 1 ? parts[1] : v;
      try {
        // Decode %XX only. '+' is a literal in Shopee's GMV Max filenames.
        return decodeURIComponent(v.replace(/^"|"$/g, ''));
      } catch (_) {
        return v.replace(/^"|"$/g, '');
      }
    }
    const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(disposition);
    if (plain) {
      const v = (plain[2] != null ? plain[2] : plain[1]).trim();
      try {
        return decodeURIComponent(v);
      } catch (_) {
        return v;
      }
    }
    return '';
  }

  function blobFilename(blobCapture, fallbackBase) {
    // The blob carries no name; the anchor Shopee clicks does.
    const byUrl = captures.anchors
      .filter((a) => a.url === blobCapture.url && a.filename)
      .pop();
    if (byUrl) return sanitizeFilename(byUrl.filename);
    const anyAnchor = captures.anchors.filter((a) => a.filename).pop();
    if (anyAnchor) return sanitizeFilename(anyAnchor.filename);
    return `${fallbackBase}.${extFromMime(blobCapture.mime, blobCapture.dataUrl)}`;
  }

  async function saveDataUrl(dataUrl, filename) {
    const res = await bg({
      type: 'saveFile',
      dataUrl,
      filename: sanitizeFilename(filename)
    });
    if (!res || !res.ok) {
      throw new AppError(
        (res && res.error) || 'Chrome refused to save the downloaded file.'
      );
    }
    return res.filename;
  }

  // Shopee's direct_download endpoint answers with a placeholder name rather
  // than the report's own. Anything matching this is not a real filename.
  // Chrome appends " (2)" when uniquifying, so that variant is generic too.
  const GENERIC_NAME_RE =
    /^(download|attachment|file|export|report)(\s*\(\d+\))?\.(?:xlsx|xls|csv|zip)$/i;

  /** Fetch a Shopee URL with the user's session cookies and save the bytes. */
  async function saveFromUrl(rawUrl, fallbackBase, preferredName) {
    const url = rawUrl.startsWith('/')
      ? `https://seller.shopee.com.my${rawUrl}`
      : rawUrl;
    report('Fetching report file…');
    let res;
    try {
      res = await fetch(url, { credentials: 'include' });
    } catch (e) {
      throw new AppError(`Network error: ${e && e.message ? e.message : e}`);
    }
    if (!res.ok) {
      throw new AppError(
        `Network error: Shopee returned HTTP ${res.status} for the report file.`
      );
    }
    const blob = await res.blob();
    if (!blob || blob.size === 0) {
      throw new AppError(ERR.NO_BLOB);
    }
    const dataUrl = await blobToDataUrl(blob);
    // Name priority. Shopee's direct_download endpoint answers with a
    // placeholder Content-Disposition ("download.csv"), so a name we read off
    // the report list beats it, and the export's own fallback beats the
    // placeholder too. "download.csv" must never reach disk.
    const served = sanitizeFilename(
      filenameFromDisposition(res.headers.get('content-disposition'))
    );
    const fromUrl = sanitizeFilename(
      decodeURIComponent(url.split('?')[0].split('/').pop() || '')
    );

    let name = '';
    if (preferredName) name = preferredName;
    else if (served && !GENERIC_NAME_RE.test(served)) name = served;
    else if (/\.(csv|xlsx|xls|zip)$/i.test(fromUrl) && !GENERIC_NAME_RE.test(fromUrl)) {
      name = fromUrl;
    } else name = `${fallbackBase}.${extFromMime(blob.type, dataUrl)}`;

    return saveDataUrl(dataUrl, name);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new AppError(ERR.NO_BLOB));
      reader.readAsDataURL(blob);
    });
  }

  /**
   * Save whatever the interceptor already caught, without asking the page again.
   *
   * Every route here writes the file through downloads.download() with the full
   * path attached, which is the only placement Chrome does not put to a vote
   * among the installed extensions. Returns null when nothing has arrived yet.
   */
  async function saveFromCaptures(o) {
    const api = captures.apis
      .filter((a) => a.json && a.json.data && a.json.data.download_url)
      .pop();
    if (api) {
      return {
        filename: await saveFromUrl(
          api.json.data.download_url,
          o.fallbackBase,
          o.preferredName
        ),
        via: 'api'
      };
    }

    const blob = captures.blobs[captures.blobs.length - 1];
    if (blob && blob.dataUrl) {
      const name = blobFilename(blob, o.fallbackBase) || o.preferredName;
      return { filename: await saveDataUrl(blob.dataUrl, name), via: 'blob' };
    }

    const link = captures.links[captures.links.length - 1];
    if (link && link.url) {
      return {
        filename: await saveFromUrl(link.url, o.fallbackBase, o.preferredName),
        via: 'link'
      };
    }

    return null;
  }

  /**
   * Trigger a download and capture the file, whichever way Shopee delivers it.
   *
   *   1. Shopee's own browser download  -> the background rewrites its path
   *      into the dated folder (no duplicate file, original name preserved).
   *   2. get_download_url API response  -> fetch it with cookies.
   *   3. Intercepted blob               -> save its bytes ourselves.
   *
   * The interceptor is always live (document_start, MAIN world), so the blob
   * is captured whether or not we get here first.
   */
  async function triggerAndCapture(trigger, opts) {
    const o = opts || {};
    clearCaptures();
    await bg({ type: 'armDownload' });

    await trigger();
    await wait(o.settleMs == null ? 5000 : o.settleMs);

    const extraRounds = o.extraRounds == null ? 8 : o.extraRounds;
    let chromeTookIt = false;

    for (let i = 0; i <= extraRounds; i++) {
      checkCancel();

      // CAPTURED BYTES FIRST.
      //
      // This used to ask the background whether Chrome had started its own
      // download, and return the moment it had. That was right while the
      // background rewrote the download's path. It is wrong now: a file Chrome
      // has taken is a file we cannot place, and the whole point of this
      // release is that we place every file ourselves.
      const saved = await saveFromCaptures(o);
      if (saved) return saved;

      const watch = await bg({ type: 'checkDownload' });
      if (watch && watch.captured && !chromeTookIt) {
        chromeTookIt = true;
        // Keep waiting: the blob usually arrives a beat after the download
        // starts, and having both is fine — the stray gets reported.
        report('Chrome started its own download — waiting for the file itself…');
      }

      if (i < extraRounds) {
        report(`Waiting for the file… ${(i + 1) * 2}s`);
        await wait(2000);
      }
    }

    // Nothing captured in the whole window. If Chrome took it, say so in the
    // terms the background can turn into a useful message.
    if (chromeTookIt) {
      const watch = await bg({ type: 'checkDownload' });
      return { filename: (watch && watch.filename) || o.preferredName || '', via: 'browser' };
    }

    throw new AppError(ERR.NO_BLOB);
  }

  /**
   * Wait for the row created by an Export click and download it.
   *
   * Never clicks "the first Download in the panel" — the newest row may show
   * the status text "Downloaded" and have no button at all, in which case the
   * first button belongs to an older, unrelated report.
   *
   * `retryable` is a leftover from the single-tab mode that could click Export
   * again; nothing sets it now, so a rate-limit or a no-show throws.
   */
  async function collectBIReport(before, fallbackBase, retryable) {
    const outcome = await awaitNewReportRow(before, 300000, 'Latest Reports');

    if (outcome.rateLimited) {
      report(`Shopee is rate-limiting exports ("${outcome.toast}") — waiting 60s…`);
      await wait(60000);
      if (retryable) return null;
      throw new AppError(ERR.NO_NEW_REPORT);
    }
    if (!outcome.row) {
      if (retryable) return null;
      throw new AppError(ERR.NO_NEW_REPORT);
    }

    const expected = outcome.row.name;
    // Re-resolve the button: the panel re-renders while it generates.
    const target = await waitFor(
      () => {
        const row = readReportRows().find((r) => r.name === expected && r.button);
        return row ? row.button : null;
      },
      { timeout: 30000 }
    );
    if (!target) throw new AppError(ERR.DOWNLOAD_TIMEOUT);

    const wanted = normalizeShopeeName(expected);
    expectName(wanted);
    const result = await triggerAndCapture(async () => fullClick(target), {
      settleMs: 5000,
      preferredName: wanted,
      fallbackBase: wanted.replace(/\.[^.]+$/, '') || fallbackBase
    });

    // Shopee named the row; anything else means we grabbed the wrong file.
    if (result.filename && wanted && normalizeShopeeName(result.filename) !== wanted) {
      throw new AppError(
        `Downloaded "${result.filename}" but Shopee's new report was "${expected}". ${ERR.STALE_REPORT}`
      );
    }
    return result;
  }

  /* ================================================================== *
   * Shopee Ads (Exports 6-7)
   * ================================================================== */
  async function openAdsExportDropdown() {
    report('Opening the Export Data menu…');
    const btn = await waitFor(
      () =>
        $$vis('div.eds-dropdown.export button, div.export-button button')[0] ||
        null,
      { timeout: 15000 }
    );
    if (!btn) throw new AppError(ERR.NO_EXPORT_BUTTON);
    fullClick(btn);
    await wait(2000); // dropdown animation
    return btn;
  }

  async function clickAdsDropdownItem(matcher, humanLabel, trigger) {
    report(`Choosing "${humanLabel}"…`);

    const item = await waitFor(
      () => {
        const primary = $$vis('li.eds-dropdown-item').filter((li) =>
          matcher.test((li.textContent || '').trim())
        );
        if (primary.length) return primary[0];

        const fallback = $$vis(
          '[class*="dropdown-item"], [class*="menu-item"], [role="option"], [role="menuitem"], li'
        ).filter((el) => {
          if (el === trigger || el.contains(trigger)) return false;
          const text = (el.textContent || '').trim();
          return text && text.length < 120 && matcher.test(text);
        });
        // Innermost match wins, so we don't click a wrapping <ul>.
        const innermost = fallback.filter(
          (el) => !fallback.some((o) => o !== el && el.contains(o))
        );
        return innermost[0] || null;
      },
      { timeout: 10000 }
    );

    if (!item) {
      throw new AppError(
        `Could not find the "${humanLabel}" option in the Export menu. Shopee's UI may have changed.`
      );
    }
    fullClick(item);
    await wait(3000); // let the dropdown settle
    return true;
  }

  async function confirmModal() {
    report('Confirming the export…');
    const btn = await waitFor(
      () => {
        const buttons = $$vis('button').filter((b) =>
          /^confirm$/i.test((b.textContent || '').trim())
        );
        if (buttons.length) return buttons[0];
        const loose = $$vis('button').filter((b) =>
          /confirm/i.test((b.textContent || '').trim())
        );
        return loose[0] || null;
      },
      { timeout: 15000 }
    );
    if (!btn) throw new AppError(ERR.NO_CONFIRM);
    fullClick(btn);
    await wait(5000); // report generation starts
    return true;
  }

  function getCookie(name) {
    const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(
      document.cookie || ''
    );
    return match ? match[1] : '';
  }

  function apiUrl(path) {
    const spc = getCookie('SPC_CDS');
    const params = new URLSearchParams();
    if (spc) params.set('SPC_CDS', spc);
    params.set('SPC_CDS_VER', '2');
    return `https://seller.shopee.com.my${path}?${params.toString()}`;
  }

  function reportList(json) {
    if (!json) return [];
    const d = json.data;
    if (Array.isArray(d)) return d;
    if (d && Array.isArray(d.list)) return d.list;
    if (d && Array.isArray(d.result)) return d.result;
    if (d && Array.isArray(d.data)) return d.data;
    if (Array.isArray(json.list)) return json.list;
    return [];
  }

  function isReady(entry) {
    const status = String(entry.status == null ? '' : entry.status).toLowerCase();
    if (status === 'success') return true;
    if (entry.download_url) return true;
    return false;
  }

  const NAME_KEYS = [
    'file_name', 'filename', 'fileName',
    'report_name', 'reportName', 'name', 'export_file_name'
  ];

  /** Shopee's field name for the report title is undocumented — try them all. */
  function entryName(entry) {
    for (const key of NAME_KEYS) {
      if (entry && entry[key]) return String(entry[key]);
    }
    return '';
  }

  /**
   * The GMV Max report is generated server-side, so poll the export-job list
   * until it reports success.
   *
   * Matching cannot depend on the entry carrying a name — the live API returns
   * entries whose name field we cannot rely on. Prefer a GMV-looking name when
   * one is there, otherwise take the newest ready job, which is the one the
   * Confirm click just created.
   */
  async function pollGmvMax(knownIds) {
    const listUrl = apiUrl('/api/pas/v1/report/export_job/list_homepage_result/');
    const seenBefore = knownIds instanceof Set ? knownIds : new Set();

    for (let i = 0; i < 120; i++) {
      // 120 x 5s = 10 minutes
      checkCancel();
      if (i % 4 === 0) {
        report(`Waiting for the GMV Max report… ${i * 5}s`);
      }

      let json = null;
      try {
        const res = await fetch(listUrl, { credentials: 'include' });
        if (res.ok) json = await res.json();
      } catch (_) {
        json = null; // transient — keep polling
      }

      if (json) {
        const ready = reportList(json).filter(isReady);

        // 1. an entry that names itself as GMV
        const named = ready.find((r) => /gmv/i.test(entryName(r)));
        if (named) {
          report('GMV Max report ready — fetching download link…');
          return named;
        }

        // 2. a job that did not exist before we clicked Confirm
        const fresh = ready.find((r) => {
          const id = r.export_id != null ? r.export_id : r.id;
          return id != null && !seenBefore.has(String(id));
        });
        if (fresh) {
          report('New export job finished — fetching download link…');
          return fresh;
        }
      }

      await wait(5000);
    }

    throw new AppError(ERR.NO_GMV);
  }

  /** Job ids present before we asked for a new export. */
  async function snapshotExportJobs() {
    const ids = new Set();
    try {
      const res = await fetch(
        apiUrl('/api/pas/v1/report/export_job/list_homepage_result/'),
        { credentials: 'include' }
      );
      if (res.ok) {
        for (const r of reportList(await res.json())) {
          const id = r.export_id != null ? r.export_id : r.id;
          if (id != null) ids.add(String(id));
        }
      }
    } catch (_) {
      /* best effort — matching falls back to the name */
    }
    return ids;
  }

  /**
   * The report's name, tried in the order we actually trust.
   *
   * The Latest Reports panel is first because it is the one place the name is
   * guaranteed to be shown; the list API's field name is not documented and
   * has already burned us once (an unset "file_name" left files called
   * download.csv).
   */
  function gmvReportName(before, entry) {
    const rows = readReportRows();
    const fresh = before && before.length ? newRows(before, rows) : rows;
    const panelRow = fresh.find((r) => /gmv/i.test(r.name));
    if (panelRow) return normalizeShopeeName(panelRow.name);

    const fromEntry = entryName(entry);
    return fromEntry ? normalizeShopeeName(fromEntry) : '';
  }

  async function downloadGmvMax(before, fallbackBase) {
    // Publish the name up front: Shopee may fire its own download while we are
    // still polling, and a name known late is a name known too late.
    const early = gmvReportName(before, null);
    if (early) expectName(early);

    const entry = await pollGmvMax(pendingJobIds);
    const exportId = entry.export_id != null ? entry.export_id : entry.id;

    let downloadUrl = entry.download_url || '';
    if (!downloadUrl) {
      const postUrl = apiUrl('/api/pas/v1/report/export_job/get_download_url/');
      let json;
      try {
        const res = await fetch(postUrl, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ export_id: exportId })
        });
        if (!res.ok) {
          throw new AppError(
            `Network error: Shopee returned HTTP ${res.status} for the GMV Max download link.`
          );
        }
        json = await res.json();
      } catch (e) {
        if (e instanceof AppError) throw e;
        throw new AppError(`Network error: ${e && e.message ? e.message : e}`);
      }
      downloadUrl = (json && json.data && json.data.download_url) || '';
    }

    if (!downloadUrl) throw new AppError(ERR.NO_GMV);

    const preferred = gmvReportName(before, entry);
    const base =
      preferred.replace(/\.[^.]+$/, '') ||
      fallbackBase ||
      'Shop+GMV+MAX-Detail-Data';
    if (preferred) {
      report(`GMV Max report: ${preferred}`);
      expectName(preferred);
    }
    return {
      filename: await saveFromUrl(downloadUrl, base, preferred),
      via: 'api'
    };
  }

  /**
   * Same panel, same rule as BI: download the row this export created, matched
   * by name. `before` is captured by the caller, prior to opening the dropdown.
   */
  async function downloadAdsOverall(before, fallbackBase) {
    const outcome = await awaitNewReportRow(before, 360000, 'Latest Reports');
    if (outcome.rateLimited) {
      throw new AppError(
        `Shopee is rate-limiting exports ("${outcome.toast}"). Wait a minute and re-run this export.`
      );
    }
    if (!outcome.row) throw new AppError(ERR.DOWNLOAD_TIMEOUT);

    const expected = outcome.row.name;
    const target = await waitFor(
      () => {
        const row = readReportRows().find((r) => r.name === expected && r.button);
        return row ? row.button : null;
      },
      { timeout: 30000 }
    );
    if (!target) throw new AppError(ERR.DOWNLOAD_TIMEOUT);

    const wanted = normalizeShopeeName(expected);
    expectName(wanted);
    const result = await triggerAndCapture(async () => fullClick(target), {
      settleMs: 5000,
      preferredName: wanted,
      fallbackBase: wanted.replace(/\.[^.]+$/, '') || fallbackBase
    });
    if (
      result.filename &&
      wanted &&
      normalizeShopeeName(result.filename) !== wanted
    ) {
      throw new AppError(
        `Downloaded "${result.filename}" but Shopee's new report was "${expected}". ${ERR.STALE_REPORT}`
      );
    }
    return result;
  }

  /* ================================================================== *
   * Orders page — kind: 'order'
   *
   * Read off the live page on 2026-08-11:
   *   - /portal/sale/order opens on the "All" tab already
   *   - Export opens a modal headed "Export All Orders"
   *   - the Date Range box is a DIV, not an input — it cannot be typed into,
   *     so the range has to be set by clicking calendar cells
   *   - the picker is the same EDS component the By Week calendar drives
   *   - Shopee refuses a range wider than 60 days
   *   - the finished file lands in My Reports as Order.all.<from>_<to>.xlsx
   * ================================================================== */
  const MONTH_NAMES = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  const ORDER_ERR = {
    NO_EXPORT:
      "Could not find the Export button on the Orders page. Shopee's UI may have changed.",
    NO_MODAL:
      "The 'Export All Orders' window did not open. Shopee's UI may have changed.",
    NO_CALENDAR: 'Could not open the date range calendar on the Orders page.',
    NO_REPORT_ROW: 'Could not find the finished orders report in My Reports.',
    NO_DOWNLOAD_BUTTON:
      "Found the orders report but not its Download button. Shopee's UI may have changed."
  };

  /**
   * The modal, found by its heading rather than a class that may change.
   *
   * Deliberately NOT $$vis. Measured on the live page 2026-08-11 with the
   * modal plainly open on screen:
   *   .eds-modal        height 0   — a positioning shell, nothing more
   *   .eds-modal__box   opacity 0  — its enter-animation class was still on
   *   .eds-modal__content          — laid out, opaque, holds the title
   * isVisible rejects the first two, so looking for them found no modal at all
   * and v1.11.0 failed every Orders export with "the window did not open".
   * Animations are also throttled in background tabs, which is exactly where
   * Fast n Furious runs, so opacity is not something to depend on here.
   */
  function orderModal() {
    const nodes = $$('.eds-modal__content, .eds-modal__box, [role="dialog"]');
    return (
      nodes.find(
        (n) =>
          /Export All Orders/i.test(n.innerText || '') &&
          n.getBoundingClientRect().width > 0
      ) || null
    );
  }

  /** The Date Range box. Displays text; it is not an input. Scoped to the
   *  modal so the order list's own filters can never be picked up instead. */
  function orderRangeBox() {
    return $$vis('.eds-date-picker__input', orderModal() || document)[0] || null;
  }

  function orderRangeValue() {
    const box = orderRangeBox();
    return box ? squash(box.innerText) : '';
  }

  /** { month: 0-11, year } for one calendar panel, read from its header. */
  function panelMonth(panel) {
    const header = panel.querySelector('.eds-picker-header');
    const text = squash(header ? header.innerText : '');
    const month = MONTH_NAMES.findIndex((name) => new RegExp(name, 'i').test(text));
    const year = (text.match(/(20\d{2})/) || [])[1];
    if (month < 0 || !year) return null;
    return { month, year: Number(year) };
  }

  function orderPanels() {
    return $$vis('.eds-date-picker-panel__date');
  }

  /** An arrow Shopee has greyed out. Clicking it does nothing at all, so a
   *  loop that keeps pressing it just spins until it gives up. */
  const ARROW_DISABLED = /(^|\s)dis(\s|$)/;

  /**
   * Find the panel showing a month, moving the calendar if it is not on show.
   *
   * The two panels hold INDEPENDENT months — after picking 12 June they read
   * June and August, not June and July — and each arrow is greyed out whenever
   * it would carry its panel across the other. So there is no one panel that
   * can always be walked: this tries the left, then the right, and re-checks
   * both after every press. Assuming the right panel could walk backwards is
   * what left v1.11.0 unable to select the previous 30-day block at all.
   */
  async function panelForMonth(target) {
    const want = target.getFullYear() * 12 + target.getMonth();
    const showing = () =>
      orderPanels().find((p) => {
        const at = panelMonth(p);
        return at && at.year * 12 + at.month === want;
      }) || null;

    for (let attempt = 0; attempt < 30; attempt++) {
      checkCancel();
      const hit = showing();
      if (hit) return hit;

      const panels = orderPanels();
      if (!panels.length) throw new AppError(ORDER_ERR.NO_CALENDAR);

      let moved = false;
      for (const panel of [panels[0], panels[panels.length - 1]]) {
        const at = panelMonth(panel);
        if (!at) continue;
        const have = at.year * 12 + at.month;
        if (have === want) return panel;
        const arrow = panel.querySelector(
          have > want ? '.eds-picker-header__prev' : '.eds-picker-header__next'
        );
        if (!arrow || ARROW_DISABLED.test(arrow.className)) continue;
        fullClick(arrow);
        moved = true;
        break;
      }
      if (!moved) break;
      await wait(300);
    }

    const name = `${MONTH_NAMES[target.getMonth()]} ${target.getFullYear()}`;
    throw new AppError(
      `Could not reach ${name} in the Orders calendar. Export it manually and re-run.`
    );
  }

  /** Click a day inside one panel. Panels only ever list their own month. */
  async function clickDayCell(panel, day) {
    const cell = $$('.eds-date-table__cell', panel)
      .filter(isVisible)
      .find(
        (c) => squash(c.innerText) === String(day) && !/disabled/.test(c.className)
      );
    if (!cell) {
      throw new AppError(
        `Day ${day} is not selectable in the Orders calendar. The range may be ` +
          'wider than the 60 days Shopee allows.'
      );
    }
    fullClick(cell);
    await wait(400);
  }

  /**
   * Set the range, then read the box back.
   *
   * The read-back is the whole safety net. A mis-clicked cell would otherwise
   * export a range nobody asked for, under a filename that looks entirely
   * plausible — and nothing downstream would ever question it.
   */
  async function setOrderRange(params) {
    const from = new Date(params.orderFrom);
    const to = new Date(params.orderTo);

    report('Opening the date range…');
    const box = await waitFor(() => orderRangeBox(), { timeout: 10000 });
    if (!box) throw new AppError(ORDER_ERR.NO_CALENDAR);

    // The box itself ignores clicks — the focusable .eds-selector inside it is
    // what opens the picker. Clicking the wrapper leaves the popper at
    // display:none and every later step then finds no calendar.
    const opener = box.querySelector('.eds-selector') || box;
    for (let attempt = 0; attempt < 3 && !orderPanels().length; attempt++) {
      fullClick(opener);
      await wait(900);
    }
    if (!orderPanels().length) throw new AppError(ORDER_ERR.NO_CALENDAR);

    report(`Picking ${params.orderRangeText}…`);
    const startPanel = await panelForMonth(from);
    await clickDayCell(startPanel, from.getDate());

    // Choosing a start moves the panels, so the end month is looked up fresh
    // rather than assumed to be sitting in the panel beside it.
    const endPanel = await panelForMonth(to);
    await clickDayCell(endPanel, to.getDate());
    await wait(600);

    // Shopee renders an en dash; normalise both sides before comparing.
    const flat = (s) => String(s).replace(/[–—-]/g, '-').replace(/\s+/g, '');
    const got = orderRangeValue();
    if (flat(got) !== flat(params.orderRangeText)) {
      throw new AppError(
        `The date range did not take: wanted ${params.orderRangeText}, the box ` +
          `reads "${got}". Nothing was exported.`
      );
    }
    report(`Range set to ${params.orderRangeText}.`);
  }

  /** Phase 1 — make sure the All tab is showing. */
  async function prepareOrderExport(params) {
    report('Waiting for the Orders page…');
    await wait(spaWait(params));

    const all = queryText(/^All$/i).filter(
      (el) => squash(el.textContent).length <= 4
    )[0];
    if (all) {
      fullClick(all);
      await wait(1500);
    }
    report('Orders page ready.');
    return { ok: true, prepared: true };
  }

  /**
   * The Orders page keeps its Latest Reports panel behind an "Export History"
   * button instead of showing it inline. That is the ONLY thing that differs
   * from the BI pages — once it is open, findReportsPanel/readReportRows/
   * newRows read it exactly as they read theirs.
   *
   * Closed and reopened rather than just opened, because the panel fetches its
   * contents when it opens; left open it would keep showing what was true
   * before the export was requested.
   */
  function exportHistoryButton() {
    return (
      $$vis('button').find((b) => /^export history$/i.test(squash(b.innerText))) ||
      null
    );
  }

  async function refreshOrderTray() {
    const history = exportHistoryButton();
    if (!history) return false;
    if (findReportsPanel()) {
      fullClick(history); // close
      await wait(600);
    }
    fullClick(history); // open, fetching fresh
    await waitFor(() => findReportsPanel(), { timeout: 8000 });
    return !!findReportsPanel();
  }

  /** Phase 2 — queue the export. Deliberately does not wait for the file. */
  async function triggerOrderExport(exportDef, params) {
    // Snapshot the panel first, exactly as the BI trigger does, so the row
    // this export creates can be told from the identically named ones already
    // sitting there. An Orders filename is built from its date range, so a
    // re-run on the same day produces the same name — counting is the only
    // thing that separates them.
    await refreshOrderTray();
    const before = readReportRows();
    report(`Latest Reports holds ${before.length} report(s) before this export.`);

    report('Opening Export…');
    const button = await waitFor(
      () => {
        const buttons = $$vis('button').filter(
          (b) => squash(b.innerText) === 'Export'
        );
        return (
          buttons.find((b) => /export-with-modal/.test(b.className)) ||
          buttons[0] ||
          null
        );
      },
      { timeout: 15000 }
    );
    if (!button) throw new AppError(ORDER_ERR.NO_EXPORT);
    fullClick(button);
    await wait(1200);

    if (!(await waitFor(() => orderModal(), { timeout: 10000 }))) {
      throw new AppError(ORDER_ERR.NO_MODAL);
    }

    await setOrderRange(params);

    report('Requesting the export…');
    const modal = orderModal();
    const submit = $$('button', modal)
      .filter(isVisible)
      .find(
        (b) =>
          squash(b.innerText) === 'Export' &&
          /eds-button--primary/.test(b.className)
      );
    if (!submit) throw new AppError(ORDER_ERR.NO_EXPORT);
    fullClick(submit);
    await wait(3000);

    // Shopee turns down an export it considers too soon with a toast, not an
    // error — the same behaviour that used to leave the BI exports quietly
    // downloading the previous report. Saying so beats a silent no-op, and
    // the before/after row count catches it either way.
    const toast = cooldownToast();
    if (toast) {
      report(`Shopee is rate-limiting exports ("${toast}") — waiting 60s…`);
      await wait(60000);
      pending = { before, key: exportDef.key };
      return {
        ok: true,
        triggered: true,
        rateLimited: true,
        toast,
        listedBefore: before.length
      };
    }

    // Carried to collect, same as the BI trigger does.
    pending = { before, key: params.key || 'order' };
    report('Export requested — Shopee is building it.');
    return { ok: true, triggered: true, listedBefore: before.length };
  }

  /**
   * Phase 3 for orders — wait for the row this export created, then download.
   *
   * The same shape as collectBIReport: wait for a row that was not in `before`,
   * wait for its Download control, click it through triggerAndCapture. The one
   * addition is reopening the tray between looks, because it does not repaint
   * itself the way the BI panel does.
   */
  async function collectOrderReport(before, params, exportDef) {
    const wanted = normalizeShopeeName(String(params.expectedName || ''));
    const started = Date.now();
    let deadline = started + 600000; // 10 min — Shopee builds these slowly
    let looks = 0;
    let reRequested = false;

    for (;;) {
      checkCancel();
      looks++;
      if (!(await refreshOrderTray())) {
        throw new AppError(
          "Could not open Export History on the Orders page. Shopee's UI may have changed."
        );
      }

      const rows = readReportRows();
      const fresh = newRows(before, rows).filter(
        (r) => !wanted || normalizeShopeeName(r.name) === wanted
      );
      const ready = fresh.find((r) => r.button);

      if (ready) {
        report(`Downloading ${ready.name}…`);
        expectName(normalizeShopeeName(ready.name));
        const result = await triggerAndCapture(async () => fullClick(ready.button), {
          settleMs: 5000,
          preferredName: normalizeShopeeName(ready.name),
          fallbackBase:
            normalizeShopeeName(ready.name).replace(/\.[^.]+$/, '') ||
            params.fallbackBase
        });
        return { ...result, looks, reRequested, listedBefore: before.length };
      }

      // Shopee lists an Orders export the moment it accepts it, as a row still
      // building. Nothing at all after two minutes means the request was
      // dropped (it does this, silently, to one that follows another too
      // closely), so ask once more rather than wait out the full ten minutes.
      if (!fresh.length && !reRequested && exportDef && Date.now() - started > 120000) {
        reRequested = true;
        report(`Shopee has not listed ${params.expectedName} — asking for it again…`);
        const again = await triggerOrderExport(exportDef, params);
        before = pending ? pending.before : before;
        pending = null;
        deadline = Date.now() + 600000;
        if (again && again.rateLimited) report('Shopee asked to wait; it was asked again after that.');
        continue;
      }

      if (fresh.length) {
        report(`Shopee is still building ${fresh[0].name}…`);
      } else {
        report(`Waiting for ${params.expectedName} (look ${looks})…`);
      }

      if (Date.now() > deadline) {
        throw new AppError(
          (reRequested
            ? `Asked Shopee twice and ${params.expectedName} never appeared as a new report. `
            : `Waited 10 minutes and ${params.expectedName} never appeared as a new report. `) +
            'Shopee may have turned the request down — nothing was ' +
            'downloaded, rather than hand back an older file of the same name.'
        );
      }
      await wait(10000);
    }
  }

  /* ================================================================== *
   * Export drivers
   * ================================================================== */

  /**
   * How long to let the SPA settle before touching it. 15s from a cold page
   * load; Fast n Furious preloads its tabs and has already waited, so it
   * passes a much shorter value.
   */
  function spaWait(params) {
    const ms = params && params.initialWaitMs;
    return typeof ms === 'number' && ms >= 0 ? ms : 15000;
  }
  /**
   * An export is three separable steps. The background runs each step across
   * ALL tabs before moving to the next, so that ten reports generate on
   * Shopee's side at the same time instead of one after another.
   *
   *   prepare  select the data period, wait for the table to load
   *   trigger  click Export Data (fast; the report then generates remotely)
   *   collect  wait for the finished row and download it
   *
   * `pending` carries the panel snapshot from trigger to collect, which is
   * safe because the tab never navigates between the two. The Orders exports
   * are the exception and are collected by the background, which navigates
   * their tab to My Reports first.
   */
  let pending = null;
  /** Export-job ids that existed before the GMV Max Confirm click. */
  let pendingJobIds = new Set();

  /** Phase 1 — get this tab showing the right data period. */
  async function prepareExport(exportDef, params) {
    // Orders have their own page to settle and their own idea of "ready",
    // but they go through the same three phases as everything else.
    if (exportDef.kind === 'order') return prepareOrderExport(params);

    report('Waiting for the page to render…');
    await wait(spaWait(params)); // spec: non-negotiable SPA wait

    if (exportDef.kind !== 'bi') {
      // The Ads exports have no period to choose — the dropdown item IS the
      // export, so there is nothing to prepare beyond the page being up.
      report('Ads page ready.');
      return { ok: true, prepared: true };
    }

    await openProductPerformanceTab();

    // Driven by the params, not by which report this is. Any row can need the
    // calendar now: on a pinned run Yesterday and Past 7 Days cannot use
    // Shopee's own buttons, because those are anchored to the real today.
    //
    // Both calendar flows deliberately skip selectPeriodBI — clicking the
    // period dropdown closes the picker.
    if (params.useCalendarMonth) {
      await selectSpecificMonth(params);
    } else if (params.useCalendarWeek) {
      await selectSpecificWeek(params);
    } else if (params.useCalendarDate) {
      await selectSpecificDate(params);
    } else if (params.presetLabel) {
      // A day the calendar refuses to offer, but one of Shopee's own buttons
      // does — currently only "Yesterday". See computeParams().
      await selectPeriodBI(params.presetLabel);
    } else if (exportDef.key === 'realtime') {
      const active = await waitFor(() => queryText(/Real[-\s]?Time/i)[0], {
        timeout: 5000
      });
      if (!active) await selectPeriodBI('Real-Time');
    } else {
      await selectPeriodBI(exportDef.label);
    }

    await wait(2000); // let the table reload for the new period
    report('Data period set.');
    return { ok: true, prepared: true };
  }

  /** Phase 2 — ask Shopee to build the report. Deliberately does not wait. */
  async function triggerExport(exportDef, params) {
    if (exportDef.kind === 'order') return triggerOrderExport(exportDef, params);

    // Snapshot the panel first, so the row this click creates can be told
    // apart from reports that were already listed.
    const before = readReportRows();

    if (exportDef.kind === 'bi') {
      report('Clicking Export Data…');
      await clickExportBI();
    } else {
      const trigger = await openAdsExportDropdown();
      if (exportDef.key === 'overall') {
        await clickAdsDropdownItem(/overall/i, 'Overall', trigger);
      } else {
        // Record the existing jobs first, so the one this click creates can be
        // recognised even if its entry carries no usable name.
        pendingJobIds = await snapshotExportJobs();
        await clickAdsDropdownItem(/gmv\s*max/i, 'GMV Max', trigger);
        await confirmModal();
      }
    }

    pending = { before, key: exportDef.key };
    await wait(3000); // let the request land before we switch away

    // Shopee can start its own download the moment the report is ready, which
    // may be before we come back to collect. Learn the name now if the panel
    // already shows the new row, so that download is not left as download.csv.
    const fresh = newRows(before, readReportRows())[0];
    if (fresh) expectName(normalizeShopeeName(fresh.name));

    report('Export requested — generating.');
    return { ok: true, triggered: true };
  }

  /** Phase 3 — collect the finished report. */
  async function collectExport(exportDef, params) {
    const before = pending && pending.key === exportDef.key ? pending.before : [];
    pending = null;

    if (exportDef.kind === 'order') {
      return collectOrderReport(before, params, exportDef);
    }
    if (exportDef.key === 'gmv_max') {
      return downloadGmvMax(before, params.fallbackBase);
    }
    if (exportDef.kind === 'ads') {
      return downloadAdsOverall(before, params.fallbackBase);
    }
    return collectBIReport(before, params.fallbackBase);
  }

  /* ================================================================== *
   * Campaign calendar
   *
   * Shopee's Open Platform API has no campaign calendar, so this reads the
   * one Seller Centre's own campaign page reads: the same two same-origin JSON
   * calls, on the seller's own session. Shapes and parameters were taken off
   * the live page on 21 Oct 2026; lib/campaigns.js flattens and strips them.
   *
   * Read-only. It never opens a campaign's Nominate page — that is where
   * products are actually joined, and joining is the seller's decision.
   * ================================================================== */
  function sellerApi(method, url, body) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open(method, url);
      if (body) x.setRequestHeader('content-type', 'application/json');
      x.onload = () => {
        if (x.status !== 200) return reject(new Error(`${url} answered HTTP ${x.status}`));
        try {
          const json = JSON.parse(x.responseText);
          if (json && json.code && json.code !== 0) {
            return reject(new Error(json.msg || json.message || `code ${json.code}`));
          }
          resolve(json);
        } catch (e) {
          reject(new Error(`${url} did not answer JSON`));
        }
      };
      x.onerror = () => reject(new Error(`${url} could not be reached`));
      x.send(body ? JSON.stringify(body) : null);
    });
  }

  /**
   * A POST made by the page itself (interceptor.js), so Seller Centre signs it.
   * The nomination endpoints refuse an unsigned request with HTTP 403.
   */
  function pageApi(url, body) {
    return new Promise((resolve, reject) => {
      const id = `p${Date.now()}${Math.random().toString(36).slice(2)}`;
      const timer = setTimeout(() => {
        pageApiWaiting.delete(id);
        reject(new Error(`${url.split('?')[0]} did not answer`));
      }, 30000);
      pageApiWaiting.set(id, (d) => {
        clearTimeout(timer);
        const path = url.split('?')[0];
        if (d.status !== 200) return reject(new Error(d.error || `${path} answered HTTP ${d.status}`));
        let json;
        try {
          json = JSON.parse(d.text);
        } catch (_) {
          return reject(new Error(`${path} did not answer JSON`));
        }
        if (json && json.code && json.code !== 0) {
          const err = new Error(json.msg || json.message || `code ${json.code}`);
          err.code = json.code;
          return reject(err);
        }
        resolve(json);
      });
      window.postMessage({ [TAG]: true, kind: 'pageApiRequest', id, url, body }, window.location.origin);
    });
  }

  /**
   * What is nominated into each joined session and whether it is approved.
   * Read-only, through the page's own signed fetch like every Nominated read.
   * Never stops the campaign list it follows.
   */
  async function readNominations(campaigns) {
    const nominations = [];
    let nominationErrors = 0;
    const N = self.SRD_Nominations;
    if (!N || typeof document === 'undefined') return { nominations, nominationErrors };
    const cds = (document.cookie.match(/(?:^|; )SPC_CDS=([^;]+)/) || [])[1];
    const at = (path) => (cds ? `${path}?SPC_CDS=${encodeURIComponent(cds)}&SPC_CDS_VER=2` : path);
    const now = Date.now() / 1000;
    for (const c of campaigns) {
      for (const s of c.sessions || []) {
        const st = s.statistics || {};
        const joined = Number(st.nominated_count || 0) + Number(st.approved_count || 0) + Number(st.rejected_count || 0) > 0;
        if (!joined || Number(s.session_end_time || 0) < now) continue;
        try {
          const rows = [];
          for (let page = 1; page <= 50; page++) {
            const res = await pageApi(at('/api/mkt/cmt/nominated/nominated_entity_list'), N.nominatedListBody({ sessionId: s.session_id }, page));
            rows.push(...N.nominationRows(res && res.data));
            if (N.nominatedEntities(res && res.data).length < 10) break;
            await sleep(200);
          }
          nominations.push({ sessionId: String(s.session_id), rows });
        } catch (_) {
          nominationErrors += 1;
        }
        await sleep(200);
      }
    }
    return { nominations, nominationErrors };
  }

  /* ---------------------------------------------------------------- *
   * Find creators (ProfitLens): KOL Marketplace and the Conversion
   * Report, read with the session cookie. Read-only — nothing here
   * invites, collaborates or sends a sample.
   * ---------------------------------------------------------------- */
  const gap = (ms) => new Promise((r) => setTimeout(r, ms));

  async function signedInShop() {
    try {
      const shop = (await sellerApi('GET', '/api/selleraccount/shop_info/')).data;
      return shop && shop.shop_id ? String(shop.shop_id) : null;
    } catch (_) {
      return null;
    }
  }

  async function readKolCreators(request) {
    const C = self.SRD_Creators;
    const shopId = await signedInShop();
    if (!shopId) return { ok: false, error: ERR.NOT_LOGGED_IN };
    const rows = [];
    const pages = Math.min(C.KOL_MAX_PAGES, Math.max(1, Number(request && request.pages) || C.KOL_MAX_PAGES));
    let total = null;
    for (let i = 0; i < pages; i++) {
      if (i) await gap(C.GAP_MS);
      let res;
      try {
        res = await sellerApi('POST', '/api/v3/affiliateplatform/creator/list', C.kolBody(request, i * C.KOL_PAGE));
      } catch (e) {
        if (rows.length) break;
        return { ok: false, error: `Shopee's KOL Marketplace refused: ${(e && e.message) || e}` };
      }
      const data = (res && res.data) || {};
      total = data.total_count != null ? data.total_count : total;
      rows.push(...(data.list || []));
      if (!data.has_more) break;
    }
    return { ok: true, shopId, rows, total };
  }

  async function readAffiliateConversions(request) {
    const C = self.SRD_Creators;
    const shopId = await signedInShop();
    if (!shopId) return { ok: false, error: ERR.NOT_LOGGED_IN };
    const w = C.conversionWindow(Math.min(90, Math.max(1, Number(request && request.days) || 60)));
    const rows = [];
    for (let page = 1; page <= C.CONVERSION_MAX_PAGES; page++) {
      if (page > 1) await gap(C.GAP_MS);
      let res;
      try {
        res = await sellerApi('GET', C.conversionUrl(w.from, w.to, page));
      } catch (e) {
        if (rows.length) break;
        return { ok: false, error: `Shopee's Conversion Report refused: ${(e && e.message) || e}` };
      }
      const list = ((res && res.data) || {}).list || [];
      rows.push(...list.map(C.slimConversion));
      if (list.length < C.CONVERSION_PAGE) break;
    }
    return { ok: true, shopId, rows };
  }

  async function captureCampaigns() {
    const C = self.SRD_Campaigns;
    let shop;
    try {
      shop = (await sellerApi('GET', '/api/selleraccount/shop_info/')).data;
    } catch (_) {
      return { ok: false, error: ERR.NOT_LOGGED_IN };
    }
    if (!shop || !shop.shop_id) return { ok: false, error: ERR.NOT_LOGGED_IN };

    const raw = [];
    for (let offset = 0; offset < 500; offset += 50) {
      const page = await sellerApi('POST', '/api/mkt/cmt/get_landing_page_campaign_list', {
        campaign_scene: [],
        view_flag: 1,
        pagination: { offset, limit: 50, sort_type: 9 },
        sc_page: 0
      });
      const list = (page.data && page.data.list) || [];
      raw.push(...list);
      const total = page.data && page.data.pagination ? page.data.pagination.total_cnt : 0;
      if (!list.length || raw.length >= total) break;
    }

    let sessionErrors = 0;
    const campaigns = [];
    for (const c of raw) {
      const campaign = C.stripCampaign(c);
      try {
        // The id must go as a string: a number is answered "ERROR_PARAMS".
        const res = await sellerApi('POST', '/api/mkt/cmt/commonscene/get_session_list', {
          campaign_id: String(c.id)
        });
        campaign.sessions = C.flattenSessions(res.data);
      } catch (_) {
        campaign.sessions = [];
        sessionErrors += 1;
      }
      campaigns.push(campaign);
      await sleep(150); // one request at a time, gently — this is the seller's own session
    }

    const { nominations, nominationErrors } = await readNominations(campaigns);

    return {
      ok: true,
      shopId: String(shop.shop_id),
      shopName: shop.name || '',
      region: shop.shop_region || '',
      campaigns,
      sessionErrors,
      nominations,
      nominationErrors
    };
  }

  /* ================================================================== *
   * CPM Voucher Hack — create product vouchers ProfitLens planned
   *
   * Only ever POSTs new product vouchers, one at a time, and stops at the first
   * refusal so a wrong field cannot create four broken vouchers. Checks the
   * shop is the one ProfitLens planned for, so a seller signed in to another
   * shop never gets vouchers meant for this one.
   * ================================================================== */
  async function createVouchers(request) {
    const V = self.SRD_Vouchers;
    const problems = V.problems(request);
    if (problems.length) return { ok: false, error: problems.join(' · '), results: [] };

    let shop;
    try {
      shop = (await sellerApi('GET', '/api/selleraccount/shop_info/')).data;
    } catch (_) {
      return { ok: false, error: ERR.NOT_LOGGED_IN, results: [] };
    }
    if (!shop || !shop.shop_id) return { ok: false, error: ERR.NOT_LOGGED_IN, results: [] };
    if (request.shopId && String(shop.shop_id) !== String(request.shopId)) {
      return {
        ok: false,
        error: `Seller Centre is on ${shop.name || shop.shop_id}, not the shop these vouchers are for — switch shop and try again`,
        results: []
      };
    }

    // The code goes with the shop's prefix, and the form's own request carries
    // Seller Centre's session marker in the query; both copied exactly.
    let prefix = '';
    try {
      const profile = (await sellerApi('GET', '/api/marketing/v3/shop/profile/')).data;
      prefix = V.codePrefix(profile && profile.user && profile.user.username);
    } catch (_) {
      /* checked below */
    }
    if (!prefix) return { ok: false, error: "Could not read the shop's voucher code prefix", results: [] };
    const cds = (document.cookie.match(/(?:^|; )SPC_CDS=([^;]+)/) || [])[1];
    const url = cds ? `/api/marketing/v3/voucher/?SPC_CDS=${encodeURIComponent(cds)}&SPC_CDS_VER=2` : '/api/marketing/v3/voucher/';

    // Every code the shop already has, so a clash stops the series before the
    // first voucher rather than after it. Read only.
    const existing = [];
    try {
      const q = cds ? `SPC_CDS=${encodeURIComponent(cds)}&SPC_CDS_VER=2&` : '';
      for (let offset = 0; offset < 5000; offset += 50) {
        const res = await sellerApi('GET', `/api/marketing/v3/voucher/list/?${q}offset=${offset}&limit=50&promotion_type=0`);
        const list = (res && res.data && res.data.voucher_list) || [];
        list.forEach((x) => existing.push(x.voucher_code));
        if (list.length < 50) break;
      }
    } catch (_) {
      return { ok: false, error: "Could not read the shop's existing vouchers", results: [] };
    }
    const taken = V.takenCodes(existing, request.vouchers, prefix);
    if (taken.length) {
      return {
        ok: false,
        taken,
        error: `Shopee already has ${taken.map((c) => prefix + c).join(', ')} — nothing was created`,
        results: []
      };
    }

    const results = [];
    for (const v of request.vouchers) {
      try {
        const res = await sellerApi('POST', url, V.payload(v, request.itemIds, prefix));
        const id = res && res.data && (res.data.voucher_id || res.data.id);
        results.push({ period: v.period, ok: true, voucherId: id ? String(id) : null });
      } catch (e) {
        results.push({ period: v.period, ok: false, error: (e && e.message) || String(e) });
        break; // the rest would fail the same way
      }
      await sleep(300);
    }
    return { ok: results.every((r) => r.ok), shopId: String(shop.shop_id), results, summary: V.summary(results) };
  }

  /* ================================================================== *
   * Campaign nomination — the products ProfitLens priced for a session
   *
   * Seller Centre's own four requests, in its own order (lib/nominations.js).
   * Refuses to start while anything else is in Pending Submission: Submit
   * sends all of it, and nothing the seller did not ask for may go with it.
   * Stops before submitting if a price is above Shopee's highest allowed
   * price — the products then wait in Pending Submission for a new price.
   * ================================================================== */
  /**
   * Which variations Shopee would take for the session — the check Add
   * Products makes (selector/verify), so ProfitLens can say before Nominate.
   * Read-only: it selects and adds nothing.
   */
  async function verifyNomination(request) {
    const N = self.SRD_Nominations;
    const ids = [...new Set((request.items || []).map((it) => String(it.itemId)))];
    if (!request.sessionId || ids.length === 0) return { ok: false, error: 'Nothing to check' };
    let shop;
    try {
      shop = (await sellerApi('GET', '/api/selleraccount/shop_info/')).data;
    } catch (_) {
      return { ok: false, error: ERR.NOT_LOGGED_IN };
    }
    if (!shop || !shop.shop_id) return { ok: false, error: ERR.NOT_LOGGED_IN };
    if (request.shopId && String(shop.shop_id) !== String(request.shopId)) {
      return { ok: false, error: `Seller Centre is on ${shop.name || shop.shop_id}, not the shop these products are in` };
    }
    const cds = (document.cookie.match(/(?:^|; )SPC_CDS=([^;]+)/) || [])[1];
    const at = (path) => (cds ? `${path}?SPC_CDS=${encodeURIComponent(cds)}&SPC_CDS_VER=2` : path);
    const models = {};
    try {
      for (let i = 0; i < ids.length; i += N.VERIFY_PAGE) {
        const res = await pageApi(at('/api/mkt/cmt/product/online/selector/verify'), N.verifyBody(request.sessionId, ids.slice(i, i + N.VERIFY_PAGE)));
        Object.assign(models, N.verifyResults(res && res.data));
      }
    } catch (e) {
      return { ok: false, error: `Shopee's check did not answer: ${(e && e.message) || e}` };
    }
    return { ok: true, models };
  }

  async function nominateCampaign(request) {
    const N = self.SRD_Nominations;
    const problems = N.problems(request);
    if (problems.length) return { ok: false, step: 'check', error: problems.join(' · ') };

    let shop;
    try {
      shop = (await sellerApi('GET', '/api/selleraccount/shop_info/')).data;
    } catch (_) {
      return { ok: false, step: 'check', error: ERR.NOT_LOGGED_IN };
    }
    if (!shop || !shop.shop_id) return { ok: false, step: 'check', error: ERR.NOT_LOGGED_IN };
    if (request.shopId && String(shop.shop_id) !== String(request.shopId)) {
      return { ok: false, step: 'check', error: `Seller Centre is on ${shop.name || shop.shop_id}, not the shop these products are in — switch shop and try again` };
    }

    const cds = (document.cookie.match(/(?:^|; )SPC_CDS=([^;]+)/) || [])[1];
    const at = (path) => (cds ? `${path}?SPC_CDS=${encodeURIComponent(cds)}&SPC_CDS_VER=2` : path);
    const post = (path, body) => pageApi(at(path), body);
    // A session nothing was ever added to answers "can't get preview statics data" — nothing pending.
    const previewList = async () => {
      try {
        return (await post('/api/mkt/cmt/preview/preview_list', { session_id: String(request.sessionId), entity_type: [2] })).data;
      } catch (e) {
        if (e && e.code === 329400010) return {};
        throw e;
      }
    };

    // 1. Nothing else waiting — Submit would send it too.
    const wanted = new Set(request.items.map((it) => String(it.itemId)));
    let pending;
    try {
      pending = N.pendingItems(await previewList());
    } catch (e) {
      return { ok: false, step: 'check', error: `Could not read Pending Submission: ${(e && e.message) || e}` };
    }
    const others = pending.filter((id) => !wanted.has(id));
    if (others.length) {
      return { ok: false, step: 'check', error: `${others.length} other product(s) are waiting in Pending Submission for this session. Submit or delete them in Seller Centre first — Submit would send them too.` };
    }

    // 2. Into Pending Submission (those not already there from an earlier try).
    const toAdd = request.items.filter((it) => !pending.includes(String(it.itemId)));
    if (toAdd.length) {
      try {
        const res = await post('/api/mkt/cmt/preview/add', N.addBody({ ...request, items: toAdd }));
        const failed = (res && res.data && res.data.product_failed_num) || 0;
        if (failed) {
          // Shopee's own reasons, not a guess (until 1.25.1 this said "not eligible").
          return {
            ok: false,
            step: 'add',
            error: `Shopee would not take ${failed} of them for this session — nothing was submitted. Any it took wait in Pending Submission; untick the refused ones and try again, or delete them there.`,
            failedReasons: N.addFailures(res.data),
          };
        }
      } catch (e) {
        return { ok: false, step: 'add', error: `Shopee refused to add them: ${(e && e.message) || e}` };
      }
      await sleep(300);
    }

    // 3. Read back each nomination id and Shopee's highest allowed price.
    let models;
    try {
      models = N.pendingModels(await previewList());
    } catch (e) {
      return { ok: false, step: 'add', error: `Could not read Pending Submission back: ${(e && e.message) || e}` };
    }
    const over = N.overMax(request, models);
    if (over.length) {
      return { ok: false, step: 'price', overMax: over, error: `${over.length} price(s) are above Shopee's highest allowed price for this session. Nothing was submitted; the products wait in Pending Submission.` };
    }

    // 4. Submit.
    let submitted;
    try {
      submitted = (await post('/api/mkt/cmt/preview/submit_entity_online', N.submitBody(request))).data;
    } catch (e) {
      return { ok: false, step: 'submit', error: `Shopee refused the submission: ${(e && e.message) || e}` };
    }
    const result = (submitted && submitted.product_result) || {};
    await sleep(500);

    // 5. The seller's own price and stock, one variation per request (lib/nominations.js).
    const { bodies, missing } = N.editBodies(request, models);
    const failedReason = [];
    for (const body of bodies) {
      try {
        const edited = (await post('/api/mkt/cmt/nominated/edit_entity_online', body)).data || {};
        failedReason.push(...N.reasons(edited.failed_reason));
      } catch (e) {
        failedReason.push(`${body.products[0].model_id}: ${(e && e.message) || e}`);
      }
      await sleep(250);
    }
    // 6. What the Nominated tab now holds — the edit's own "success" is not enough.
    await sleep(800);
    const wantedItems = new Set(request.items.map((it) => String(it.itemId)));
    const held = new Map();
    let readBack = true;
    try {
      for (let page = 1; page <= 50; page++) {
        const data = (await post('/api/mkt/cmt/nominated/nominated_entity_list', N.nominatedListBody(request, page))).data;
        const got = N.nominatedModels(data);
        got.forEach((v, k) => wantedItems.has(k.split(':')[0]) && held.set(k, v));
        const count = N.nominatedEntities(data).length;
        if (count < 10) break;
        await sleep(200);
      }
    } catch (_) {
      readBack = false;
    }
    const wrong = readBack ? N.notApplied(request, held) : [];
    const ok = readBack && wrong.length === 0 && !result.failed_model_num;
    const total = request.items.reduce((n, it) => n + it.models.length, 0);
    return {
      ok,
      step: 'done',
      submitted: { items: result.success_item_num || 0, models: result.success_model_num || 0, failedModels: result.failed_model_num || 0 },
      priced: bodies.length,
      missing,
      notApplied: wrong,
      readBack,
      failedReasons: failedReason,
      summary: ok
        ? `${result.success_item_num || 0} product(s), ${total} variation(s) nominated at your prices and stock`
        : !readBack
          ? `Nominated, but the Nominated tab could not be read back — check the prices and stock in Seller Centre`
          : `Nominated, but ${wrong.length} of ${total} variation(s) are not at your price or stock in Seller Centre`,
      error: ok ? undefined : 'Nominated — but not all at your prices. See below.',
    };
  }

  /* ================================================================== *
   * Message router
   * ================================================================== */
  async function handle(msg) {
    switch (msg.type) {
      case 'ping':
        return { ok: true, url: window.location.href };

      case 'captureCampaigns':
        return captureCampaigns();

      case 'createVouchers':
        return createVouchers(msg.request);

      case 'nominateCampaign':
        return nominateCampaign(msg.request);
      case 'verifyNomination':
        return verifyNomination(msg.request);
      case 'readKolCreators':
        return readKolCreators(msg.request);
      case 'readAffiliateConversions':
        return readAffiliateConversions(msg.request);

      case 'checkLogin': {
        startHeartbeat();
        try {
          return { ok: true, ...(await checkLogin()) };
        } finally {
          stopHeartbeat();
        }
      }

      // Fast n Furious drives the three phases separately, across every tab.
      case 'prepareExport':
      case 'triggerExport':
      case 'collectExport': {
        cancelled = false;
        startHeartbeat();
        try {
          const def = msg.export;
          const params = msg.params || {};
          if (msg.type === 'prepareExport') return await prepareExport(def, params);
          if (msg.type === 'triggerExport') return await triggerExport(def, params);
          const result = await collectExport(def, params);
          // `looks` is only set by the Orders collector, and only reaches the
          // log — the last run reported "after ? look(s)" without it.
          return {
            ok: true,
            filename: result.filename,
            via: result.via,
            looks: result.looks
          };
        } finally {
          stopHeartbeat();
        }
      }

      default:
        return { ok: false, error: `Unknown message: ${msg.type}` };
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return false;
    handle(msg).then(
      (result) => sendResponse(result),
      (err) => {
        stopHeartbeat();
        const friendly = err && err.friendly;
        sendResponse({
          ok: false,
          cancelled: err instanceof Cancelled,
          error: friendly
            ? err.message
            : `${(err && err.message) || String(err)}`
        });
      }
    );
    return true; // async response
  });
})();

/**
 * Service worker: orchestrator.
 *
 * Owns tab navigation, the run state machine, and every write to disk.
 * It knows nothing about Shopee's DOM — that lives in content/content.js.
 *
 * MV3 note: this worker is evicted after ~30s idle. The content script pings
 * us every 10s while an export runs, and each message resets that timer, which
 * is what keeps a 10-minute GMV Max poll alive.
 */
'use strict';

// lib/diagnostics.js builds the report the Options page copies. It is a plain
// script attaching to self, not a module, because this worker is not one.
importScripts('../lib/morning.js', '../lib/diagnostics.js', '../lib/xlsx-lite.js', '../lib/last-past7.js', '../lib/campaigns.js', '../lib/vouchers.js', '../lib/nominations.js', '../lib/tiktok-campaigns.js', '../lib/tiktok-videos.js', '../lib/tiktok-web.js');
const Diagnostics = self.SRD_Diagnostics;
const Campaigns = self.SRD_Campaigns;
const TikTokWeb = self.SRD_TikTokWeb;

const BI_URL = 'https://seller.shopee.com.my/datacenter/product/overview';
const ADS_URL = 'https://seller.shopee.com.my/portal/marketing/pas/index';
const ORDER_URL = 'https://seller.shopee.com.my/portal/sale/order';
const LOGIN_URL = 'https://seller.shopee.com.my/datacenter/overview';
const CAMPAIGN_URL = 'https://seller.shopee.com.my/portal/marketing/cmt/campaign?source=2';
const ROOT_FOLDER = 'Shopee daily report';

const EXPORTS = [
  { id: 1, key: 'realtime', name: 'Real Time', label: 'Real-Time', kind: 'bi', url: BI_URL },
  { id: 2, key: 'yesterday', name: 'Yesterday', label: 'Yesterday', kind: 'bi', url: BI_URL },
  { id: 3, key: 'byday_3ago', name: 'By Day (3 days ago)', label: 'By Day', kind: 'bi', url: BI_URL },
  { id: 4, key: 'past7d', name: 'Past 7 Days', label: 'Past 7 Days', kind: 'bi', url: BI_URL },
  { id: 5, key: 'byweek_last', name: 'By Week (last week)', label: 'By Week', kind: 'bi', url: BI_URL },
  { id: 6, key: 'overall', name: 'Ads Overall', label: 'Overall', kind: 'ads', url: ADS_URL },
  { id: 7, key: 'gmv_max', name: 'Ads GMV MAX', label: 'GMV Max', kind: 'ads', url: ADS_URL },
  { id: 8, key: 'past30d', name: 'Past 30 Days', label: 'Past 30 Days', kind: 'bi', url: BI_URL },
  {
    id: 9,
    key: 'orders_30d',
    name: 'Orders (last 30 days)',
    label: 'Orders',
    kind: 'order',
    block: 'recent',
    url: ORDER_URL
  },
  {
    id: 10,
    key: 'orders_prev30d',
    name: 'Orders (previous 30 days)',
    label: 'Orders',
    kind: 'order',
    block: 'previous',
    url: ORDER_URL
  },
  // The Campaign Planner in ProfitLens compares Past 30 Days (#8) with the last
  // full calendar month. This is that month.
  {
    id: 11,
    key: 'bymonth_last',
    name: 'By Month (last month)',
    label: 'By Month',
    kind: 'bi',
    url: BI_URL
  }
];

const ERR = {
  NOT_LOGGED_IN: 'Please log in to Shopee Seller Center first, then click Download.',
  PAGE_TIMEOUT:
    'Shopee Seller Center took too long to load. Check your internet connection and try again.',
  PAGE_SILENT:
    'The Shopee page loaded but did not answer the extension, even brought to the front. ' +
    'Run this report again.',
  TAB_GONE: 'The Shopee tab was closed. Start the download again.',
  CANCELLED: 'Cancelled.'
};

class AppError extends Error {
  constructor(message) {
    super(message);
    this.friendly = true;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ==================================================================== *
 * Run state
 * ==================================================================== */
const state = {
  running: false,
  cancel: false,
  mode: 'furious',
  tabId: null,
  tabIds: [],
  folder: null,
  startedAt: null,
  finishedAt: null,
  currentId: null,
  lastExportAt: 0,
  expectedName: '',
  lastSavedPath: '', // where the last report actually landed, for the popup
  // Copies Chrome made of a report we also saved properly. Reported, never
  // deleted - removing a seller's files is not this extension's business.
  strays: [],
  runFolder: null, // one sub-folder per run, so repeat runs stay separate
  realtimeDate: '', // Real Time pinned to an earlier day, or '' for today
  error: '',
  results: {},
  // The campaign calendar step after the reports: { status, text } or null.
  campaigns: null,
  // The Last Past 7 Days copy this run made, or why not. See copyLastPast7().
  lastPast7: null,
  // Step-by-step trace of the Orders exports, written into the run folder as
  // orders-log.txt. The popup can only show one line per report, and a run
  // that ends with a blank row leaves nothing at all to go on — a service
  // worker's console is gone by the time anyone thinks to look.
  orderLog: [],
  // Download watcher, armed by the content script just before it clicks.
  watch: { armed: false, capturedId: null, capturedName: '' }
};

function blankResults(ids) {
  const out = {};
  for (const ex of EXPORTS) {
    out[ex.id] = {
      id: ex.id,
      name: ex.name,
      status: ids.includes(ex.id) ? 'pending' : 'skipped',
      detail: ids.includes(ex.id) ? 'Waiting…' : '',
      filename: '',
      error: ''
    };
  }
  return out;
}

function publicState() {
  return {
    running: state.running,
    cancel: state.cancel,
    mode: state.mode,
    folder: state.folder,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    currentId: state.currentId,
    error: state.error,
    results: state.results,
    campaigns: state.campaigns,
    tiktokCampaigns: state.tiktokCampaigns,
    tiktokVideos: state.tiktokVideos
  };
}

function persist() {
  chrome.storage.local.set({ runState: publicState() }).catch(() => {});
}

/* -------------------------------------------------------------------- *
 * Run state that has to outlive the service worker
 *
 * MV3 shuts an idle worker down, and everything in `state` goes with it. The
 * download listeners then see running:false and wave the file through into
 * plain Downloads — which is exactly what was happening: the popup reported
 * the right folder name while the files landed loose in Downloads under
 * Chrome's own names.
 *
 * storage.session keeps this in memory across worker restarts without
 * touching disk, and Chrome clears it on exit.
 * -------------------------------------------------------------------- */
const RUN_KEYS = [
  'running',
  'folder',
  'runFolder',
  'expectedName',
  'strays',
  'watch'
];

function persistRun() {
  const snap = {};
  for (const key of RUN_KEYS) snap[key] = state[key];
  return chrome.storage.session.set({ runtimeState: snap }).catch(() => {});
}

/**
 * Refills the run fields after a worker restart.
 *
 * A worker that is already running its own run always wins — this only fills
 * in what a restart wiped.
 */
async function hydrateRun() {
  if (state.running) return;
  try {
    const { runtimeState } = await chrome.storage.session.get('runtimeState');
    if (runtimeState && runtimeState.running) Object.assign(state, runtimeState);
  } catch (_) {
    /* nothing worth restoring */
  }
}

// Started at module evaluation so a woken worker begins catching up before any
// event arrives. `hydrated` flips once it has settled; saveFile() waits on it
// rather than building a path out of a run folder it does not have yet.
let hydrated = false;
const hydrating = hydrateRun().then(() => {
  hydrated = true;
});

/**
 * A run spends minutes waiting on Shopee, and Chrome stops an idle worker
 * after about 30 seconds. Any extension API call resets that timer, so a
 * heartbeat keeps the worker — and the download routing — alive for the whole
 * run. hydrateRun() is the safety net for when this is not enough.
 */
let keepAliveTimer = null;

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {});
  }, 20000);
}

function stopKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

function setResult(id, patch) {
  const row = state.results[id];
  if (!row) return;
  Object.assign(row, patch);
  persist();
}

function setBadge(text, color) {
  chrome.action.setBadgeText({ text }).catch(() => {});
  if (color) chrome.action.setBadgeBackgroundColor({ color }).catch(() => {});
}

/* ==================================================================== *
 * Dates & paths
 * ==================================================================== */
/** "03082026-Monday" */
function dateFolder(d) {
  const day = d.toLocaleDateString('en-US', { weekday: 'long' });
  return `${pad(d.getDate())}${pad(d.getMonth() + 1)}${d.getFullYear()}-${day}`;
}

/**
 * "03082026-Monday-1338" — one sub-folder per run, so running twice in a day
 * keeps each set of files separate instead of overwriting.
 *
 * `day` names the folder (the day the reports are ABOUT) while `at` supplies
 * the time (when the run actually happened). Those differ when Real Time is
 * pinned: catching up on Tuesday's reports on Wednesday morning files them
 * under Tuesday, timed 0823.
 */
function runFolder(day, at) {
  return `${dateFolder(day)}-${pad(at.getHours())}${pad(at.getMinutes())}`;
}

/** The day a run's reports are about: the pinned date, else today. */
function reportDay(now, realtimeDate) {
  return parseYmd(realtimeDate) || now;
}

/**
 * The folders this run writes into, beneath the folder the seller chose — or
 * null when the run folder is not known yet.
 *
 * WHY IT CAN RETURN NULL.
 *
 * This used to interpolate `state.folder` whatever it held. On a service worker
 * that Chrome had restarted mid-run, that field is empty until hydration
 * finishes, and the result was "Shopee daily report//report.xlsx" - a path with
 * an empty segment, which Chrome silently replaced with a name of its own.
 *
 * Callers must handle null rather than build a path out of it. There is no
 * useful path to guess here: writing to the wrong folder is worse than saying
 * the folder is not known.
 *
 * ONE LEVEL, NOT TWO. The old shape nested a run folder inside a day folder.
 * `runFolder` already carries the date - "23082026-Sunday-1418" - so the day
 * folder said nothing the run folder did not, and cost a click every morning.
 */
function folderSegments() {
  if (!state.runFolder) return null;
  return [ROOT_FOLDER, state.runFolder];
}

/** The same thing as one string, for messages to the user. */
function targetDir() {
  const segments = folderSegments();
  return segments ? segments.join('/') : null;
}

function basename(p) {
  return String(p || '').split(/[\\/]/).pop();
}

/**
 * A literal string, safe to drop into a regex.
 *
 * Report names are full of characters a regex reads as syntax — GMV Max's is
 * "Shop+GMV+MAX-Detail-Data-…", and an unescaped "+" there means "one or more
 * of the previous character", so the search would never match the file it was
 * looking for.
 */
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function fallbackBase(ex) {
  if (ex.kind === 'order') return 'Order.all';
  if (ex.kind === 'bi') return 'parentskudetail';
  if (ex.key === 'overall') return 'Shopee-Ads-Overall-Data';
  return 'Shop+GMV+MAX-Detail-Data';
}

/* -------------------------------------------------------------------- *
 * Which day each export covers
 *
 * Shown in the popup so it is obvious what a run will fetch, and used to
 * drive the calendar when Real Time is pinned to a chosen date.
 * -------------------------------------------------------------------- */
/* PURE-DATES-START */
/* Everything between these markers must stay pure: no `chrome`, no `state`,
 * no DOM. tools/test-dates.js slices this region out and runs it standalone,
 * because a bug in here produces files named for days they do not contain —
 * which looks perfectly fine until someone acts on the numbers. */

function pad(n) {
  return String(n).padStart(2, '0');
}

function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Whole months from `target` up to `now` — how many times to click the
 *  calendar's month-back arrow. */
function monthsBetween(now, target) {
  return Math.max(
    0,
    now.getFullYear() * 12 +
      now.getMonth() -
      (target.getFullYear() * 12 + target.getMonth())
  );
}

/** Whole years from `target` up to `now` — how many times to press the year
 *  arrow on the By Month calendar, which opens on the real current year. */
function yearsBetween(now, target) {
  return Math.max(0, now.getFullYear() - target.getFullYear());
}

function addDays(d, n) {
  const out = new Date(d);
  out.setDate(d.getDate() + n);
  return out;
}

/**
 * The whole calendar month before `base` — what By Month (last month) covers.
 *
 * The Campaign Planner compares this with Past 30 Days, so it has to be a
 * complete month and never a part-finished one. Day 0 of a month is the last
 * day of the one before, whatever its length.
 */
function lastMonthSpan(base) {
  const from = new Date(base.getFullYear(), base.getMonth() - 1, 1);
  const to = new Date(base.getFullYear(), base.getMonth(), 0);
  return { from, to };
}

/**
 * Shopee's name for a Product Performance export: parentskudetail.20260901_20260930.xlsx.
 * Known before we ask, so the file that comes back can be checked against it.
 */
function performanceFilename(span) {
  const compact = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  return `parentskudetail.${compact(span.from)}_${compact(span.to)}.xlsx`;
}

function shortDate(d) {
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(year, month - 1, day);
  // Reject anything that rolled over: "2026-13-45" is otherwise happily
  // turned into a real date, and we would click the wrong day in silence.
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

function mondayOf(d) {
  const dow = d.getDay(); // 0 = Sunday
  return addDays(d, -(dow === 0 ? 6 : dow - 1));
}

/**
 * The day (or range) each export covers.
 * `realtimeDate` pins export #1 to a chosen day instead of today.
 */
/**
 * What Past 7 Days covers.
 *
 * Normally the rolling week ending yesterday, straight from Shopee's own
 * button. On a pinned run it becomes the last COMPLETE Mon–Sun week before the
 * pinned day — Shopee's calendar offers a single day or a whole week, never a
 * rolling seven days for a past date.
 *
 * Complete, and over by the day before the pin: the week ending the Sunday
 * before the pinned day's own week (or the Sunday just gone, when the pin is a
 * Monday). Until 1.21.2 this took the week CONTAINING the day before the pin,
 * which reaches into the future for most weekdays: pin Tue 20 Oct 2026 and it
 * asked for 19–25 Oct, and Shopee handed back a two-day file,
 * parentskudetail.20261019_20261020.xlsx, labelled as a week.
 *
 * Shared so exportDates() and computeParams() cannot drift apart: one says
 * what the popup shows, the other drives the page, and a disagreement between
 * them is a file labelled with dates it does not contain.
 */
function past7Span(now, base, pinned) {
  if (!pinned) return { from: addDays(now, -7), to: addDays(now, -1) };
  const monday = addDays(mondayOf(base), -7);
  return { from: monday, to: addDays(monday, 6) };
}

/**
 * "Last Past 7 Days": the 7 days right before Past 7 Days — today−14 … today−8.
 *
 * Infinite AI (Store Performance) asks for it next to Past 7 Days (Anson,
 * 3 Dec 2026). Shopee has no custom range and By Week only offers Mon–Sun
 * weeks, so it is not an export: it is the Past 7 Days file of the run seven
 * days ago, which has exactly this name. By Week (#5) is left as it is.
 */
function lastPast7Span(now) {
  const p7 = past7Span(now, now, null);
  return { from: addDays(p7.from, -7), to: addDays(p7.to, -7) };
}

function exportDates(now, realtimeDate) {
  const pinned = parseYmd(realtimeDate);
  // A pinned date stands in for "today" for the WHOLE run, not just Real Time.
  // Pin 7 Aug and Yesterday means 6 Aug, By Day means 5 Aug, and so on — which
  // is what "catch up on that day" has to mean to be any use. Until 1.10.0 only
  // Real Time moved, so a pinned run mixed one chosen day with four counted
  // from the real today, and pinning yesterday collided with the Yesterday row.
  const base = pinned || now;
  const p7 = past7Span(now, base, pinned);
  // By Week takes the week immediately BEFORE whatever Past 7 Days covers.
  //
  // Counting a fixed two weeks back from "today" only worked while Past 7 Days
  // was a rolling window ending yesterday. On a pinned run it becomes a whole
  // week, and two-back then skips the week in between: pin Mon 10 Aug and Past
  // 7 Days takes 3–9 Aug while By Week jumped to 20–26 Jul, losing 27 Jul –
  // 2 Aug altogether. Anchoring to Past 7 Days keeps the two rows adjacent — no gap,
  // and no near-duplicate either, which is what the two-week step was avoiding.
  const weekStart = addDays(mondayOf(p7.from), -7);
  const blocks = orderBlocks(now, realtimeDate);

  return {
    1: { from: base, to: base, pinned: !!pinned },
    2: { from: addDays(base, -1), to: addDays(base, -1) },
    3: { from: addDays(base, -2), to: addDays(base, -2) },
    4: p7,
    5: { from: weekStart, to: addDays(weekStart, 6) },
    // The Ads page takes its range from the address (from/to), so both Ads
    // exports are set to exactly what Past 7 Days covers. Infinite AI reads
    // the Ads files against the Past 7 Day file and refuses a mismatch
    // ("Dates do not match", 28 Nov 2026): Shopee's own Ads default is the
    // 7 days ENDING TODAY, one day later than Past 7 Days, and a pinned run
    // was a whole week off. See adsUrl().
    6: p7,
    7: p7,
    // Same reasoning for Past 30 Days: it is Shopee's own rolling button.
    8: null,
    9: blocks.recent,
    10: blocks.previous,
    11: lastMonthSpan(base)
  };
}

/**
 * The two 30-day windows the Orders exports cover.
 *
 * They end the day BEFORE the run, so a part-finished day is never exported,
 * and they sit back to back: no day counted twice, no gap between them.
 *
 * Shopee caps an order export at 60 days — confirmed on the live picker on
 * 11 Aug 2026, where selecting 12 Jun as the start disabled 11 Aug and left
 * 10 Aug as the last selectable end. Two 30-day blocks are exactly that cap,
 * so neither can be widened without splitting the export in two.
 */
function orderBlocks(now, realtimeDate) {
  const base = parseYmd(realtimeDate) || now;
  const recentTo = addDays(base, -1);
  const recentFrom = addDays(recentTo, -29);
  const previousTo = addDays(recentFrom, -1);
  const previousFrom = addDays(previousTo, -29);
  return {
    recent: { from: recentFrom, to: recentTo },
    previous: { from: previousFrom, to: previousTo }
  };
}

/**
 * Shopee's own name for an order export: Order.all.20260712_20260810.xlsx
 *
 * Knowing this before we ask is what makes collection safe. My Reports keeps
 * six months of exports, so "the newest row" is a guess; an exact filename is
 * not.
 */
function orderFilename(span) {
  const compact = (d) =>
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  return `Order.all.${compact(span.from)}_${compact(span.to)}.xlsx`;
}

/** How the export modal renders a range: "2026/07/12 – 2026/08/10". Read back
 *  after we set it, so a mis-clicked cell cannot export a range nobody asked
 *  for under a filename that looks plausible. */
function orderRangeText(span) {
  const slash = (d) =>
    `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return `${slash(span.from)} – ${slash(span.to)}`;
}

function dateLabel(span) {
  if (!span) return "Shopee's own range";
  const from = shortDate(span.from);
  const to = shortDate(span.to);
  return from === to ? from : `${from} – ${to}`;
}

/** The two Ads exports. Their range is Past 7 Days', in files of another kind. */
const ADS_IDS = [6, 7];

/**
 * Midnight starting a calendar day, Malaysian time, in Unix seconds — what the
 * Ads page's from/to take. Worked out from the date itself, not the machine's
 * clock zone, so a PC set to another zone still asks for Malaysian days.
 */
function mytSeconds(d) {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 1000 - 8 * 3600;
}

/**
 * The Ads page address for a span. Read live 28 Nov 2026: Shopee's own Ads
 * page keeps its range in the address
 * (`?from=1795276800&to=1795881599&type=new_cpc_homepage&group=last_week`,
 * 22–28 Nov), and opened with `group=custom` and our own from/to it showed
 * "21/11 - 27/11 (GMT+8)". The Export menu exports the range on screen.
 */
function adsUrl(base, span) {
  const from = mytSeconds(span.from);
  const to = mytSeconds(span.to) + 86399;
  return `${base}?from=${from}&to=${to}&type=new_cpc_homepage&group=custom`;
}

/** The dates in an Ads file's name: Shopee-Ads-Overall-Data-21_11_2026-27_11_2026.csv. */
function adsFileDates(span) {
  const dmy = (d) => `${pad(d.getDate())}_${pad(d.getMonth() + 1)}_${d.getFullYear()}`;
  return `${dmy(span.from)}-${dmy(span.to)}`;
}

/**
 * What the file that comes back must be called, or say: '' when its range is
 * Shopee's own and not known here (Past 30 Days, Orders — checked elsewhere).
 * Product Performance names the whole span; Ads files carry it in the middle.
 */
function expectedFileCheck(id, kind, now, realtimeDate) {
  const span = exportDates(now, realtimeDate)[id];
  if (!span) return null;
  if (kind === 'bi') return { exact: performanceFilename(span) };
  if (kind === 'ads') return { contains: adsFileDates(span) };
  return null;
}
/* PURE-DATES-END */

/**
 * Exports that cover exactly the same day as an earlier one.
 *
 * Pinning Real Time to yesterday makes #1 and #2 identical: same period, same
 * filename, so the second download simply overwrote the first and the run
 * quietly produced six files instead of seven. Returns { id: firstId }.
 */
function duplicateExports(ids, realtimeDate) {
  const spans = exportDates(new Date(), realtimeDate);
  const seen = new Map();
  const dupes = {};
  for (const id of ids) {
    const span = spans[id];
    // Ads share Past 7 Days' range on purpose, in files of their own kind.
    if (!span || ADS_IDS.includes(id)) continue;
    const key = `${ymd(span.from)}_${ymd(span.to)}`;
    if (seen.has(key)) dupes[id] = seen.get(key);
    else seen.set(key, id);
  }
  return dupes;
}

async function getRealtimeDate() {
  const { realtimeDate } = await chrome.storage.local.get('realtimeDate');
  // A pinned date in the future (or today) is meaningless — treat as unset.
  const parsed = parseYmd(realtimeDate);
  if (!parsed) return '';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return parsed < today ? realtimeDate : '';
}

function computeParams(ex, realtimeDate) {
  const now = new Date();
  const pinned = parseYmd(realtimeDate);
  // Stands in for "today" for every row. See exportDates() for why.
  const base = pinned || now;
  const params = { fallbackBase: fallbackBase(ex) };

  /**
   * Point the calendar at one day.
   *
   * monthsBack is counted from the REAL today, never from `base`: it is the
   * number of times to press the calendar's prev-month arrow, and the picker
   * always opens on the real current month.
   */
  const pickDay = (target) => {
    params.useCalendarDate = true;
    params.targetDate = ymd(target);
    params.targetDay = target.getDate();
    params.targetMonth = target.getMonth() + 1;
    params.targetYear = target.getFullYear();
    // Only the fallback now: the calendar reads the month it shows and steps
    // to the target (pickCalendarDay). It does not always open on this month.
    params.monthsBack = monthsBetween(now, target);
  };

  /** Point the calendar at the Mon–Sun week containing `target`. */
  const pickWeek = (target) => {
    pickDay(target);
    params.useCalendarDate = false;
    params.useCalendarWeek = true;
  };

  // Real Time on a pinned run is fetched through the calendar rather than
  // Shopee's live "Real-Time" period, which only ever means right now.
  //
  // Except when the pinned day is yesterday. Shopee's By Day calendar greys out
  // today AND yesterday — the newest day it will hand over is two days back.
  // Read off the live picker on 11 Aug 2026: 11th and 10th disabled, 9th
  // selectable. That is why Shopee ships a separate "Yesterday" button at all,
  // and pressing it gets the same day the calendar refuses to give.
  if (ex.key === 'realtime' && pinned) {
    if (ymd(pinned) === ymd(addDays(now, -1))) params.presetLabel = 'Yesterday';
    else pickDay(base);
  }

  // Normally this clicks Shopee's own "Yesterday" button, which always means
  // the real yesterday. A pinned run has to walk the calendar instead.
  if (ex.key === 'yesterday' && pinned) pickDay(addDays(base, -1));

  // Boss's counting: "3 days ago" == today - 2.
  if (ex.key === 'byday_3ago') pickDay(addDays(base, -2));

  // Same as Yesterday: Shopee's "Past 7 Days" button is anchored to the real
  // today, so a pinned run takes the last whole week before the pin instead.
  const p7 = past7Span(now, base, pinned);
  if (ex.key === 'past7d' && pinned) pickWeek(p7.from);

  // The week immediately before Past 7 Days. See exportDates().
  if (ex.key === 'byweek_last') pickWeek(addDays(mondayOf(p7.from), -7));

  // By Month: the calendar's month grid, one year page at a time. The year is
  // passed as well as the presses, so the content script can read the year on
  // screen and stop on it rather than trust a count.
  if (ex.key === 'bymonth_last') {
    const span = lastMonthSpan(base);
    params.useCalendarMonth = true;
    params.targetYear = span.from.getFullYear();
    params.targetMonth = span.from.getMonth() + 1;
    params.yearsBack = yearsBetween(now, span.from);
    params.expectedName = performanceFilename(span);
  }

  // Orders: which block this export covers, and the exact filename Shopee
  // will publish for it. See orderFilename() for why the name matters.
  if (ex.kind === 'order') {
    const span = orderBlocks(now, realtimeDate)[ex.block];
    params.orderFrom = span.from.getTime();
    params.orderTo = span.to.getTime();
    params.orderRangeText = orderRangeText(span);
    params.expectedName = orderFilename(span);
  }

  return params;
}

/* ==================================================================== *
 * Downloads
 * ==================================================================== */

/**
 * Shopee's own download (blob: anchor click) would land in the default
 * Downloads folder under a name we did not choose. Redirect it into the dated
 * subfolder instead — this keeps Shopee's original filename AND avoids the
 * duplicate file we'd get by also saving the intercepted blob ourselves.
 *
 * Registered at top level so it survives service worker restarts.
 */
// Shopee's download endpoints redirect to its CDN, so the URL that reaches
// Chrome is often NOT seller.shopee.com.my. Matching only that host let files
// escape into the plain Downloads folder under Chrome's own name.
const SHOPEE_HOST_RE = /shopee|susercontent|shopeemobile/i;

/* ------------------------------------------------------------------ *
 * Who else is answering Chrome about downloads.
 *
 * Chrome asks every extension holding the downloads permission about every
 * download in the browser, and hands us the asking extension's id. We abstain
 * on those - see the listener below - but the id is worth keeping, because it
 * is the single fact that would have ended the August 2026 filename hunt in
 * minutes instead of a fortnight. It costs nothing and needs no permission;
 * "management" would have to be declared to ask Chrome the same question, and
 * that changes the install warning to say we read the list of installed
 * extensions.
 *
 * In memory only, and deliberately not persisted. A sighting matters while the
 * worker that saw it is alive - which is exactly the run being diagnosed - and
 * writing to storage from this listener would mean doing work before it
 * returns, which is the mistake this file has already made twice.
 * ------------------------------------------------------------------ */
const otherDownloaders = new Map();

/**
 * WHEN THIS WORKER STARTED.
 *
 * MV3 stops an idle service worker after about 30 seconds, and everything in
 * memory dies with it. A worker that restarts DURING a run is the leading
 * suspect for the 21 Aug 2026 failures: the listener is then woken by the very
 * download it is being asked about, has nothing in memory, and answers late -
 * by which time Chrome has already settled on a name and put the file in plain
 * Downloads. That is exactly what its download history shows, and it explains
 * why the same code failed twice and then worked.
 *
 * Comparing this against when the run started is the difference between a
 * theory and a fact, so the report carries it.
 */
const workerStartedAt = Date.now();

function noteOtherDownloader(id, at) {
  if (!id) return;
  const seen = otherDownloaders.get(id) || { id, count: 0, lastAt: 0 };
  seen.count += 1;
  seen.lastAt = at;
  otherDownloaders.set(id, seen);
}


/* ------------------------------------------------------------------ *
 * Writing the file ourselves
 *
 * See offscreen/offscreen.js for why the download route was abandoned.
 *
 * There is deliberately NO fallback to chrome.downloads here. A file landing
 * quietly in Downloads under Chrome's own name is the exact failure this
 * replaced, and a fallback would restore it on the very days it matters.
 * ------------------------------------------------------------------ */
let offscreenReady = null;

async function ensureOffscreen() {
  // createDocument() throws if one already exists and there is no
  // get-or-create, so asking Chrome what is open is the only race-free way.
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;

  if (!offscreenReady) {
    offscreenReady = chrome.offscreen
      .createDocument({
        url: 'offscreen/offscreen.html',
        // The nearest true reason Chrome offers. There is no "FILE_SYSTEM";
        // this document exists to turn base64 into bytes on disk.
        reasons: ['BLOBS'],
        justification: 'Write report files into the folder the seller chose'
      })
      .finally(() => {
        offscreenReady = null;
      });
  }
  await offscreenReady;
}

/** Plain-English wording for each way the folder can be unusable. */
const FOLDER_TROUBLE = {
  'no-folder':
    'No folder has been chosen yet. Open Settings and pick where reports should be saved.',
  permission:
    'Chrome needs you to allow the reports folder again. Open Settings and choose the same folder.',
  // The writer reads every file back after saving it. These two mean the save
  // raised no error and still produced nothing useful - the case that would
  // otherwise tick green and be found blank days later.
  empty:
    'The file saved with nothing in it. It is in the folder, empty, under the right name. Run this report again.',
  short:
    'The file saved only partly - it is in the folder but incomplete. Run this report again.',
  error: 'The reports folder could not be written to.'
};

/**
 * Can this run save anything at all?
 *
 * Asked BEFORE a run starts, so a run that cannot save never opens ten tabs
 * and never spends six minutes of Shopee's time producing files with nowhere
 * to go. The probe checks the permission without creating anything.
 */
async function folderReady() {
  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({
      target: 'offscreen-writer',
      probe: true,
      segments: [],
      filename: '',
      base64: ''
    });
    if (reply && reply.ok) return { ok: true };
    const reason = (reply && reply.reason) || 'error';
    return { ok: false, reason, error: FOLDER_TROUBLE[reason] || FOLDER_TROUBLE.error };
  } catch (e) {
    return {
      ok: false,
      reason: 'error',
      error: 'The reports folder could not be opened: ' + ((e && e.message) || e)
    };
  }
}

async function saveFile(dataUrl, filename) {
  if (!dataUrl || !dataUrl.startsWith('data:')) {
    return { ok: false, error: 'Nothing to save — the captured file was empty.' };
  }
  const name = basename(filename) || 'shopee-report';

  // Wait for the run folder rather than guessing at it.
  //
  // This runs inside the run's own async flow, so it is free to wait - and
  // hydration is the difference between a real path and one with an empty
  // segment in it. Waiting costs a moment; guessing cost a whole run.
  if (!folderSegments()) await hydrating;

  const segments = folderSegments();
  if (!segments) {
    return {
      ok: false,
      error: `Cannot save "${name}": this run's folder is not known. ` +
        'Chrome most likely restarted the extension mid-run. Run the report again.'
    };
  }

  const comma = dataUrl.indexOf(',');
  const base64 = comma === -1 ? '' : dataUrl.slice(comma + 1);
  if (!base64) {
    return { ok: false, error: `Nothing to save — "${name}" had no content.` };
  }

  try {
    await ensureOffscreen();
    const reply = await chrome.runtime.sendMessage({
      target: 'offscreen-writer',
      segments,
      filename: name,
      base64
    });

    if (reply && reply.ok) {
      // Nothing to verify. The bytes are on disk under this exact name because
      // we put them there - no download id, no arbitration, no second-guessing
      // where Chrome decided to file it.
      state.lastSavedPath = reply.path;
      persist();
      return { ok: true, filename: name, path: reply.path };
    }

    const reason = (reply && reply.reason) || 'error';
    return {
      ok: false,
      error: `Could not save "${name}". ${FOLDER_TROUBLE[reason] || FOLDER_TROUBLE.error}`
    };
  } catch (e) {
    return { ok: false, error: `Could not save "${name}": ${(e && e.message) || e}` };
  }
}

/* ==================================================================== *
 * Tab handling
 * ==================================================================== */
async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

async function ensureTab() {
  if (state.tabId != null && (await getTab(state.tabId))) return state.tabId;
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  state.tabId = tab.id;
  trackTab(tab.id);
  return tab.id;
}

function trackTab(tabId) {
  if (tabId != null && !state.tabIds.includes(tabId)) state.tabIds.push(tabId);
}

async function closeTabs(ids) {
  for (const id of ids) {
    try {
      await chrome.tabs.remove(id);
    } catch (_) {
      /* already gone */
    }
  }
  state.tabIds = state.tabIds.filter((id) => !ids.includes(id));
  if (ids.includes(state.tabId)) state.tabId = null;
}

function stripQuery(u) {
  return String(u || '').split('#')[0].split('?')[0];
}

/**
 * What to do about a tab that has not finished loading.
 *
 * On the P50 (Chrome on Linux, 6 Nov 2026) a tab opened in the background did
 * not load until someone clicked it. Every run lost five to seven of its eleven
 * reports to "took too long to load", while the same reports had all come down
 * on Windows the days before. A tab Chrome has put to sleep (discarded or never
 * started) is reloaded; one that is still not done after a while is brought to
 * the front once, which is what the click did.
 */
function loadNudge(tab, waitedMs, done) {
  const asleep = tab.discarded || tab.status === 'unloaded';
  if (asleep && !done.reload && waitedMs >= 3000) return 'reload';
  if (!done.activate && waitedMs >= 10000) return 'activate';
  return 'wait';
}

/**
 * What to tell the seller when a tab landed on a sign-in page, naming the site
 * it is: the Shopee wording on TikTok Studio (6 Nov 2026) sent the seller to
 * Shopee for a TikTok sign-in. Null when the page is not a sign-in page.
 */
function signInProblem(url) {
  const u = String(url || '');
  if (!/accounts\.shopee|\/login|captcha|verify/i.test(u)) return null;
  let host = '';
  try {
    host = new URL(u).hostname;
  } catch (_) {
    /* not a web address; keep the Shopee wording */
  }
  if (/(^|\.)tiktok\.com$/.test(host)) {
    if (/^seller/.test(host)) return 'Not logged in to TikTok Seller Center';
    if (/^affiliate/.test(host)) return 'Sign in to TikTok Affiliate Center in this Chrome, then try again.';
    return 'Sign in to TikTok in this Chrome, then try again.';
  }
  return ERR.NOT_LOGGED_IN;
}

/** Wait for a tab to finish loading, and reject if it landed on a login page. */
async function awaitTabLoad(tabId, timeoutMs) {
  const started = Date.now();
  const deadline = started + (timeoutMs || 90000);
  const done = { reload: false, activate: false };
  for (;;) {
    const tab = await getTab(tabId);
    if (!tab) throw new AppError(ERR.TAB_GONE);
    if (tab.status === 'complete') {
      const signIn = signInProblem(tab.url);
      if (signIn) throw new AppError(signIn);
      return tab;
    }
    if (Date.now() > deadline) throw new AppError(ERR.PAGE_TIMEOUT);
    const nudge = loadNudge(tab, Date.now() - started, done);
    try {
      if (nudge === 'reload') {
        done.reload = true;
        await chrome.tabs.reload(tabId);
      } else if (nudge === 'activate') {
        done.activate = true;
        await chrome.tabs.update(tabId, { active: true });
      }
    } catch (_) {
      /* the next look finds the tab gone, or still loading */
    }
    await sleep(500);
  }
}

/**
 * Bring each tab to the front in turn until Chrome starts it, as a seller
 * clicking through them would. Without this, a Chrome that holds background
 * tabs back leaves them waiting out the whole timeout (see loadNudge).
 */
async function wakeTabs(tabIds) {
  for (const tabId of tabIds) {
    if (state.cancel) return;
    try {
      await chrome.tabs.update(tabId, { active: true });
    } catch (_) {
      continue; // gone; awaitTabLoad says so
    }
    const until = Date.now() + 2500;
    while (Date.now() < until) {
      await sleep(250);
      const tab = await getTab(tabId);
      if (!tab || tab.status === 'complete') break;
    }
  }
}

async function navigate(tabId, url, activate) {
  const current = await getTab(tabId);
  if (!current) throw new AppError(ERR.TAB_GONE);

  if (stripQuery(current.url) === stripQuery(url)) {
    await chrome.tabs.reload(tabId, { bypassCache: false });
  } else {
    await chrome.tabs.update(tabId, { url, active: activate !== false });
  }
  await sleep(500);
  return awaitTabLoad(tabId);
}

async function sendToContent(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function waitForContentScript(tabId) {
  const started = Date.now();
  const deadline = started + 30000;
  let broughtForward = false;
  for (;;) {
    try {
      const res = await sendToContent(tabId, { type: 'ping' });
      if (res && res.ok) return res;
    } catch (_) {
      /* not injected yet */
    }
    if (Date.now() > deadline) break;
    // A loaded tab Chrome keeps frozen in the background runs no script, so
    // it cannot answer. Bring it forward once, as for a page still loading.
    if (!broughtForward && Date.now() - started >= 8000) {
      broughtForward = true;
      try {
        await chrome.tabs.update(tabId, { active: true });
      } catch (_) {
        /* gone; the next ping says so */
      }
    }
    await sleep(500);
  }

  // Recovery path: the tab predates this extension version, or the content
  // script was blocked. Inject both worlds by hand and try once more.
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content/interceptor.js'],
      world: 'MAIN'
    });
    // The same files, in the same order, as the manifest's content script —
    // content.js leans on both libraries, and injecting it alone left it
    // without them.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/safe-name.js', 'lib/campaigns.js', 'lib/vouchers.js', 'lib/nominations.js', 'content/content.js'],
      world: 'ISOLATED'
    });
    const res = await sendToContent(tabId, { type: 'ping' });
    if (res && res.ok) return res;
  } catch (_) {
    /* fall through */
  }
  throw new AppError(ERR.PAGE_SILENT);
}

/**
 * Load one report tab and wait for the extension's script in it to answer.
 * With `again`, the tab is brought to the front and reloaded first: a second
 * try, one tab at a time, for those that failed while all loaded together.
 */
async function loadReportTab(tabId, again) {
  if (again) {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.tabs.reload(tabId);
    await sleep(500);
  }
  await awaitTabLoad(tabId);
  await waitForContentScript(tabId);
}

/** A load failure worth a second try: not a closed tab, a login page or a cancel. */
function retryableLoad(message) {
  return message === ERR.PAGE_TIMEOUT || message === ERR.PAGE_SILENT;
}

/* ==================================================================== *
 * Orchestration
 * ==================================================================== */
async function checkLogin() {
  const tabId = await ensureTab();
  await navigate(tabId, LOGIN_URL);
  await waitForContentScript(tabId);
  const res = await sendToContent(tabId, { type: 'checkLogin' });
  if (!res || !res.ok || !res.loggedIn) throw new AppError(ERR.NOT_LOGGED_IN);
}

/* -------------------------------------------------------------------- *
 * Run history
 *
 * Ported from the SiteGiant twin. There, it answers "have I already pulled
 * June?"; here the question is "did I already fetch today, and where did it
 * go?" — which matters because the reports land in a dated sub-folder per run
 * and a second run the same day makes another one.
 *
 * Records what was asked for and what came back, failures included. A run that
 * went wrong is exactly the one worth being able to look at again.
 * -------------------------------------------------------------------- */
const HISTORY_LIMIT = 40;

async function recordHistory(selected) {
  const entry = {
    at: Date.now(),
    folder: state.folder,
    runFolder: state.runFolder,
    covers: state.realtimeDate || null, // set when Real Time was pinned
    error: state.error || '',
    campaigns: (state.campaigns && state.campaigns.text) || '',
    lastPast7: lastPast7Text(state.lastPast7),
    tiktokCampaigns: (state.tiktokCampaigns && state.tiktokCampaigns.text) || '',
    tiktokVideos: (state.tiktokVideos && state.tiktokVideos.text) || '',
    reports: selected.map((ex) => {
      const result = state.results[ex.id] || {};
      return {
        id: ex.id,
        name: ex.name,
        status: result.status || 'unknown',
        filename: result.filename || '',
        error: result.error || '',
        push: (result.push && result.push.text) || ''
      };
    })
  };

  try {
    const { history = [] } = await chrome.storage.local.get('history');
    history.unshift(entry);
    await chrome.storage.local.set({ history: history.slice(0, HISTORY_LIMIT) });
  } catch (_) {
    /* history is a convenience — never let it sink a finished run */
  }
}

/** Spacing Shopee needs between two Orders export requests. */
const ORDER_REQUEST_GAP_MS = 45000;

/** A base64 data: URL for UTF-8 text, the only form saveFile() accepts. */
function textDataUrl(text) {
  const bytes = new TextEncoder().encode(String(text));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return `data:text/plain;charset=utf-8;base64,${btoa(binary)}`;
}

/** One line in orders-log.txt. */
function logOrder(message) {
  const now = new Date();
  const stamp = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  state.orderLog.push(`${stamp}  ${message}`);
}

/** Everything we know about a thrown value, including where it came from. */
function describeError(e) {
  if (!e) return 'undefined error';
  const message = e.message || String(e);
  const stack = e.stack ? ` | ${String(e.stack).split('\n').slice(0, 3).join(' <- ')}` : '';
  return `${e.name || 'Error'}: ${message}${stack}`;
}

/**
 * Every BI report encodes its own date range in the filename, so two exports
 * in one run cannot legitimately produce the same name. If they do, Shopee
 * served us an older row instead of the report we just asked for — better to
 * say so than to record a silent, wrong success.
 */
function assertNotStale(ex, filename) {
  if (!filename) return;
  const clash = Object.values(state.results).find(
    (r) => r.id !== ex.id && r.status === 'done' && r.filename === filename
  );
  if (!clash) return;

  // Two exports can legitimately share a filename if they cover the same day —
  // which happens when Real Time is pinned to yesterday, matching export #2.
  const spans = exportDates(new Date(), state.realtimeDate);
  const a = spans[ex.id];
  const b = spans[clash.id];
  if (a && b && ymd(a.from) === ymd(b.from) && ymd(a.to) === ymd(b.to)) return;
  throw new AppError(
    `Shopee returned the same file as #${clash.id} ${clash.name} ` +
      `("${filename}") instead of a new one — it was probably still rate-limited. ` +
      `Wait a minute and re-run export #${ex.id}.`
  );
}

/**
 * By Month names its own period, so the file that came back can be checked.
 *
 * The month cell is clicked on a calendar nobody here had seen when this was
 * written, so a wrong click is the likeliest failure — and a wrong month would
 * otherwise tick green and feed the Campaign Planner the wrong comparison.
 */
function assertExpectedMonth(ex, filename, params) {
  if (ex.key !== 'bymonth_last' || !params.expectedName) return;
  if (filename === params.expectedName) return;
  throw new AppError(
    `Shopee gave us "${filename || 'a file with no name'}" instead of ` +
      `"${params.expectedName}" — the wrong month was picked. That file is in the folder under ` +
      "its own name and will not be sent to ProfitLens. Run export #11 again; if it repeats, " +
      'copy diagnostics.'
  );
}

/**
 * Every Product Performance and Ads file names the days it holds, and we know
 * which days we asked for, so a wrong one fails here instead of ticking green.
 *
 * Why (28 Nov 2026): a run pinned to 27 Nov saved
 * parentskudetail.20261026_20261026.xlsx as "Yesterday" — 26 October, not 26
 * November — and Infinite AI filed it as the day before. Nothing checked.
 */
function assertExpectedDates(ex, filename) {
  if (!filename) return;
  const check = expectedFileCheck(ex.id, ex.kind, new Date(), state.realtimeDate);
  if (!check) return;
  const ok = check.exact ? filename === check.exact : filename.includes(check.contains);
  if (ok) return;
  const wanted = check.exact || `a file for ${check.contains.replace(/_/g, '/')}`;
  throw new AppError(
    `Shopee gave us "${filename}" but we asked for ${wanted} — the wrong dates were picked. ` +
      `That file is in the folder under its own name and will not be sent to ProfitLens. ` +
      `Run export #${ex.id} again; if it repeats, copy diagnostics.`
  );
}

/**
 * Fast n Furious — the only way a run happens.
 *
 * One tab per export, then every tab is walked through each phase before the
 * next phase begins:
 *
 *   load     all 10 pages fetch and render at the same time
 *   prepare  each tab gets its data period selected
 *   trigger  every Export button is clicked, back to back
 *   collect  the finished reports are downloaded
 *
 * Separating trigger from collect is the whole point: Shopee builds all ten
 * reports concurrently while we are still clicking, instead of us waiting out
 * each one before starting the next. It matters most for the Orders exports,
 * which Shopee builds server-side over a minute or two — by the time we come
 * back for them, they are done.
 *
 * Shopee refuses a second export of the SAME kind too soon after the last and
 * answers with a toast rather than an error. Exports for different periods do
 * not contend, so the phases only pause between the two Orders requests; the
 * content script detects the toast and waits it out if Shopee disagrees.
 *
 * Tabs are still driven one at a time within a phase — Chrome throttles timers
 * in background tabs, so the tab being touched has to be the visible one.
 */
/** Where a report's tab opens. Ads carry Past 7 Days' range in the address. */
function pageUrlFor(ex) {
  if (ex.kind !== 'ads') return ex.url;
  return adsUrl(ex.url, exportDates(new Date(), state.realtimeDate)[ex.id]);
}

async function preloadTabs(selected) {
  const tabs = [];
  for (const ex of selected) {
    const tab = await chrome.tabs.create({ url: pageUrlFor(ex), active: false });
    trackTab(tab.id);
    tabs.push({ ex, tabId: tab.id });
    setResult(ex.id, { status: 'running', detail: 'Loading page…' });
    // A report tab waits minutes between phases. Chrome must not put it to
    // sleep in between and throw away the period already selected.
    try {
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch (_) {
      /* an older Chrome without it still runs */
    }
  }
  await wakeTabs(tabs.map((t) => t.tabId));

  const first = await Promise.all(
    tabs.map(async (t) => {
      try {
        await loadReportTab(t.tabId, false);
        setResult(t.ex.id, { detail: 'Page loaded.' });
        return { t, ok: true };
      } catch (e) {
        return { t, ok: false, message: (e && e.message) || String(e) };
      }
    })
  );

  // Tabs that timed out while all loaded at once get a second try, each in
  // front and on its own: on the P50 the same one or two reports failed run
  // after run while the rest of the batch came down.
  const settled = [];
  for (const r of first) {
    let { ok, message } = r;
    if (!ok && retryableLoad(message) && !state.cancel) {
      setResult(r.t.ex.id, { detail: 'Loading page again…' });
      try {
        await loadReportTab(r.t.tabId, true);
        setResult(r.t.ex.id, { detail: 'Page loaded.' });
        ok = true;
      } catch (e) {
        message = (e && e.message) || String(e);
      }
    }
    if (ok) {
      settled.push(r.t);
    } else {
      setResult(r.t.ex.id, { status: 'error', detail: '', error: message });
      settled.push(null);
    }
  }

  // One shared SPA settle instead of 15s per export.
  for (const t of settled) {
    if (t) setResult(t.ex.id, { detail: 'Letting Shopee finish rendering…' });
  }
  await sleep(15000);

  return settled.filter(Boolean);
}

/** Run one phase across every remaining tab, dropping any that fail. */
async function runPhase(slots, phase, label) {
  const survivors = [];
  for (const slot of slots) {
    if (state.cancel) throw new AppError(ERR.CANCELLED);
    state.currentId = slot.ex.id;
    try {
      await chrome.tabs.update(slot.tabId, { active: true });
      await sleep(250);
      setResult(slot.ex.id, { detail: label });

      const params = computeParams(slot.ex, state.realtimeDate);
      params.initialWaitMs = 2000; // preloadTabs already did the long settle

      if (phase === 'triggerExport' && slot.ex.kind === 'order') {
        // Shopee ignores a second Orders export that follows the first too
        // closely - no toast, no error, the request simply never reaches My
        // Reports. Seen 13-16 Nov 2026: requests ~15-20s apart lost the
        // previous-30-days export every time; ~30s apart (6 and 9 Nov) worked.
        const since = Date.now() - (state.lastOrderRequestAt || 0);
        if (state.lastOrderRequestAt && since < ORDER_REQUEST_GAP_MS) {
          const waitMs = ORDER_REQUEST_GAP_MS - since;
          setResult(slot.ex.id, {
            detail: `Waiting ${Math.ceil(waitMs / 1000)}s so Shopee takes the second Orders request…`
          });
          logOrder(`#${slot.ex.id} trigger: waiting ${Math.ceil(waitMs / 1000)}s after the last Orders request`);
          await sleep(waitMs);
          if (state.cancel) throw new AppError(ERR.CANCELLED);
          setResult(slot.ex.id, { detail: label });
        }
        logOrder(
          `#${slot.ex.id} trigger: asking for ${params.orderRangeText} -> ${params.expectedName}`
        );
      }

      const res = await sendToContent(slot.tabId, {
        type: phase,
        export: slot.ex,
        params
      });
      if (!res) throw new AppError(ERR.TAB_GONE);
      if (res.cancelled) throw new AppError(ERR.CANCELLED);
      if (!res.ok) throw new AppError(res.error || `${phase} failed.`);

      if (phase === 'triggerExport' && slot.ex.kind === 'order') {
        if (res.rateLimited) {
          logOrder(`#${slot.ex.id} trigger: RATE LIMITED ("${res.toast}")`);
        } else {
          logOrder(
            `#${slot.ex.id} trigger: requested OK ` +
              `(${res.listedBefore} report(s) listed beforehand)`
          );
        }
        // The gap to the next Orders request is measured from here (see above).
        state.lastOrderRequestAt = Date.now();
      }

      slot.lastResult = res;
      survivors.push(slot);
    } catch (e) {
      const message = (e && e.message) || String(e);
      if (message === ERR.CANCELLED || message === ERR.NOT_LOGGED_IN) throw e;
      setResult(slot.ex.id, { status: 'error', detail: '', error: message });
    }
  }
  return survivors;
}

async function runFurious(selected) {
  let slots = await preloadTabs(selected);
  if (state.cancel) throw new AppError(ERR.CANCELLED);

  slots = await runPhase(slots, 'prepareExport', 'Selecting the data period…');
  for (const slot of slots) {
    setResult(slot.ex.id, { detail: 'Ready — waiting for the others…' });
  }

  slots = await runPhase(slots, 'triggerExport', 'Requesting the export…');
  for (const slot of slots) {
    setResult(slot.ex.id, { detail: 'Generating on Shopee…' });
  }

  let done = 0;
  for (const slot of slots) {
    if (state.cancel) throw new AppError(ERR.CANCELLED);
    state.currentId = slot.ex.id;
    state.watch = { armed: false, capturedId: null, capturedName: '' };
    state.expectedName = ''; // never let one export's name land on another's file
    persistRun();
    try {
      await chrome.tabs.update(slot.tabId, { active: true });
      await sleep(250);
      setResult(slot.ex.id, { detail: 'Downloading…' });

      const params = computeParams(slot.ex, state.realtimeDate);
      params.initialWaitMs = 2000;

      const res = await sendToContent(slot.tabId, {
        type: 'collectExport',
        export: slot.ex,
        params
      });
      if (!res) throw new AppError(ERR.TAB_GONE);
      if (res.cancelled) throw new AppError(ERR.CANCELLED);
      if (!res.ok) throw new AppError(res.error || 'Download failed.');

      const { name, strayPath } = await confirmDownload(res, {
        tabId: slot.tabId,
        params
      });
      assertNotStale(slot.ex, name);
      assertExpectedMonth(slot.ex, name, params);
      assertExpectedDates(slot.ex, name);
      if (slot.ex.kind === 'order') {
        if (res.reRequested) {
          logOrder(`#${slot.ex.id} collect: Shopee had not listed the first request; asked again`);
        }
        logOrder(
          `#${slot.ex.id} collect: saved as ${name} after ${res.looks || '?'} look(s)` +
            (strayPath ? ` (Chrome had put it in ${strayPath}; fetched again)` : '')
        );
      }
      setResult(slot.ex.id, {
        status: 'done',
        filename: name,
        // Named, not hidden: the seller is about to find a second copy of this
        // file loose in Downloads, and a silent tick makes that look like a bug.
        detail: strayPath ? `${name} — a stray copy was left in Downloads` : name
      });
      done++;
      await closeTabs([slot.tabId]);
    } catch (e) {
      const message = (e && e.message) || String(e);
      if (slot.ex.kind === 'order') {
        logOrder(`#${slot.ex.id} collect FAILED: ${describeError(e)}`);
      }
      if (message === ERR.CANCELLED || message === ERR.NOT_LOGGED_IN) throw e;
      setResult(slot.ex.id, { status: 'error', detail: '', error: message });
    }
  }
  return done;
}

/**
 * A page-initiated download is only real once the file is in our hands.
 *
 * WHAT USED TO BE HERE.
 *
 * Six functions that all existed to answer one question: did Chrome put the
 * file where we asked? landedInRunFolder(), misplaced(), findRunDownload(),
 * strayMessage(), rescueStray(), revealFolder(). They are gone, because the
 * question is gone - we write the file ourselves and know exactly where it is.
 *
 * `via: 'browser'` now means the content script could not get the bytes and
 * Chrome took the file instead. That is a failure, not a success: a file in
 * Downloads under a name Chrome chose is precisely what this release exists to
 * stop. Say so plainly rather than ticking the report green.
 */
async function confirmDownload(res, ctx) {
  if (res.via !== 'browser') return { name: res.filename };

  throw new AppError(
    `Chrome downloaded "${res.filename || 'this report'}" itself before we could ` +
      'save it, so it went to your Downloads folder instead of your reports folder. ' +
      'Run this report again. If it keeps happening, open the Options page and click ' +
      'Copy diagnostics.'
  );
}

/* ==================================================================== *
 * Push to ProfitLens
 *
 * After a run, every Product Performance file (parentskudetail.*.xlsx) goes to
 * ProfitLens, where the Campaign Planner reads it. Ported from the SiteGiant
 * Downloader: the upload runs from a content script ON ProfitLens, so it
 * borrows the seller's own session and this extension stores no credential.
 *
 * A failed push never fails the run. The file is saved either way; the row
 * stays green and gets a second line saying what happened, with a Push button
 * to try that one file again.
 * ==================================================================== */
const PUSH_DEFAULTS = {
  profitLensOrigin: 'https://profitlens.my',
  pushToProfitLens: true
};

/** ProfitLens's upload limit. Anything larger is refused before it is sent. */
const MAX_PUSH_BYTES = 15 * 1024 * 1024;

/* PURE-PUSH-START */
/* No `chrome`, no `state`, no DOM between these markers:
 * tools/test-profitlens-push.js slices this region out and runs it alone. */

const PUSH_ENDPOINT = '/api/import/product-performance';

/**
 * Which finished reports go to ProfitLens: Product Performance files only.
 *
 * Shopee's BI reports (1–5, 8, 11) are all parentskudetail exports. Ads and
 * Orders are other files ProfitLens does not take on this endpoint, and a row
 * that failed — including By Month with the wrong month in its name — has
 * nothing trustworthy to send.
 */
function pushCandidates(results, exportsList) {
  return exportsList
    .filter((ex) => ex.kind === 'bi')
    .filter((ex) => {
      const r = results && results[ex.id];
      return !!r && r.status === 'done' && /^parentskudetail\./i.test(r.filename || '');
    })
    .map((ex) => ex.id);
}

/** The second line under a pushed row. */
function pushSummary(res) {
  const n = (v) => Number(v) || 0;
  return (
    `ProfitLens: ${n(res.created)} new · ${n(res.updated)} updated · ` +
    `${n(res.unchanged)} unchanged`
  );
}

/** The second line under a row whose push failed. The file is always saved. */
function pushFailure(message) {
  if (message === 'NOT_LOGGED_IN') {
    return 'ProfitLens: Not logged in to ProfitLens — the file is saved, log in and press Push';
  }
  return `ProfitLens: ${message} — the file is saved, press Push to try again`;
}

/* PURE-PUSH-END */

async function getPushSettings() {
  const stored = await chrome.storage.local.get(['profitLensOrigin', 'pushToProfitLens']);
  return {
    profitLensOrigin: String(stored.profitLensOrigin || PUSH_DEFAULTS.profitLensOrigin).replace(
      /\/+$/,
      ''
    ),
    pushToProfitLens:
      typeof stored.pushToProfitLens === 'boolean'
        ? stored.pushToProfitLens
        : PUSH_DEFAULTS.pushToProfitLens
  };
}

/** Pings until profitlens.js answers, injecting it once if it is not there. */
async function waitForProfitLensScript(tabId, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  let injected = false;
  for (;;) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'ping' });
      if (res && res.ok) return true;
    } catch (_) {
      /* not ready */
    }
    // A tab open before this version was installed has no script in it.
    if (!injected) {
      injected = true;
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content/profitlens.js'] });
    }
    if (Date.now() > deadline) throw new Error('ProfitLens did not respond');
    await sleep(300);
  }
}

/**
 * A ProfitLens tab we can run in: an open one if it answers, else a new one.
 *
 * Origins are compared here rather than in the manifest, because Chrome match
 * patterns cannot hold a port and a local dev server lives on one. A discarded
 * tab reports the right URL and cannot be scripted, so each candidate is tried.
 * Returns whether the tab was opened for this, so it can be closed after.
 */
async function ensureProfitLensTab(origin) {
  const all = await chrome.tabs.query({});
  for (const tab of all) {
    if (!tab.url || tab.discarded) continue;
    if (tab.url !== origin && !tab.url.startsWith(`${origin}/`)) continue;
    try {
      await waitForProfitLensScript(tab.id, 6000);
      return { tabId: tab.id, opened: false };
    } catch (_) {
      /* unusable — try the next one */
    }
  }

  const tab = await chrome.tabs.create({ url: origin, active: false });
  const deadline = Date.now() + 45000;
  for (;;) {
    const t = await getTab(tab.id);
    if (!t) throw new Error('The ProfitLens tab was closed');
    if (t.status === 'complete') break;
    if (Date.now() > deadline) throw new Error('ProfitLens took too long to load');
    await sleep(300);
  }
  await waitForProfitLensScript(tab.id);
  return { tabId: tab.id, opened: true };
}

/**
 * "Last Past 7 Days" for Infinite AI: the 7 days right before Past 7 Days,
 * saved beside the other reports in this run's folder under Shopee's own name
 * (parentskudetail.<from>_<to>.xlsx), so Infinite AI's "drop all your files"
 * sorts it into its Last Past 7 Day box. Never pushed to ProfitLens, which
 * has every day already. Only on an ordinary run that did Past 7 Days.
 *
 * Two ways, best first:
 *   1. copy: the run seven days ago saved Shopee's own Past 7 Days under
 *      exactly this name. Taken only from a run folder of that day — a later
 *      folder's file of the same name may be one built here (way 2).
 *   2. built: no such run (a missed day — or 4 Dec 2026, when Infinite AI
 *      fell back to By Week and warned "Dates do not match"). Shopee will not
 *      export an arbitrary 7 days, so its seven single days are exported and
 *      added up; see lib/last-past7.js for what that gets exactly right and
 *      what comes out a little high.
 * Says why when neither worked.
 */
const LAST_PAST7_DAY_POLLS = 40;

async function copyLastPast7(selected, startedAt) {
  state.lastPast7 = null;
  if (state.realtimeDate) return;
  const p7 = state.results[4];
  if (!selected.some((ex) => ex.id === 4) || !p7 || p7.status !== 'done') return;
  const segments = folderSegments();
  if (!segments) return;
  const span = lastPast7Span(startedAt);
  const filename = performanceFilename(span);
  await ensureOffscreen();
  const found = await chrome.runtime.sendMessage({
    target: 'offscreen-writer', op: 'find', segments: [ROOT_FOLDER], filename,
    folderPrefix: `${dateFolder(addDays(startedAt, -7))}-`
  });
  if (found && !found.ok && found.reason !== 'missing') {
    state.lastPast7 = { ok: false, filename, error: FOLDER_TROUBLE[found.reason] || found.error || 'could not look' };
    persist();
    return;
  }

  let base64;
  let how;
  if (found && found.ok) {
    base64 = (await readSavedFile([ROOT_FOLDER, found.folder], filename)).base64;
    how = { built: false, from: found.folder };
  } else {
    try {
      state.lastPast7 = { ok: false, running: true, filename, error: 'building it from 7 single days…' };
      persist();
      base64 = await buildLastPast7(span, segments, p7.filename);
      how = { built: true, from: 'Shopee, 7 single days' };
    } catch (e) {
      state.lastPast7 = { ok: false, filename, error: `could not build it from single days: ${(e && e.message) || e}` };
      persist();
      return;
    }
  }
  const reply = await chrome.runtime.sendMessage({ target: 'offscreen-writer', segments, filename, base64 });
  state.lastPast7 = reply && reply.ok
    ? { ok: true, filename, ...how, path: reply.path }
    : { ok: false, filename, error: FOLDER_TROUBLE[(reply && reply.reason) || 'error'] || 'could not write it' };
  persist();
}

/** What the history and diagnostics say about this run's Last Past 7 Days. */
function lastPast7Text(r) {
  if (!r) return '';
  if (!r.ok) return `not made: ${r.error}`;
  if (!r.built) return `copied ${r.filename} from ${r.from}`;
  return `built ${r.filename} from 7 single days (exact sales, orders, units, clicks; ` +
    'visitor and buyer counts a little high; no repeat-order figures)';
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Exports the span's seven days and adds them up, in the shape of this run's Past 7 Days file. */
async function buildLastPast7(span, segments, past7Filename) {
  if (!past7Filename) throw new Error("this run's Past 7 Days file has no name");
  const days = [];
  for (let d = span.from; d <= span.to; d = addDays(d, 1)) days.push(d);
  const asked = days.map((d) => {
    const startTs = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 1000 - 8 * 3600; // Malaysia, GMT+8
    return { startTs, endTs: startTs + 86400, name: performanceFilename({ from: d, to: d }) };
  });
  const files = await exportShopeeDays(asked);
  const X = self.SRD_Xlsx;
  const template = await X.readWorkbook(base64ToBytes((await readSavedFile(segments, past7Filename)).base64));
  const dayBooks = [];
  for (const f of files) dayBooks.push((await X.readWorkbook(base64ToBytes(f.base64))).sheets);
  const rows = self.SRD_LastPast7.buildWeek(template.sheets, dayBooks);
  return bytesToBase64(await X.writeWorkbook(template, rows));
}

/** Runs pageExportDays in a background Business Insights tab. */
async function exportShopeeDays(asked) {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: BI_URL, active: false });
    tabId = tab.id;
    trackTab(tabId);
    await awaitTabLoad(tabId);
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: pageExportDays, args: [asked, LAST_PAST7_DAY_POLLS]
    });
    const res = frame && frame.result;
    if (!res) throw new Error('Seller Centre did not answer');
    if (!res.ok) throw new Error(res.error);
    return res.files;
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

/**
 * INJECTED into a Seller Centre page (MAIN world), so it must use nothing
 * from outside itself. Asks Business Insights' own export endpoint — the one
 * its "Export Data" button calls — for one day at a time, waits for each
 * report, and downloads it. Read-only: it changes nothing in the shop.
 *
 * Shopee's report status: 1 being made, 2 ready, 3 ready and already
 * downloaded once, 4 failed.
 */
async function pageExportDays(asked, polls) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const m = /(?:^|;\s*)SPC_CDS=([^;]+)/.exec(document.cookie);
  const cds = m ? `SPC_CDS=${encodeURIComponent(m[1])}&` : '';
  const getJson = async (url) => {
    const res = await fetch(url, { credentials: 'include' });
    if (res.status === 401 || res.status === 403) throw new Error('not signed in to Seller Centre');
    if (!res.ok) throw new Error(`Seller Centre answered ${res.status}`);
    return res.json();
  };
  const toBase64 = (bytes) => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  };
  try {
    const files = [];
    for (const day of asked) {
      const made = await getJson(
        `/api/mydata/v3/product/performance/export/?start_ts=${day.startTs}&end_ts=${day.endTs}` +
          `&period=day&sort_by=&acc=false&${cds}SPC_CDS_VER=2`
      );
      const data = made && made.data;
      if (!made || made.code !== 0 || !data || !data.report_id) {
        throw new Error(`Shopee would not export ${day.name}: ${(made && (made.user_message || made.message)) || 'no answer'}`);
      }
      if (data.report_file_name !== day.name) {
        throw new Error(`Shopee offered ${data.report_file_name} when ${day.name} was asked for`);
      }
      let status = data.status;
      for (let i = 0; i < polls && status !== 2 && status !== 3; i++) {
        if (status === 4) break;
        await wait(1500);
        const got = await getJson(`/api/v3/settings/get_report/?${cds}SPC_CDS_VER=2&report_id=${data.report_id}`);
        status = got && got.data && got.data.status;
      }
      if (status !== 2 && status !== 3) {
        throw new Error(status === 4 ? `Shopee failed to make ${day.name}` : `${day.name} was still not ready after a minute`);
      }
      const res = await fetch(`/api/v3/settings/download_report/?${cds}SPC_CDS_VER=2&report_id=${data.report_id}`, { credentials: 'include' });
      if (!res.ok) throw new Error(`downloading ${day.name} failed (${res.status})`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      // An xlsx is a zip: "PK". Anything else is an error page.
      if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error(`${day.name} did not come back as a spreadsheet`);
      files.push({ name: day.name, base64: toBase64(bytes) });
    }
    return { ok: true, files };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

/** Reads a saved report back off disk, as base64. */
async function readSavedFile(segments, filename) {
  await ensureOffscreen();
  const reply = await chrome.runtime.sendMessage({
    target: 'offscreen-writer',
    op: 'read',
    segments,
    filename
  });
  if (reply && reply.ok) return reply;
  const reason = (reply && reply.reason) || 'error';
  if (reason === 'missing') throw new Error(`"${filename}" is no longer in the reports folder`);
  throw new Error(FOLDER_TROUBLE[reason] || (reply && reply.error) || FOLDER_TROUBLE.error);
}

/**
 * Sends one saved file. Throws with words a seller can act on.
 * `session` is shared across one batch so a run opens at most one tab.
 */
async function pushOne(segments, filename, settings, session) {
  const file = await readSavedFile(segments, filename);
  if (file.size > MAX_PUSH_BYTES) {
    throw new Error(
      `that file is ${(file.size / 1048576).toFixed(1)} MB and ProfitLens accepts 15 MB`
    );
  }

  if (!session.tabId) {
    try {
      Object.assign(session, await ensureProfitLensTab(settings.profitLensOrigin));
    } catch (err) {
      // Chrome withholding host access is a settings problem, and the raw
      // message gives no clue what to do about it.
      if (/Cannot access contents|must request permission/i.test((err && err.message) || '')) {
        throw new Error(
          `Chrome is blocking access to ${settings.profitLensOrigin}. Open chrome://extensions → ` +
            'Shopee Report Downloader → Details → Site access → "On all sites"'
        );
      }
      throw err;
    }
  }

  const res = await chrome.tabs.sendMessage(session.tabId, {
    type: 'push',
    endpoint: PUSH_ENDPOINT,
    filename,
    base64: file.base64
  });
  if (!res) throw new Error('ProfitLens did not answer');
  if (res.error) throw new Error(res.error);
  return res;
}

async function closePushSession(session) {
  if (session.opened && session.tabId != null) {
    try {
      await chrome.tabs.remove(session.tabId);
    } catch (_) {
      /* already gone */
    }
  }
}

/**
 * After a run: push every Product Performance file this run saved.
 * One at a time, in report order. Never throws.
 */
async function pushAfterRun() {
  const settings = await getPushSettings();
  if (!settings.pushToProfitLens) return;

  const ids = pushCandidates(state.results, EXPORTS);
  if (!ids.length) return;

  const segments = folderSegments();
  if (!segments) return;

  const session = {};
  try {
    for (const id of ids) {
      if (state.cancel) break;
      const filename = state.results[id].filename;
      setResult(id, { push: { status: 'running', text: 'ProfitLens: sending…' } });
      try {
        const res = await pushOne(segments, filename, settings, session);
        setResult(id, { push: { status: 'done', text: pushSummary(res) } });
      } catch (e) {
        setResult(id, { push: { status: 'error', text: pushFailure((e && e.message) || String(e)) } });
      }
    }
  } finally {
    await closePushSession(session);
  }
}

/**
 * The Push button: one file from the last run, again.
 *
 * Reads what to send from `lastRun` in storage, never from worker memory — the
 * button is most likely pressed after logging in to ProfitLens, minutes later,
 * on a worker Chrome has restarted since.
 */
async function pushFromLastRun(id) {
  const { lastRun, history = [] } = await chrome.storage.local.get(['lastRun', 'history']);
  const row = lastRun && lastRun.results && lastRun.results[id];
  if (!row || !row.filename || !lastRun.runFolder) {
    return { ok: false, error: 'That report is not in the last run any more.' };
  }

  const settings = await getPushSettings();
  const session = {};
  let push;
  try {
    const res = await pushOne([ROOT_FOLDER, lastRun.runFolder], row.filename, settings, session);
    push = { status: 'done', text: pushSummary(res) };
  } catch (e) {
    push = { status: 'error', text: pushFailure((e && e.message) || String(e)) };
  } finally {
    await closePushSession(session);
  }

  row.push = push;
  // The history entry for the same run, so the outcome survives there too.
  const entry = history.find((h) => h.runFolder === lastRun.runFolder);
  const reportEntry = entry && (entry.reports || []).find((r) => r.id === id);
  if (reportEntry) reportEntry.push = push.text;
  await chrome.storage.local.set({ lastRun, history });

  // What the popup is showing, if it is still this run.
  if (!state.running && state.results[id] && state.results[id].filename === row.filename) {
    setResult(id, { push });
  }
  return { ok: push.status === 'done', push };
}

/* ==================================================================== *
 * Campaign calendar → ProfitLens
 *
 * After the reports, the run opens Seller Centre's campaign page and reads the
 * list of Shopee campaigns the shop can join, each with its sessions and last
 * day to join, and sends them to ProfitLens's Campaign Planner. Shopee's API
 * has no campaign calendar; this is the page's own data, on the seller's own
 * session. Read-only: nothing is ever nominated.
 *
 * Like the report push, a failure here never fails the run.
 * ==================================================================== */
const CAMPAIGN_ENDPOINT = '/api/import/shopee-campaigns';
/** Campaigns per request: Shopee's descriptions are long, ProfitLens takes 2 MB. */
const CAMPAIGNS_PER_PUSH = 5;
const NOMINATION_ENDPOINT = '/api/import/shopee-nominations';
const NOMINATION_SESSIONS_PER_PUSH = 5;

async function syncCampaigns() {
  const settings = await getPushSettings();
  if (!settings.pushToProfitLens) return null;

  state.campaigns = { status: 'running', text: 'Campaigns: reading Seller Centre…' };
  persist();

  let tabId = null;
  const session = {};
  let result;
  try {
    const tab = await chrome.tabs.create({ url: CAMPAIGN_URL, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForContentScript(tabId);
    const captured = await sendToContent(tabId, { type: 'captureCampaigns' });
    if (!captured || !captured.ok) throw new Error((captured && captured.error) || 'Seller Centre did not answer');

    state.campaigns = { status: 'running', text: 'Campaigns: sending to ProfitLens…' };
    persist();
    if (!session.tabId) Object.assign(session, await ensureProfitLensTab(settings.profitLensOrigin));

    const capturedAt = new Date().toISOString();
    let campaigns = 0;
    let sessions = 0;
    for (const batch of Campaigns.chunk(captured.campaigns, CAMPAIGNS_PER_PUSH)) {
      const res = await chrome.tabs.sendMessage(session.tabId, {
        type: 'pushJson',
        endpoint: CAMPAIGN_ENDPOINT,
        body: { shopId: captured.shopId, capturedAt, campaigns: batch }
      });
      if (!res) throw new Error('ProfitLens did not answer');
      if (res.error) throw new Error(res.error === 'NOT_LOGGED_IN' ? 'Not logged in to ProfitLens' : res.error);
      campaigns += res.data.campaigns || 0;
      sessions += res.data.sessions || 0;
    }
    let nominated = 0;
    for (const batch of Campaigns.chunk(captured.nominations || [], NOMINATION_SESSIONS_PER_PUSH)) {
      const res = await chrome.tabs.sendMessage(session.tabId, {
        type: 'pushJson',
        endpoint: NOMINATION_ENDPOINT,
        body: { shopId: captured.shopId, capturedAt, sessions: batch }
      });
      // An older ProfitLens has no such address: the campaign list above still stands.
      if (res && !res.error) nominated += res.data.saved || 0;
    }
    result = { campaigns, sessions, sessionErrors: (captured.sessionErrors || 0) + (captured.nominationErrors || 0), nominated };
  } catch (e) {
    result = { error: (e && e.message) || String(e) };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
    await closePushSession(session);
  }

  state.campaigns = { status: result.error ? 'error' : 'done', text: Campaigns.summary(result) };
  persist();
  return state.campaigns;
}

/* ==================================================================== *
 * TikTok campaign list → ProfitLens
 *
 * The same idea for TikTok Shop: TikTok's Partner API has no list of the
 * platform campaigns a shop may join, so a background Seller Center tab reads
 * its own Campaigns page's list (lib/tiktok-campaigns.js). Read-only — it
 * never registers a product or agrees to a campaign's terms.
 *
 * Two callers: the end of a run (pushed through a ProfitLens tab, like the
 * Shopee calendar), and ProfitLens's own page ("Read now"), which gets the
 * list back and sends it itself.
 * ==================================================================== */
const TIKTOK_CAMPAIGN_URL = 'https://seller-my.tiktok.com/promotion/campaign-tools/all?shop_region=MY';
const TIKTOK_CAMPAIGN_ENDPOINT = '/api/import/tiktok-campaigns';

async function waitForTikTokScript(tabId) {
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const res = await sendToContent(tabId, { type: 'ping' });
      if (res && res.ok) return;
    } catch (_) {
      /* not injected yet */
    }
    if (Date.now() > deadline) break;
    await sleep(500);
  }
  // The tab predates this version: inject both worlds by hand, once.
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content/tiktok-interceptor.js'], world: 'MAIN' });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/tiktok-campaigns.js', 'lib/tiktok-videos.js', 'content/tiktok.js'], world: 'ISOLATED' });
}

/** Reads the list in a background Seller Center tab. */
async function captureTikTokCampaigns() {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: TIKTOK_CAMPAIGN_URL, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForTikTokScript(tabId);
    const captured = await sendToContent(tabId, { type: 'captureTikTokCampaigns' });
    if (!captured) return { ok: false, error: 'TikTok Seller Center did not answer' };
    return captured;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    return { ok: false, error: msg === ERR.NOT_LOGGED_IN ? 'Not logged in to TikTok Seller Center' : msg };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

async function syncTikTokCampaigns() {
  const settings = await getPushSettings();
  if (!settings.pushToProfitLens) return null;

  state.tiktokCampaigns = { status: 'running', text: 'TikTok campaigns: reading Seller Center…' };
  persist();
  const session = {};
  let result;
  try {
    const captured = await captureTikTokCampaigns();
    if (!captured.ok) throw new Error(captured.error);
    Object.assign(session, await ensureProfitLensTab(settings.profitLensOrigin));
    let campaigns = 0;
    const capturedAt = new Date().toISOString();
    for (const batch of Campaigns.chunk(captured.campaigns, CAMPAIGNS_PER_PUSH)) {
      const res = await chrome.tabs.sendMessage(session.tabId, {
        type: 'pushJson',
        endpoint: TIKTOK_CAMPAIGN_ENDPOINT,
        body: { sellerId: captured.sellerId, capturedAt, campaigns: batch }
      });
      if (!res) throw new Error('ProfitLens did not answer');
      if (res.error) throw new Error(res.error === 'NOT_LOGGED_IN' ? 'Not logged in to ProfitLens' : res.error);
      campaigns += res.data.campaigns || 0;
    }
    result = { campaigns };
  } catch (e) {
    result = { error: (e && e.message) || String(e) };
  } finally {
    await closePushSession(session);
  }
  state.tiktokCampaigns = { status: result.error ? 'error' : 'done', text: self.SRD_TikTokCampaigns.summary(result) };
  persist();
  return state.tiktokCampaigns;
}

/* ==================================================================== *
 * TikTok video links → ProfitLens
 *
 * tiktok.com will not play some creators' videos in a browser; Seller
 * Center's video analytics does, from a list that carries each video's play
 * address for 24 hours (lib/tiktok-videos.js). A background tab reads it so
 * ProfitLens can play them. Read-only. Two callers, like the campaign list:
 * the end of a run, and ProfitLens's page when a video's link has run out.
 * ==================================================================== */
const TIKTOK_VIDEO_URL = 'https://seller-my.tiktok.com/compass/video-analytics/video-details?platform_data_source=shop&shop_region=MY';
const TIKTOK_VIDEO_ENDPOINT = '/api/import/tiktok-video-links';
const VIDEO_LINKS_PER_PUSH = 500;

async function captureTikTokVideoLinks() {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: TIKTOK_VIDEO_URL, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForTikTokScript(tabId);
    const captured = await sendToContent(tabId, { type: 'captureTikTokVideoLinks' });
    if (!captured) return { ok: false, error: 'TikTok Seller Center did not answer' };
    return captured;
  } catch (e) {
    const msg = (e && e.message) || String(e);
    return { ok: false, error: msg === ERR.NOT_LOGGED_IN ? 'Not logged in to TikTok Seller Center' : msg };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

/* Find a video: a creator's page or one video's file, on the seller's ask from ProfitLens. */
const TIKTOK_WEB_POLLS = 12;
const TIKTOK_WEB_POLL_MS = 2500;

/**
 * After how many unanswered looks a TikTok tab is brought to the front once.
 * A Chrome that holds back background tabs (the P50, 6 Nov 2026) left TikTok's
 * page unbuilt until it was clicked, so every read ended "did not finish loading".
 */
const TIKTOK_WEB_FORWARD_AFTER = 2;

/** Whether this look at a still-waiting TikTok tab should bring it forward. */
function tiktokNudge(look, broughtForward) {
  return !broughtForward && look >= TIKTOK_WEB_FORWARD_AFTER;
}

/** The tab the seller is looking at, to give it back after a read. */
async function activeTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tab || null;
  } catch (_) {
    return null;
  }
}

async function readTikTokPage(url, func, args) {
  let tabId = null;
  const before = await activeTab();
  try {
    const tab = await chrome.tabs.create({ url, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    let last = { state: 'WAIT' };
    let broughtForward = false;
    for (let i = 0; i < TIKTOK_WEB_POLLS; i++) {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
      last = (frame && frame.result) || { state: 'WAIT' };
      if (last.state !== 'WAIT') break;
      if (tiktokNudge(i + 1, broughtForward)) {
        broughtForward = true;
        try {
          await chrome.tabs.update(tabId, { active: true });
        } catch (_) {
          /* gone; the next look says so */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, TIKTOK_WEB_POLL_MS));
    }
    const problem = TikTokWeb.problemOf(last.state);
    return problem ? { ok: false, error: problem, state: last.state, about: last } : { ok: true, ...last };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
    // Brought forward to load it: hand the seller back the tab they were on.
    if (before && before.id !== tabId) {
      try {
        await chrome.tabs.update(before.id, { active: true });
      } catch (_) {
        /* they closed it meanwhile */
      }
    }
  }
}

function findCreators(query) {
  const q = String(query || '').trim().replace(/^@/, '');
  if (q.length < 2) return { ok: false, error: 'Type a creator’s name or @username' };
  return readTikTokPage('https://affiliate.tiktok.com/connection/creator?shop_region=MY', TikTokWeb.pageFindCreators, [q]);
}

/** Opens TikTok Studio in front with the video in its upload box, and leaves it open for the seller. */
/**
 * The caption, once Studio's box is there. False when it never took it cleanly; the
 * video is in by then. The file name is waited for about 15 s, in case TikTok stops writing it.
 */
async function fillTikTokCaption(tabId, caption, filename) {
  let refused = 0;
  for (let i = 0; i < 40 && refused < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: TikTokWeb.pageFillCaption,
      args: [caption, filename, i >= 10]
    });
    if (frame && frame.result && frame.result.state === 'READY') return true;
    if (frame && frame.result && frame.result.state === 'LEFTOVER') return false;
    if (frame && frame.result && frame.result.state === 'NOT_TAKEN') refused++;
  }
  return false;
}

/** One of Studio's fields, asked for again while the page is not ready. Its last state; it never presses Schedule or Post. */
async function fillStudioStep(tabId, func, args, whole = false) {
  let state = 'NOT_SET';
  try {
    for (let i = 0; i < 30; i++) {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
      state = (frame && frame.result && frame.result.state) || 'NOT_SET';
      if (state !== 'WAIT') return whole ? frame.result : state;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  } catch (e) {
    console.warn('TikTok Studio', e);
  }
  if (whole) return null;
  return state === 'WAIT' ? 'NOT_SET' : state;
}

async function sendToTikTokStudio({ base64, filename, caption, productId, at, aiLabel, account }) {
  if (!base64) return { ok: false, error: 'No video to send' };
  try {
    const tab = await chrome.tabs.create({ url: 'https://www.tiktok.com/tiktokstudio/upload', active: true });
    await awaitTabLoad(tab.id);
    // Nothing goes in under the wrong account: TikTok cannot be told which to use from here.
    if (account) {
      const who = await fillStudioStep(tab.id, TikTokWeb.pageReadStudioPosts, [0], true);
      if (who && who.username && who.username.toLowerCase() !== String(account).toLowerCase()) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        return { ok: false, state: 'WRONG_ACCOUNT', signedIn: who.username, error: `This Chrome is signed in to TikTok as @${who.username}, not @${account}. Choose @${who.username}, or open ProfitLens in the Chrome profile for @${account}.` };
      }
    }
    for (let i = 0; i < TIKTOK_WEB_POLLS; i++) {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: TikTokWeb.pageFillUpload,
        args: [base64, filename || 'profitlens-video.mp4']
      });
      if (frame && frame.result && frame.result.state === 'READY') {
        const captionFilled = caption ? await fillTikTokCaption(tab.id, caption, filename) : false;
        return {
          ok: true,
          captionFilled,
          product: productId ? await fillStudioStep(tab.id, TikTokWeb.pageAddProduct, [productId]) : null,
          schedule: at ? await fillStudioStep(tab.id, TikTokWeb.pageSetSchedule, [at]) : null,
          aiLabel: aiLabel ? await fillStudioStep(tab.id, TikTokWeb.pageSetAiLabel, []) : null
        };
      }
      await new Promise((resolve) => setTimeout(resolve, TIKTOK_WEB_POLL_MS));
    }
    return { ok: false, error: 'TikTok Studio’s upload box did not appear. Are you signed in to TikTok in this Chrome?' };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

function readCreatorVideos(text) {
  const username = TikTokWeb.usernameOf(text);
  if (!username) return { ok: false, error: 'Type the creator’s TikTok username, like @name' };
  return readTikTokPage(`https://www.tiktok.com/@${username}`, TikTokWeb.pageReadCreator, []);
}

function readTikTokVideoFile(text) {
  const url = TikTokWeb.videoUrlOf(text);
  if (!url) return { ok: false, error: 'That is not a TikTok link' };
  return readTikTokPage(url, TikTokWeb.pageReadVideoFile, [TikTokWeb.MAX_FILE_BYTES]);
}

const MAX_COVER_BYTES = 1024 * 1024;

function readTikTokVideoCover(text) {
  const url = TikTokWeb.videoUrlOf(text);
  if (!url) return { ok: false, error: 'That is not a TikTok link' };
  return readTikTokPage(url, TikTokWeb.pageReadVideoCover, [MAX_COVER_BYTES]);
}

const STUDIO_POSTS_PAGES = 2;

/**
 * How soon TikTok Studio may be opened again after a read, whoever asks (a run, ProfitLens's
 * Make & post, the always-on PC). Each read opens a Studio tab, and Chrome on the P50 has to
 * bring it forward to load it, so asks from several places made it pop up every few minutes
 * (7 Nov 2026). The always-on PC asks every 30 minutes; this is a little under that.
 */
const STUDIO_READ_GAP_MS = 25 * 60_000;

/** Whether a Studio read may go ahead now, given when the last one started. */
function studioReadDue(lastAt, now) {
  return !(lastAt > 0) || now - lastAt >= STUDIO_READ_GAP_MS || now < lastAt;
}

async function readTikTokStudioPosts() {
  const now = Date.now();
  const { studioReadAt = 0 } = await chrome.storage.local.get('studioReadAt');
  if (!studioReadDue(studioReadAt, now)) {
    return { ok: false, recent: true, error: `TikTok Studio was read ${Math.round((now - studioReadAt) / 60_000)} min ago` };
  }
  await chrome.storage.local.set({ studioReadAt: now });
  const read = await readTikTokPage('https://www.tiktok.com/tiktokstudio/content', TikTokWeb.pageReadStudioPosts, [STUDIO_POSTS_PAGES]);
  // ProfitLens keeps every try with the version that made it (1.36.0).
  return Object.assign(read, { version: chrome.runtime.getManifest().version });
}

/** After a run: what TikTok Studio says is scheduled and posted, for ProfitLens. Read-only. */
async function syncTikTokStudioPosts() {
  const settings = await getPushSettings();
  if (!settings.pushToProfitLens) return;
  const session = {};
  try {
    const read = await readTikTokStudioPosts();
    if (read.recent) return;
    Object.assign(session, await ensureProfitLensTab(settings.profitLensOrigin));
    // A try that did not land is reported too, with why: until 1.36.0 it vanished, and
    // Studio's list sat a month old in ProfitLens with nothing saying so.
    const message = read.ok && read.posts.length
      ? { type: 'pushJson', endpoint: '/api/import/tiktok-studio-posts', body: { account: read.account, posts: read.posts, version: read.version, source: 'extension' } }
      : {
          type: 'pushJson',
          endpoint: '/api/tiktok-content/studio-reads',
          body: {
            state: read.state || (read.ok ? 'EMPTY' : 'ERROR'),
            step: read.about && read.about.step,
            error: read.ok ? 'TikTok Studio listed no posts' : read.error,
            version: read.version,
            source: 'extension'
          }
        };
    await chrome.tabs.sendMessage(session.tabId, message);
  } finally {
    await closePushSession(session);
  }
}

async function syncTikTokVideoLinks() {
  const settings = await getPushSettings();
  if (!settings.pushToProfitLens) return null;

  state.tiktokVideos = { status: 'running', text: 'TikTok video links: reading Seller Center…' };
  persist();
  const session = {};
  let result;
  try {
    const captured = await captureTikTokVideoLinks();
    if (!captured.ok) throw new Error(captured.error);
    Object.assign(session, await ensureProfitLensTab(settings.profitLensOrigin));
    let videos = 0;
    for (const batch of Campaigns.chunk(captured.links, VIDEO_LINKS_PER_PUSH)) {
      const res = await chrome.tabs.sendMessage(session.tabId, {
        type: 'pushJson',
        endpoint: TIKTOK_VIDEO_ENDPOINT,
        body: { sellerId: captured.sellerId, links: batch }
      });
      if (!res) throw new Error('ProfitLens did not answer');
      if (res.error) throw new Error(res.error === 'NOT_LOGGED_IN' ? 'Not logged in to ProfitLens' : res.error);
      videos += res.data.saved || 0;
    }
    result = { videos };
  } catch (e) {
    result = { error: (e && e.message) || String(e) };
  } finally {
    await closePushSession(session);
  }
  state.tiktokVideos = { status: result.error ? 'error' : 'done', text: self.SRD_TikTokVideos.summary(result) };
  persist();
  return state.tiktokVideos;
}

/* ==================================================================== *
 * CPM Voucher Hack — vouchers ProfitLens planned, created in Seller Centre
 *
 * ProfitLens's page asks (through content/profitlens.js) after the seller has
 * confirmed the preview there. The request is checked again here, then a
 * background Seller Centre tab creates the vouchers on the seller's session.
 * ==================================================================== */
const VOUCHER_URL = 'https://seller.shopee.com.my/portal/marketing/vouchers/list';

async function createVouchers(request) {
  const problems = self.SRD_Vouchers.problems(request);
  if (problems.length) return { ok: false, error: problems.join(' · '), results: [] };

  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: VOUCHER_URL, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForContentScript(tabId);
    const res = await sendToContent(tabId, { type: 'createVouchers', request });
    if (!res) return { ok: false, error: 'Seller Centre did not answer', results: [] };
    return res;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), results: [] };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

/* Campaign nomination: Seller Centre's session page, in the background, does
 * the four steps of lib/nominations.js. */
async function nominateCampaign(request) {
  const problems = self.SRD_Nominations.problems(request);
  if (problems.length) return { ok: false, step: 'check', error: problems.join(' · ') };
  return inSessionTab(request, 'nominateCampaign');
}

/* Which variations Shopee would take for a session — Add Products' own
 * check, read-only, run on the session page like a nomination. */
async function verifyNomination(request) {
  if (!request || !request.sessionId || !request.campaignId) return { ok: false, error: 'No session to check' };
  return inSessionTab(request, 'verifyNomination');
}

/* Find creators (ProfitLens): Seller Centre's Affiliate Marketing in a
 * background tab, read with the session cookie. Read-only — nothing invites,
 * collaborates or sends a sample. ProfitLens's page saves what comes back. */
const AFFILIATE_URL = 'https://seller.shopee.com.my/portal/web-seller-affiliate/homepage';

async function inAffiliateTab(type, request) {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: AFFILIATE_URL, active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForContentScript(tabId);
    const res = await sendToContent(tabId, { type, request: request || {} });
    if (!res) return { ok: false, error: 'Seller Centre did not answer' };
    if (res.error === ERR.NOT_LOGGED_IN) return { ok: false, error: 'Not logged in to Shopee Seller Centre' };
    return res;
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

function findTikTokCreators(query) {
  const q = String(query || '').trim().replace(/^@/, '');
  if (!q) return Promise.resolve({ ok: false, error: 'Nothing to search for' });
  return readTikTokPage('https://affiliate.tiktok.com/connection/creator?shop_region=MY', TikTokWeb.pageFindCreators, [q, 5]);
}

/* Seller Centre's session page in a background tab, one message to it, and
 * the tab closed whatever happened. */
async function inSessionTab(request, type) {
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: self.SRD_Nominations.sessionUrl(request), active: false });
    tabId = tab.id;
    await awaitTabLoad(tabId);
    await waitForContentScript(tabId);
    const res = await sendToContent(tabId, { type, request });
    if (!res) return { ok: false, step: 'check', error: 'Seller Centre did not answer' };
    return res;
  } catch (e) {
    return { ok: false, step: 'check', error: (e && e.message) || String(e) };
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        /* already gone */
      }
    }
  }
}

async function runExports(ids, mode) {
  if (state.running) return { ok: false, error: 'A download run is already in progress.' };

  const selected = EXPORTS.filter((ex) => ids.includes(ex.id));
  if (!selected.length) return { ok: false, error: 'Nothing selected.' };

  // A run that cannot save must never start. Ten tabs, six minutes of Shopee's
  // time and nowhere to put the results is worse than a clear refusal - and
  // there is no fallback to Downloads any more to quietly absorb it.
  const folder = await folderReady();
  if (!folder.ok) return { ok: false, error: folder.error };

  state.running = true;
  state.cancel = false;
  state.realtimeDate = await getRealtimeDate();
  // Kept in the state so old popups and stored run records still read; there
  // is only one way to run now.
  state.mode = 'furious';
  state.error = '';
  state.startedAt = Date.now();
  state.finishedAt = null;
  const startedAt = new Date();
  // Named for the day the reports cover, timed by when the run happened.
  const day = reportDay(startedAt, state.realtimeDate);
  state.folder = dateFolder(day);
  state.runFolder = runFolder(day, startedAt);
  state.results = blankResults(ids);
  state.campaigns = null;
  state.tiktokCampaigns = null;
  state.tiktokVideos = null;
  state.orderLog = [];
  state.lastOrderRequestAt = 0;
  // A stray from yesterday must not be reported against today.
  state.strays = [];
  state.lastSavedPath = '';
  state.tabIds = [];
  state.tabId = null;
  persist();
  persistRun();
  startKeepAlive();
  setBadge('…', '#ee4d2d');

  let done = 0;

  // An export covering the same day as an earlier one would download the same
  // report to the same filename and overwrite it. Mark it and skip it, rather
  // than spending minutes producing a file that cannot survive.
  const dupes = duplicateExports(
    selected.map((ex) => ex.id),
    state.realtimeDate
  );
  for (const [id, firstId] of Object.entries(dupes)) {
    const first = EXPORTS.find((e) => e.id === firstId);
    setResult(Number(id), {
      status: 'done',
      detail: `Same day as #${firstId} ${first ? first.name : ''} — one file`,
      filename: ''
    });
    done++;
  }
  const queue = selected.filter((ex) => !dupes[ex.id]);
  if (!queue.length) {
    state.running = false;
    persist();
    persistRun();
    stopKeepAlive();
    return { ok: true, done, total: selected.length };
  }

  try {
    setResult(queue[0].id, { detail: 'Checking Shopee login…' });
    await checkLogin();

    // One way to run: a tab per report, phase by phase across all of them.
    // See runFurious(). Orders are ordinary slots in it — they just collect
    // from a different page than they were requested on.
    await closeTabs([state.tabId].filter((id) => id != null));
    done += await runFurious(queue);

  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    if (state.orderLog.length) logOrder(`run ABORTED: ${describeError(e)}`);
    state.error = message;
    // Anything still queued never got its chance.
    for (const ex of selected) {
      const row = state.results[ex.id];
      if (row && (row.status === 'pending' || row.status === 'running')) {
        row.status = 'error';
        row.error = message;
        row.detail = '';
      }
    }
  }

  // Hand the Product Performance files to ProfitLens while the run folder is
  // still known. Never on a Stop: the seller asked for things to end.
  if (!state.cancel) {
    try {
      await pushAfterRun();
    } catch (_) {
      /* a push must never sink a run whose files are already saved */
    }
    try {
      await copyLastPast7(selected, startedAt);
    } catch (e) {
      state.lastPast7 = { ok: false, error: (e && e.message) || String(e) };
    }
    try {
      await syncCampaigns();
    } catch (_) {
      /* nor must the campaign calendar */
    }
    try {
      await syncTikTokCampaigns();
    } catch (_) {
      /* nor TikTok's campaign list */
    }
    try {
      await syncTikTokVideoLinks();
    } catch (_) {
      /* nor TikTok's video links */
    }
    try {
      await syncTikTokStudioPosts();
    } catch (_) {
      /* nor TikTok Studio's posts */
    }
  }

  // Write the trace while the run folder is still the target — saveFile()
  // depends on state.running and state.folder, which are cleared just below.
  //
  // Only when something went wrong. A clean run should leave the folder
  // holding reports and nothing else; the trace exists to explain a failure,
  // not to be filed alongside the data every morning.
  const ordersFailed = EXPORTS.some(
    (e) =>
      e.kind === 'order' &&
      state.results[e.id] &&
      state.results[e.id].status === 'error'
  );
  if (state.orderLog.length && (ordersFailed || state.error)) {
    try {
      const text = state.orderLog.join('\r\n') + '\r\n';
      // saveFile() hands everything after the comma to the writer as base64.
      // This used to pass URL-encoded text, which the writer could not decode,
      // so the log was never saved and the failure was silent.
      await saveFile(textDataUrl(text), 'orders-log.txt');
    } catch (_) {
      /* a missing log must never sink a run that otherwise worked */
    }
  }

  state.running = false;
  state.currentId = null;
  state.finishedAt = Date.now();
  persist();
  persistRun();
  stopKeepAlive();

  await recordHistory(selected);

  // The pin covered THIS run and nothing after it. Left set, it silently files
  // every later run under an old date - which is what happened on 23 Aug 2026,
  // when a pin set to catch up on Saturday sent Sunday's run there too.
  await chrome.storage.local.remove('realtimeDate');
  state.realtimeDate = '';

  const total = selected.length;
  await chrome.storage.local.set({
    lastRun: {
      at: state.finishedAt,
      done,
      total,
      mode: state.mode,
      folder: state.folder,
      runFolder: state.runFolder,
      error: state.error,
      path: state.lastSavedPath,
      strays: state.strays.slice(),
      results: state.results
    }
  });

  setBadge(
    done === total ? `${done}` : `${done}/${total}`,
    done === total ? '#2e7d32' : '#c62828'
  );

  // Leave tabs open when something failed so the user can look at them —
  // except on an explicit Stop, where 7 orphaned tabs are just a nuisance.
  if ((done === total && !state.error) || state.cancel) {
    await closeTabs(state.tabIds.slice());
  }

  return { ok: true, done, total };
}

/* ==================================================================== *
 * Update checking
 *
 * An unpacked extension cannot update itself the way a Web Store one does,
 * so this only ANSWERS the question "is there a newer version?". Applying it
 * happens on the options page, which can write to the extension folder once
 * the user has granted it, and then calls chrome.runtime.reload().
 * ==================================================================== */
const UPDATE_MANIFEST = 'update.json';
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

function currentVersion() {
  return chrome.runtime.getManifest().version;
}

/** "1.10.0" > "1.9.3" — numeric, segment by segment. */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// Built in, so nobody installing this has to configure anything. Overridable
// from the options page only if the repo ever moves.
const DEFAULT_UPDATE_SOURCE = {
  owner: 'anson81',
  repo: 'Shopee-CPM-Report-Downloader',
  branch: 'main'
};

async function getUpdateConfig() {
  const { updateSource } = await chrome.storage.local.get('updateSource');
  if (updateSource && updateSource.owner && updateSource.repo) return updateSource;
  return DEFAULT_UPDATE_SOURCE;
}

function rawUrl(cfg, file) {
  const branch = cfg.branch || 'main';
  // raw.githubusercontent caches for a few minutes; bust it.
  return (
    `https://raw.githubusercontent.com/${cfg.owner}/${cfg.repo}/${branch}/` +
    `${file}?t=${Date.now()}`
  );
}

async function checkUpdate(force) {
  const cfg = await getUpdateConfig();
  const current = currentVersion();
  if (!cfg) return { ok: true, configured: false, current };

  const { updateCache } = await chrome.storage.local.get('updateCache');
  if (
    !force &&
    updateCache &&
    Date.now() - updateCache.at < CHECK_INTERVAL_MS &&
    updateCache.current === current
  ) {
    return { ...updateCache, ok: true, configured: true, cached: true };
  }

  let remote;
  try {
    const res = await fetch(rawUrl(cfg, UPDATE_MANIFEST), { cache: 'no-store' });
    if (!res.ok) {
      return {
        ok: false,
        configured: true,
        current,
        error:
          res.status === 404
            ? `No ${UPDATE_MANIFEST} found in ${cfg.owner}/${cfg.repo}.`
            : `GitHub returned HTTP ${res.status}.`
      };
    }
    remote = await res.json();
  } catch (e) {
    return {
      ok: false,
      configured: true,
      current,
      error: `Could not reach GitHub: ${(e && e.message) || e}`
    };
  }

  if (!remote || !remote.version) {
    return { ok: false, configured: true, current, error: `${UPDATE_MANIFEST} has no "version".` };
  }

  const result = {
    configured: true,
    current,
    latest: String(remote.version),
    hasUpdate: compareVersions(remote.version, current) > 0,
    notes: Array.isArray(remote.notes) ? remote.notes : [],
    files: Array.isArray(remote.files) ? remote.files : [],
    at: Date.now()
  };
  await chrome.storage.local.set({ updateCache: result });
  return { ...result, ok: true };
}

/* ==================================================================== *
 * Messaging
 * ==================================================================== */
async function handle(msg, sender) {
  switch (msg.type) {
    case 'getExports': {
      const realtimeDate = await getRealtimeDate();
      const spans = exportDates(new Date(), realtimeDate);
      const dupes = duplicateExports(EXPORTS.map((e) => e.id), realtimeDate);
      // The popup asks this every time it opens, so it can refuse to offer a
      // run it knows cannot save.
      const ready = await folderReady();
      const now = new Date();
      return {
        ok: true,
        realtimeDate,
        folderReady: ready.ok,
        folderTrouble: ready.ok ? '' : ready.error,
        folder: `${ROOT_FOLDER}/${runFolder(reportDay(now, realtimeDate), now)}`,
        exports: EXPORTS.map((e) => ({
          id: e.id,
          name: e.name,
          date: dateLabel(spans[e.id]),
          pinned: !!(spans[e.id] && spans[e.id].pinned),
          duplicateOf: dupes[e.id] || null
        }))
      };
    }

    // From ProfitLens's page, via content/profitlens.js. Only from that script:
    // a Seller Centre page or anything else cannot ask for vouchers.
    case 'createVouchers': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Vouchers can only be requested from ProfitLens' };
      return createVouchers(msg.request);
    }

    // Same rule: only ProfitLens's own page may ask.
    case 'nominateCampaign': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, step: 'check', error: 'Nominations can only be requested from ProfitLens' };
      return nominateCampaign(msg.request);
    }
    case 'verifyNomination': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Checks can only be requested from ProfitLens' };
      return verifyNomination(msg.request);
    }

    // ProfitLens's "Read now" on its TikTok campaigns page. Read-only; the
    // page sends the list to its own API.
    case 'readTikTokCampaigns': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Only ProfitLens can ask for this' };
      return captureTikTokCampaigns();
    }

    // ProfitLens's video player, when a video's link has run out. Read-only;
    // the page sends the links to its own API.
    case 'findCreators':
    case 'sendToTikTokStudio':
    case 'readCreatorVideos':
    case 'readTikTokVideoCover':
    case 'readTikTokStudioPosts':
    case 'readTikTokVideoFile': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Only ProfitLens can ask for this' };
      if (msg.type === 'findCreators') return findCreators(msg.query);
      if (msg.type === 'sendToTikTokStudio') return sendToTikTokStudio(msg);
      if (msg.type === 'readTikTokVideoCover') return readTikTokVideoCover(msg.url);
      if (msg.type === 'readTikTokStudioPosts') return readTikTokStudioPosts();
      return msg.type === 'readCreatorVideos' ? readCreatorVideos(msg.username) : readTikTokVideoFile(msg.url);
    }

    // Find creators, from ProfitLens's page. Read-only; the page saves the rows itself.
    case 'findShopeeCreators':
    case 'readShopeeConversions':
    case 'findTikTokCreators': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Only ProfitLens can ask for this' };
      if (msg.type === 'findTikTokCreators') return findTikTokCreators(msg.query);
      if (msg.type === 'findShopeeCreators') return inAffiliateTab('readKolCreators', msg.request);
      return inAffiliateTab('readAffiliateConversions', msg.request);
    }

    case 'readTikTokVideoLinks': {
      const from = sender && sender.url ? sender.url : '';
      const settings = await getPushSettings();
      const allowed = [settings.profitLensOrigin, 'https://profitlens.my', 'http://localhost', 'http://127.0.0.1'].filter(Boolean);
      if (!allowed.some((o) => from.startsWith(o))) return { ok: false, error: 'Only ProfitLens can ask for this' };
      return captureTikTokVideoLinks();
    }

    case 'getHistory': {
      const { history = [] } = await chrome.storage.local.get('history');
      return { ok: true, history };
    }

    // Everything the Options page needs for "Copy diagnostics", gathered here
    // because the worker is the only side that can see the run history and the
    // sightings above. The formatting lives in lib/diagnostics.js so it can be
    // tested without a browser.
    case 'getDiagnostics': {
      const stored = await chrome.storage.local.get(['history', 'updateSource', 'updateCache']);
      const push = await getPushSettings();
      return {
        ok: true,
        report: Diagnostics.buildReport({
          now: Date.now(),
          extension: {
            name: chrome.runtime.getManifest().name,
            version: currentVersion(),
            id: chrome.runtime.id
          },
          browser: navigator.userAgent,
          platform: (navigator.userAgentData && navigator.userAgentData.platform) || '',
          folder: {
            chosen: msg.reportsFolder === true,
            name: msg.reportsFolderName || '',
            extensionFolderGranted: msg.extensionFolderGranted === true
          },
          updateSource: stored.updateSource || null,
          updateInfo: stored.updateCache || null,
          otherExtensions: Array.from(otherDownloaders.values())
            .sort((a, b) => b.lastAt - a.lastAt),
          workerStartedAt,
          history: stored.history || [],
          historyLimit: 5,
          // Same two lines the SiteGiant twin reports, worded the same.
          notes: [
            'ProfitLens origin: ' + push.profitLensOrigin,
            'Push to ProfitLens: ' + (push.pushToProfitLens ? 'on' : 'off'),
            'Campaign calendar, last run: ' + (((stored.history || [])[0] || {}).campaigns || '(not sent yet)'),
            'Last Past 7 Days, last run: ' + (((stored.history || [])[0] || {}).lastPast7 || '(none)')
          ]
        })
      };
    }

    case 'clearHistory':
      await chrome.storage.local.remove('history');
      return { ok: true };

    case 'setRealtimeDate': {
      const value = parseYmd(msg.date) ? msg.date : '';
      await chrome.storage.local.set({ realtimeDate: value });
      state.realtimeDate = await getRealtimeDate();
      return { ok: true, realtimeDate: state.realtimeDate };
    }

    case 'checkUpdate':
      return checkUpdate(!!msg.force);

    case 'openOptions':
      chrome.runtime.openOptionsPage();
      return { ok: true };

    case 'setMorningRefresh': {
      await chrome.storage.local.set({ morningRefresh: !!msg.on });
      await chrome.alarms.clear(Morning.MORNING_ALARM);
      await ensureMorningAlarm();
      const alarm = await chrome.alarms.get(Morning.MORNING_ALARM);
      return { ok: true, on: !!msg.on, next: alarm ? alarm.scheduledTime : null };
    }

    case 'getMorning': {
      const { morningLast } = await chrome.storage.local.get('morningLast');
      const alarm = await chrome.alarms.get(Morning.MORNING_ALARM);
      return { ok: true, on: await morningEnabled(), last: morningLast || null, next: alarm ? alarm.scheduledTime : null };
    }

    case 'getState': {
      const stored = await chrome.storage.local.get('lastRun');
      if (!state.running) setBadge(''); // the user has seen the result
      return { ok: true, state: publicState(), lastRun: stored.lastRun || null };
    }

    case 'run':
      // Deliberately not awaited: the popup must not block for minutes, and it
      // may be closed at any moment. Progress lives in chrome.storage.
      runExports(
        msg.ids && msg.ids.length ? msg.ids : EXPORTS.map((e) => e.id),
        msg.mode
      ).catch((err) => {
        state.running = false;
        state.error = (err && err.message) || String(err);
        persist();
      });
      return { ok: true, started: true };

    case 'cancel':
      state.cancel = true;
      state.error = ERR.CANCELLED;
      persist();
      return { ok: true };

    case 'heartbeat':
      return { ok: true, cancel: state.cancel };

    case 'progress':
      if (state.currentId != null) setResult(state.currentId, { detail: msg.text });
      return { ok: true };

    case 'armDownload':
      state.watch = { armed: true, capturedId: null, capturedName: '' };
      // Awaited, not fired and forgotten: the click that triggers the download
      // comes immediately after this reply, and the filename listener may be
      // reading this back from a worker that restarted in between.
      await persistRun();
      return { ok: true };

    // The content script has read the report's real name off the page; use it
    // to rescue any download Chrome would otherwise call "download (2).csv".
    case 'expectName':
      state.expectedName = basename(msg.name || '') || '';
      await persistRun();
      return { ok: true };

    case 'checkDownload':
      return {
        ok: true,
        captured: state.watch.capturedId != null,
        filename: state.watch.capturedName
      };

    case 'saveFile':
      return saveFile(msg.dataUrl, msg.filename);

    // The popup's "Send again" for the campaign calendar.
    case 'syncCampaigns':
      if (state.running) return { ok: false, error: 'Wait for the run to finish.' };
      return { ok: true, campaigns: await syncCampaigns() };

    case 'syncTikTokCampaigns':
      if (state.running) return { ok: false, error: 'Wait for the run to finish.' };
      return { ok: true, campaigns: await syncTikTokCampaigns() };

    case 'pushReport':
      if (state.running) return { ok: false, error: 'Wait for the run to finish.' };
      return pushFromLastRun(Number(msg.id));

    default:
      return { ok: false, error: `Unknown message: ${msg.type}` };
  }
}


/* ==================================================================== *
 * Morning refresh — see lib/morning.js
 *
 * One alarm a day runs the four Product Performance reports and pushes them,
 * so ProfitLens's Product Health is never days behind for want of a click.
 * Every attempt, run or skipped, is kept as `morningLast` for the popup.
 * ==================================================================== */
async function morningEnabled() {
  const { morningRefresh } = await chrome.storage.local.get('morningRefresh');
  return morningRefresh !== false; // on unless turned off in Settings
}

async function ensureMorningAlarm() {
  if (!(await morningEnabled())) {
    await chrome.alarms.clear(Morning.MORNING_ALARM);
    return;
  }
  const existing = await chrome.alarms.get(Morning.MORNING_ALARM);
  if (existing) return;
  await chrome.alarms.create(Morning.MORNING_ALARM, {
    when: Morning.nextMorning(Date.now()),
    periodInMinutes: 24 * 60
  });
}

async function recordMorning(entry) {
  const last = Object.assign({ at: Date.now(), day: Morning.mytDay(Date.now()) }, entry);
  await chrome.storage.local.set({ morningLast: last });
  if (!last.ok && last.reason !== 'busy' && last.reason !== 'off') setBadge('!', '#c62828');
  return last;
}

/** One attempt. Never throws: the alarm listener has nobody to tell. */
async function runMorning(trigger) {
  try {
    if (!(await morningEnabled())) return recordMorning({ ok: false, reason: 'off', trigger });
    if (state.running) return recordMorning({ ok: false, reason: 'busy', trigger });
    const folder = await folderReady();
    if (!folder.ok) return recordMorning({ ok: false, reason: 'folder', trigger, detail: folder.reason });
    const res = await runExports(Morning.MORNING_IDS, 'furious');
    const outcome = Morning.morningOutcome({
      refusal: res && res.ok === false ? res : null,
      folderOk: true,
      runError: state.error,
      loginError: ERR.NOT_LOGGED_IN,
      done: (res && res.done) || 0,
      total: (res && res.total) || Morning.MORNING_IDS.length
    });
    return recordMorning(Object.assign({ trigger, done: res && res.done, total: res && res.total }, outcome));
  } catch (e) {
    return recordMorning({ ok: false, reason: 'error', trigger, detail: (e && e.message) || String(e) });
  }
}

/** Chrome was closed at the hour, or the alarm was lost: catch up once. */
async function morningCatchUp() {
  if (!(await morningEnabled())) return;
  const { morningLast } = await chrome.storage.local.get('morningLast');
  if (Morning.morningDue(Date.now(), morningLast && morningLast.day)) await runMorning('startup');
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === Morning.MORNING_ALARM) runMorning('alarm');
});

chrome.runtime.onStartup.addListener(() => {
  ensureMorningAlarm().then(morningCatchUp, () => {});
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Addressed to the offscreen writer, not to us. sendMessage() reaches every
  // context in the extension, including this one, and whichever answers first
  // wins. Without this the worker could reply "unknown command" while the file
  // was being written perfectly well a few lines away.
  //
  // The `!msg.type` check below happens to cover today's writer messages, which
  // carry `target` and no `type`. That is luck, not a guard: add a `type` to
  // one of them and it breaks silently.
  if (msg && msg.target === 'offscreen-writer') return undefined;

  if (!msg || !msg.type) return false;
  handle(msg, sender).then(
    (res) => sendResponse(res),
    (err) => sendResponse({ ok: false, error: (err && err.message) || String(err) })
  );
  return true; // async response
});

chrome.runtime.onInstalled.addListener((details) => {
  setBadge('', '#ee4d2d');
  // Record what we just moved to, so the popup can say "Updated to v1.1.0".
  chrome.storage.local.set({
    installInfo: {
      version: currentVersion(),
      reason: details && details.reason,
      previous: details && details.previousVersion,
      at: Date.now()
    }
  });
  chrome.storage.local.remove('updateCache'); // force a fresh check
  ensureMorningAlarm().catch(() => {});
  // A run cannot survive an extension reload; clear any stale "running" flag.
  chrome.storage.local.get('runState').then((s) => {
    if (s.runState && s.runState.running) {
      chrome.storage.local.set({
        runState: Object.assign({}, s.runState, {
          running: false,
          error: 'The extension was reloaded before the run finished.'
        })
      });
    }
  });
});

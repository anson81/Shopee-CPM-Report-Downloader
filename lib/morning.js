/**
 * Morning refresh: the Product Performance reports, every day, without a click.
 *
 * ProfitLens's Product Health only moves when this extension pushes a new
 * Product Performance file, and until Dec 2026 that happened only when Anson
 * pressed Run: the page sat on 3 Dec numbers until 8 Dec. So once a day, at
 * MORNING_HOUR Malaysian time, the background worker runs just the four
 * reports Product Health reads and pushes them like any other run.
 *
 * Chrome's own alarm does the timing. Alarms can be lost on a browser restart,
 * and do not fire while Chrome is closed, so the worker also asks morningDue()
 * when Chrome starts: past the hour and no attempt today means run now.
 *
 * Nothing here is forced. A run already going, a reports folder that needs
 * allowing again, or a Shopee login that has lapsed all end in a recorded
 * reason the popup shows — never in a fallback to the Downloads folder.
 *
 * Pure: no `chrome`, no DOM. tools/test-morning.js loads this file alone.
 */
'use strict';

(function (root) {
  const MYT_MS = 8 * 60 * 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** 10:00 MYT: Shopee has finished yesterday's numbers by then. */
  const MORNING_HOUR = 10;
  const MORNING_ALARM = 'morning-refresh';

  /**
   * Past 7 Days, By Week (the week before), Past 30 Days and By Month (last
   * full month): the four spans Product Health compares (productHealth.js
   * pickPeriods on the ProfitLens side).
   */
  const MORNING_IDS = [4, 5, 8, 11];

  /** "2026-12-08" — the Malaysian calendar day of an instant. */
  function mytDay(ms) {
    return new Date(ms + MYT_MS).toISOString().slice(0, 10);
  }

  /** The next MORNING_HOUR:00 MYT strictly after `nowMs`. */
  function nextMorning(nowMs, hour) {
    const h = hour == null ? MORNING_HOUR : hour;
    const dayStart = Date.parse(mytDay(nowMs) + 'T00:00:00Z') - MYT_MS;
    let at = dayStart + h * 60 * 60 * 1000;
    if (at <= nowMs) at += DAY_MS;
    return at;
  }

  /** Should a run start now? Past the hour today, and none tried yet today. */
  function morningDue(nowMs, lastDay, hour) {
    const h = hour == null ? MORNING_HOUR : hour;
    const mytHour = new Date(nowMs + MYT_MS).getUTCHours();
    return mytHour >= h && lastDay !== mytDay(nowMs);
  }

  /** The popup's line for a morning that did not run, or ran with trouble. */
  const MORNING_REASONS = {
    off: 'Morning refresh is off (Settings).',
    busy: 'Skipped: another run was going. That run sends the reports instead.',
    folder: 'Skipped: Chrome needs you to allow the reports folder again (Settings).',
    login: 'Shopee was not logged in. Log in to Seller Centre; it tries again tomorrow, or press Run.',
    failed: 'Some reports failed. Press Run to try again.',
    error: 'The morning run stopped with an error. Press Run to try again.'
  };

  /**
   * What one attempt comes to, from what runExports() gave back and the run
   * state it left. `refusal` is runExports' own { ok: false, error } before
   * anything started.
   */
  function morningOutcome({ refusal, folderOk, runError, done, total, loginError }) {
    if (refusal) return { ok: false, reason: folderOk === false ? 'folder' : 'error' };
    if (runError && runError === loginError) return { ok: false, reason: 'login' };
    if (runError) return { ok: false, reason: 'error' };
    if (done < total) return { ok: false, reason: 'failed' };
    return { ok: true, reason: '' };
  }

  function morningLine(last, formatWhen) {
    if (!last) return '';
    const when = formatWhen ? formatWhen(last.at) : new Date(last.at).toISOString();
    if (last.ok) return `Morning refresh: ${when} ✓ sent to ProfitLens`;
    return `Morning refresh (${when}): ${MORNING_REASONS[last.reason] || MORNING_REASONS.error}`;
  }

  root.Morning = {
    MORNING_HOUR,
    MORNING_ALARM,
    MORNING_IDS,
    MORNING_REASONS,
    mytDay,
    nextMorning,
    morningDue,
    morningOutcome,
    morningLine
  };
})(typeof self !== 'undefined' ? self : globalThis);

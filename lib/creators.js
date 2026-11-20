/**
 * Find creators (ProfitLens, 20 Nov 2026) — the pure part of the Shopee reads.
 *
 * Seller Centre → Affiliate Marketing answers these to a plain request with
 * the session cookie (recorded 20 Nov 2026):
 *   POST /api/v3/affiliateplatform/creator/list          — KOL Marketplace
 *   GET  /api/v3/affiliateplatform/conversion/report/list — Conversion Report
 * Read-only: nothing here invites, collaborates or sends a sample.
 */
(function (root) {
  'use strict';

  const KOL_PAGE = 50;
  const KOL_MAX_PAGES = 5;
  const CONVERSION_PAGE = 50;
  const CONVERSION_MAX_PAGES = 20;
  const GAP_MS = 1100;

  function uuid() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => Math.floor(Math.random() * 16).toString(16));
  }

  /** The body the KOL Marketplace page sends, with its category and sample filters. */
  function kolBody(request, offset) {
    const ids = (request && Array.isArray(request.categoryIds) ? request.categoryIds : []).map(Number).filter(Number.isFinite);
    const body = { offset, page_type: 'ams_kol_marketplace', limit: KOL_PAGE, request_id: uuid(), is_liked_kol: false, show_meta_link: 1 };
    if (ids.length) body.category_id_list = ids;
    if (request && request.goodFulfillment) body.is_good_fulfillment = true;
    return body;
  }

  /** The Conversion Report for [fromSec, toSec], one page. */
  function conversionUrl(fromSec, toSec, page) {
    return `/api/v3/affiliateplatform/conversion/report/list?page_num=${page}&page_size=${CONVERSION_PAGE}&purchase_time_s=${fromSec}&purchase_time_e=${toSec}`;
  }

  /** The last `days` days, ending now, in Shopee's seconds. */
  function conversionWindow(days, now) {
    const to = Math.floor((now || Date.now()) / 1000);
    return { from: to - days * 86400, to };
  }

  const ITEM_KEYS = ['item_id', 'item_name', 'actual_amount', 'refunded_amount', 'qty', 'expense', 'capped_brand_commission', 'global_category_lv1_id', 'brand_commission_rate'];

  /** Only what ProfitLens needs from a conversion: the order, the affiliate, the money. Never the buyer. */
  function slimConversion(row) {
    return {
      order_id: row.order_id,
      affiliate_id: row.affiliate_id,
      user_id: row.user_id,
      shopee_username: row.shopee_username,
      display_name: row.display_name,
      purchase_time: row.purchase_time,
      order_status: row.order_status,
      items: (row.items || []).map((it) => {
        const out = {};
        for (const k of ITEM_KEYS) if (it[k] !== undefined) out[k] = it[k];
        return out;
      }),
    };
  }

  root.SRD_Creators = { KOL_PAGE, KOL_MAX_PAGES, CONVERSION_PAGE, CONVERSION_MAX_PAGES, GAP_MS, kolBody, conversionUrl, conversionWindow, slimConversion };
})(typeof self !== 'undefined' ? self : globalThis);

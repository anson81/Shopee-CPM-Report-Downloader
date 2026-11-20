/**
 * Find creators' pure part, checked against what Seller Centre sent and
 * answered on 20 Nov 2026 (KOL Marketplace, Conversion Report).
 *
 * Run: node tools/test-creators.js
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const sandbox = { Math, crypto: { randomUUID: () => 'f906cb2c-b8bc-4389-8961-fb21480d0ef8' } };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(ROOT, 'lib', 'creators.js'), 'utf8'), sandbox);
const C = sandbox.SRD_Creators;
const plain = (v) => JSON.parse(JSON.stringify(v));

test('kolBody is the body the KOL Marketplace page sends, filters included', () => {
  assert.deepStrictEqual(plain(C.kolBody({ categoryIds: [100017], goodFulfillment: true }, 0)), {
    offset: 0, page_type: 'ams_kol_marketplace', limit: 50, request_id: 'f906cb2c-b8bc-4389-8961-fb21480d0ef8',
    is_liked_kol: false, show_meta_link: 1, category_id_list: [100017], is_good_fulfillment: true,
  });
  const plainBody = plain(C.kolBody({}, 100));
  assert.strictEqual(plainBody.offset, 100);
  assert.strictEqual('category_id_list' in plainBody, false);
  assert.strictEqual('is_good_fulfillment' in plainBody, false);
});

test('conversionUrl asks one page of the Conversion Report for a window', () => {
  assert.strictEqual(
    C.conversionUrl(1792512000, 1795103999, 2),
    '/api/v3/affiliateplatform/conversion/report/list?page_num=2&page_size=50&purchase_time_s=1792512000&purchase_time_e=1795103999'
  );
  const w = C.conversionWindow(60, 1795103999000);
  assert.strictEqual(w.to - w.from, 60 * 86400);
});

test('slimConversion keeps the order, the affiliate and the money, and drops everything else', () => {
  const row = {
    order_id: '261119P9J26UW2', affiliate_id: '12372110072', user_id: '57277211', shopee_username: 'faizandasuki', display_name: 'Mohd Faizan',
    purchase_time: 1795066986, order_status: 'PAID', buyer_username: 'someone', buyer_address: 'x', avatar: 'a',
    items: [{ item_id: '41977978057', item_name: 'Akira', actual_amount: 2790000, refunded_amount: 0, qty: 1, expense: '75000', img_code: 'img', global_category_lv1_id: 100017 }],
  };
  const slim = plain(C.slimConversion(row));
  assert.strictEqual(slim.order_id, '261119P9J26UW2');
  assert.strictEqual(slim.items[0].expense, '75000');
  assert.strictEqual(JSON.stringify(slim).includes('buyer'), false);
  assert.strictEqual('img_code' in slim.items[0], false);
});

/**
 * TikTok pages for ProfitLens's Find a video (2 Nov 2026): Affiliate Center's
 * creator search, a creator's page and one video's file, in a background tab of
 * the seller's own signed-in browser, read-only; and filling TikTok Studio's
 * upload box for the seller to post. Asked for by the seller from ProfitLens;
 * never in a run. A verification page or TikTok's rate limit is reported, not
 * worked around.
 *
 * pageRead* run inside the TikTok tab (chrome.scripting, MAIN world), so they
 * use nothing from outside themselves.
 */
(function (root) {
  'use strict';

  const MAX_FILE_BYTES = 40 * 1024 * 1024;

  /** "@name", "name" or a profile link -> the username, or null. */
  function usernameOf(text) {
    const s = String(text || '').trim();
    const inUrl = s.match(/tiktok\.com\/@([\w.]{2,30})/i);
    if (inUrl) return inUrl[1];
    const bare = s.replace(/^@/, '');
    return /^[\w.]{2,30}$/.test(bare) ? bare : null;
  }

  /** The canonical page of a video link (short links are left for TikTok to redirect). */
  function videoUrlOf(text) {
    const s = String(text || '').trim();
    if (!/^https:\/\/([a-z]+\.)?tiktok\.com\//i.test(s)) return null;
    return s.split('?')[0];
  }

  /** What is on a creator's page now; `state` says when there is nothing to read yet. */
  function pageReadCreator() {
    const title = document.title || '';
    if (document.querySelector('#captcha-verify-container, .captcha-disable-scroll')) return { state: 'VERIFY' };
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (!el) return { state: title === 'www.tiktok.com' ? 'LIMITED' : 'WAIT' };
    let detail = null;
    try {
      detail = JSON.parse(el.textContent).__DEFAULT_SCOPE__['webapp.user-detail'];
    } catch (_) {
      return { state: 'WAIT' };
    }
    if (!detail || detail.statusCode) return { state: 'NOT_FOUND' };
    const user = (detail.userInfo && detail.userInfo.user) || {};
    const stats = (detail.userInfo && detail.userInfo.stats) || {};
    const videos = [...document.querySelectorAll('[data-e2e="user-post-item"]')].slice(0, 30).map((item) => {
      const link = item.querySelector('a[href*="/video/"]');
      const img = item.querySelector('img');
      const views = item.querySelector('[data-e2e="video-views"]');
      return {
        id: link ? link.href.split('/video/')[1].split('?')[0] : null,
        url: link ? link.href.split('?')[0] : null,
        title: img ? img.alt || '' : '',
        cover: img ? img.src || '' : '',
        views: views ? views.innerText : '',
      };
    });
    return {
      state: videos.length || stats.videoCount === 0 ? 'READY' : 'WAIT',
      username: user.uniqueId || '',
      nickname: user.nickname || '',
      videoCount: stats.videoCount || 0,
      videos: videos.filter((v) => v.id),
    };
  }

  /** One video's page, then its file as base64 (a message cannot carry bytes). */
  async function pageReadVideoFile(maxBytes) {
    if (document.querySelector('#captcha-verify-container, .captcha-disable-scroll')) return { state: 'VERIFY' };
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (!el) return { state: document.title === 'www.tiktok.com' ? 'LIMITED' : 'WAIT' };
    let detail = null;
    try {
      detail = JSON.parse(el.textContent).__DEFAULT_SCOPE__['webapp.video-detail'];
    } catch (_) {
      return { state: 'WAIT' };
    }
    if (!detail) return { state: 'WAIT' };
    const item = detail.itemInfo && detail.itemInfo.itemStruct;
    if (detail.statusCode || !item) return { state: 'NOT_FOUND' };
    const address = (item.video && (item.video.playAddr || item.video.downloadAddr)) || '';
    const about = {
      id: String(item.id || ''),
      title: item.desc || '',
      username: (item.author && item.author.uniqueId) || '',
      durationSec: (item.video && item.video.duration) || null,
    };
    if (!address) return { state: 'NO_ADDRESS', ...about };
    const res = await fetch(address, { credentials: 'include' });
    if (!res.ok) return { state: 'NO_FILE', status: res.status, ...about };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) return { state: 'TOO_LARGE', ...about };
    let text = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) text += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return { state: 'READY', ...about, mimeType: 'video/mp4', size: bytes.length, base64: btoa(text) };
  }

  /**
   * One video's page, then its cover as base64 and its caption, for the wishlist.
   * Only ever reads: tiktok.com answers a server with a bot check, but not a person's
   * Chrome (3 Nov 2026), and the page itself can fetch the picture.
   */
  async function pageReadVideoCover(maxBytes) {
    if (document.querySelector('#captcha-verify-container, .captcha-disable-scroll')) return { state: 'VERIFY' };
    const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    if (!el) return { state: document.title === 'www.tiktok.com' ? 'LIMITED' : 'WAIT' };
    let detail = null;
    try {
      detail = JSON.parse(el.textContent).__DEFAULT_SCOPE__['webapp.video-detail'];
    } catch (_) {
      return { state: 'WAIT' };
    }
    if (!detail) return { state: 'WAIT' };
    const item = detail.itemInfo && detail.itemInfo.itemStruct;
    if (detail.statusCode || !item) return { state: 'NOT_FOUND' };
    const cover = item.video && (item.video.cover || item.video.originCover);
    if (!cover) return { state: 'NO_FILE' };
    const res = await fetch(cover);
    if (!res.ok) return { state: 'NO_FILE', status: res.status };
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) return { state: 'TOO_LARGE' };
    let text = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) text += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return { state: 'READY', title: item.desc || '', username: (item.author && item.author.uniqueId) || '', base64: btoa(text) };
  }

  /**
   * Affiliate Center's creator search, in its own tab: names and @handles, each
   * creator's figures and top videos with real file addresses, including the
   * selling videos tiktok.com leaves empty (read live 2 Nov 2026). Sent through
   * the page's XMLHttpRequest, which the page signs itself. Read-only: this is
   * what its Find creators box asks; nothing here invites or messages anyone.
   */
  function pageFindCreators(query, pages) {
    const sellerId = new URLSearchParams(location.search).get('shop_id');
    // The page redirects to /affiliate/creator?…&shop_id= once it has loaded.
    if (!sellerId) return Promise.resolve({ state: /login|signin/i.test(location.pathname) ? 'NO_AFFILIATE' : 'WAIT' });
    const value = (f) => (f && f.value !== undefined ? f.value : null);
    const CONTACT = /phone|email|whatsapp|line_id|contact|wechat/i;
    const want = Math.max(1, Math.min(5, Number(pages) || 1));
    const one = (page) =>
      new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open('POST', `/api/v1/oec/affiliate/creator/marketplace/find?user_language=en&aid=4331&app_name=i18n_ecom_alliance&device_platform=web&oec_seller_id=${sellerId}&shop_region=MY`);
        x.setRequestHeader('Content-Type', 'application/json');
        x.withCredentials = true;
        x.onerror = () => resolve(null);
        x.onload = () => {
          let j = null;
          try {
            j = JSON.parse(x.responseText);
          } catch (_) {
            /* reported below */
          }
          resolve(j && j.code === 0 ? j : null);
        };
        x.send(JSON.stringify({ query, pagination: { size: 12, page }, query_type: 1, filter_params: {}, algorithm: 1 }));
      });
    return (async () => {
      const links = [];
      const creators = [];
      for (let page = 0; page < want; page++) {
        if (page) await new Promise((r) => setTimeout(r, 1100));
        const j = await one(page);
        if (!j) {
          if (page === 0) return { state: 'NO_AFFILIATE' };
          break;
        }
        const list = j.creator_profile_list || [];
        for (const c of list) {
          const handle = value(c.handle) || '';
          const videos = (value(c.top_video_data) || []).map((t) => {
            const v = t.video || {};
            const info = (v.video_infos || [])[0] || {};
            // item_id is TikTok's id. video.id is Affiliate Center's own code and post_url is the
            // cover picture (read live 3 Nov 2026), so neither makes a link.
            const id = /^\d+$/.test(String(t.item_id || '')) ? String(t.item_id) : '';
            const hasFile = Boolean(id && info.main_url && info.url_expire);
            if (hasFile) {
              links.push({ videoId: id, url: info.main_url, backupUrl: info.backup_url || null, expiresAt: new Date(info.url_expire * 1000).toISOString() });
            }
            return {
              id,
              url: id ? `https://www.tiktok.com/@${handle}/video/${id}` : null,
              title: t.name || '',
              views: Number(t.play_cnt) || 0,
              likes: Number(t.like_cnt) || 0,
              durationSec: v.duration || null,
              postedAt: t.release_date || null,
              hasFile,
              products: (t.video_products || []).map((p) => ({ id: String(p.product_id || ''), name: p.name || '', price: (p.min_sale_price && p.min_sale_price.formatted_price) || '' })),
            };
          });
          // Every other plain figure the answer carries, for ProfitLens to learn from; never a contact.
          const raw = {};
          for (const [k, f] of Object.entries(c)) {
            const val = value(f);
            if (!CONTACT.test(k) && val !== null && typeof val !== 'object') raw[k] = val;
          }
          creators.push({
            handle,
            nickname: value(c.nickname) || '',
            followers: Number(value(c.follower_cnt)) || 0,
            unitsSold: Number(value(c.units_sold)) || 0,
            avgViews: Number(value(c.ec_video_avg_view_cnt)) || 0,
            engagement: value(c.ec_video_engagement),
            worksWithYou: value(c.has_collaborated) === true,
            videos,
            raw,
          });
        }
        if (list.length < 12) break;
      }
      return { state: 'READY', sellerId, creators, links };
    })();
  }

  /**
   * Put a video into TikTok Studio's upload box. It stops there: the seller
   * adds the product and the AI label, and presses Post. Nothing here posts.
   */
  function pageFillUpload(base64, filename) {
    const input = document.querySelector('input[type="file"][accept*="video"]');
    if (!input) return { state: 'WAIT' };
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], filename, { type: 'video/mp4' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { state: 'READY' };
  }

  /**
   * Put the caption and hashtags into Studio's description, replacing the file
   * name TikTok starts it with. The box appears only once a file is chosen, so it
   * is asked for again until it is there. Read live on Studio, 3 Nov 2026:
   * - The box is Draft.js. A selection made in the browser does not reach it, so a
   *   paste lands after the file name; the selection is set on the editor itself.
   * - Text goes in as a paste, which the editor handles. Never execCommand('insertText'):
   *   typed past the editor, a line break throws Studio onto "Something went wrong".
   * - A pasted hashtag is only text. It becomes TikTok's own tag (bold, with its id)
   *   when picked from the list Studio offers, so each is pasted and its exact match
   *   picked. One TikTok does not list stays as text.
   */
  async function pageFillCaption(text, fileName, force) {
    const box =
      document.querySelector('[data-e2e="caption"] [contenteditable="true"]') ||
      document.querySelector('.public-DraftEditor-content') ||
      document.querySelector('.caption-editor [contenteditable="true"]');
    if (!box) return { state: 'WAIT' };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const words = (t) => t.replace(/\s+/g, ' ').trim().toLowerCase();
    const want = words(text);
    const stateNow = () => {
      const now = words(box.innerText || '');
      if (now === want) return 'READY';
      return now.includes(want) ? 'LEFTOVER' : 'NOT_TAKEN';
    };
    const before = stateNow();
    if (before !== 'NOT_TAKEN') return { state: before };
    // TikTok writes the file name in shortly after the box appears; filling sooner is overwritten.
    const now = words(box.innerText || '');
    const stem = words((fileName || '').replace(/\.[^.]+$/, ''));
    if (!now || (stem && !now.includes(stem) && !force)) return { state: 'WAIT' };

    const editor = () => {
      let fiber = box[Object.keys(box).find((k) => k.startsWith('__reactFiber'))];
      for (; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (props && props.editorState && typeof props.onChange === 'function') return props;
      }
      return null;
    };
    if (!editor()) return { state: 'NOT_TAKEN' };
    const select = async (whole) => {
      const { editorState: state, onChange } = editor();
      const content = state.getCurrentContent();
      const last = content.getLastBlock();
      const first = whole ? content.getFirstBlock() : last;
      onChange(state.constructor.forceSelection(state, state.getSelection().merge({
        anchorKey: first.getKey(),
        anchorOffset: whole ? 0 : last.getLength(),
        focusKey: last.getKey(),
        focusOffset: last.getLength(),
        isBackward: false,
        hasFocus: true,
      })));
      await sleep(200);
    };
    const paste = async (words_) => {
      const data = new DataTransfer();
      data.setData('text/plain', words_);
      box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      await sleep(200);
    };
    const offered = (tag) =>
      [...document.querySelectorAll('.hashtag-suggestion-item')].find(
        (item) => (item.innerText || '').split('\n')[0].trim().toLowerCase() === tag.toLowerCase()
      );

    box.focus();
    await sleep(100);
    await select(true);
    const parts = text.match(/^([\s\S]*?)\s*((?:#\S+\s*)+)$/);
    if (!parts) await paste(text);
    else {
      if (parts[1]) await paste(`${parts[1]}\n\n`);
      const tags = parts[2].trim().split(/\s+/);
      for (let i = 0; i < tags.length; i++) {
        if (parts[1] || i > 0) await select(false);
        await paste(tags[i]);
        let item = null;
        for (let wait = 0; wait < 15 && !item; wait++) {
          await sleep(200);
          item = offered(tags[i]);
        }
        // Picking it adds the space itself.
        if (item) for (const type of ['mousedown', 'mouseup', 'click']) item.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        else {
          await select(false);
          await paste(' ');
        }
        await sleep(300);
      }
    }
    await sleep(300);
    return { state: stateNow() };
  }

  /**
   * Studio's product link: + Add → Products → Next → search by Product ID → pick →
   * Next → Add (read live 3 Nov 2026). Only ever clicks those. Anything else on the
   * way, such as terms, is left on screen for the seller: `POPUP`.
   */
  async function pageAddProduct(productId) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    if (document.querySelector('.anchor-tag-label')) return { state: 'READY' };
    const add = document.querySelector('.anchor-tag-container button');
    if (!add) return { state: 'WAIT' };
    // Only inside the window: the page's own + Add and Schedule buttons are never these.
    // The first step's window has no .common-modal-footer (first live send, 4 Nov 2026).
    const footer = () => [...document.querySelectorAll('.common-modal-footer button, [class*="modal"] button')];
    // Studio keeps the first window open behind the second, each with its own Next and
    // Cancel (read live, 4 Nov 2026), so the one in front is the last on the page.
    const press = (name) => {
      const button = footer().filter((b) => b.innerText.trim() === name).pop();
      if (button) button.click();
      return Boolean(button);
    };
    const until = async (test, tries = 20) => {
      for (let i = 0; i < tries; i++) {
        const value = test();
        if (value) return value;
        await sleep(250);
      }
      return null;
    };
    add.click();
    if (!(await until(() => footer().length))) return { state: 'NOT_SET' };
    const search = 'input[placeholder="Search products"]';
    if (!document.querySelector(search) && !press('Next')) return { state: 'POPUP' };
    const input = await until(() => document.querySelector(search));
    if (!input) {
      // Not left in the seller's way, unless it is something they must read.
      return { state: press('Cancel') ? 'NOT_SET' : 'POPUP' };
    }
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, productId);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    for (const type of ['keydown', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    const row = await until(() => [...document.querySelectorAll('tr.product-tb-row')].find((r) => (r.innerText || '').includes(productId)));
    if (!row) {
      press('Cancel');
      return { state: 'NOT_FOUND' };
    }
    row.querySelector('input[type="radio"]').click();
    await sleep(300);
    if (!press('Next')) return { state: 'POPUP' };
    if (!(await until(() => footer().some((b) => b.innerText.trim() === 'Add')))) return { state: 'POPUP' };
    press('Add');
    return { state: (await until(() => document.querySelector('.anchor-tag-label'))) ? 'READY' : 'NOT_SET' };
  }

  /**
   * Choose Schedule and set Studio's date and time (`at` in Malaysian parts). Studio
   * shows the browser's own zone, so another zone is refused rather than posting at
   * the wrong hour. It stops there: the Schedule button is the seller's.
   */
  async function pageSetSchedule(at) {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const radio = document.querySelector('input[type="radio"][value="schedule"]');
    if (!radio) return { state: 'WAIT' };
    if (new Date().getTimezoneOffset() !== -480) return { state: 'BAD_ZONE' };
    if (!radio.checked) radio.click();
    await sleep(500);
    const triggers = () => document.querySelectorAll('.schedule-picker .Picker__trigger');
    const values = () => [...document.querySelectorAll('.schedule-picker .Picker__value')].map((e) => e.innerText.trim());
    if (triggers().length < 2) return { state: 'WAIT' };
    const pad = (n) => String(n).padStart(2, '0');
    const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const wantDate = `${at.day} ${months[at.month - 1].slice(0, 3)} ${at.year}`;
    const wantTime = `${pad(at.hour)}:${pad(at.minute)}`;

    if (values()[0] !== wantDate) {
      triggers()[0].click();
      await sleep(400);
      const title = `${months[at.month - 1]} ${at.year}`;
      const shown = () => (document.querySelector('.DatePicker__title') || {}).innerText || '';
      for (let i = 0; i < 3 && shown().replace(/\s+/g, ' ').trim() !== title; i++) {
        const next = document.querySelectorAll('.DatePicker__nav')[1];
        if (!next) break;
        next.click();
        await sleep(300);
      }
      // The grid also shows the ends of the months either side.
      const same = [...document.querySelectorAll('.DatePicker__dayCell')].filter((c) => c.innerText.trim() === String(at.day));
      const cell = at.day < 15 ? same[0] : same[same.length - 1];
      if (cell) (cell.querySelector('button') || cell.firstElementChild || cell).click();
      await sleep(400);
    }
    if (values()[1] !== wantTime) {
      triggers()[1].click();
      await sleep(400);
      const pick = (column, text) => {
        const columns = document.querySelectorAll('.TimePicker__column');
        const item = columns[column] && [...columns[column].querySelectorAll('button.TimePicker__item')].find((b) => b.innerText.trim() === text);
        if (item) item.click();
      };
      pick(0, pad(at.hour));
      await sleep(300);
      pick(1, pad(at.minute));
      await sleep(300);
      if (document.querySelector('.TimePicker__panel')) triggers()[1].click();
      await sleep(300);
    }
    const [date, time] = values();
    return { state: date === wantDate && time === wantTime ? 'READY' : 'NOT_SET' };
  }

  /** Switch on AI-generated content, under Show more. A popup in reply stays on screen for the seller. */
  async function pageSetAiLabel() {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const find = () => {
      const label = [...document.querySelectorAll('span,div')].find((e) => e.children.length === 0 && e.textContent.trim() === 'AI-generated content');
      let box = label;
      for (let i = 0; box && i < 4; i++, box = box.parentElement) {
        const input = box.querySelector('input.Switch__input');
        if (input) return input;
      }
      return null;
    };
    if (!find()) {
      const more = [...document.querySelectorAll('button,div,span')].find((e) => e.children.length < 3 && (e.innerText || '').trim() === 'Show more');
      if (!more) return { state: 'WAIT' };
      more.click();
      await sleep(600);
    }
    const input = find();
    if (!input) return { state: 'WAIT' };
    if (input.checked) return { state: 'READY' };
    input.click();
    await sleep(800);
    if (document.querySelector('.common-modal-footer,[role="dialog"]')) return { state: 'POPUP' };
    return { state: find() && find().checked ? 'READY' : 'NOT_SET' };
  }

  /**
   * TikTok Studio's own list of posts, scheduled ones included: the proof of what went
   * out. Asked as the page asks, on the address it used, through its XMLHttpRequest,
   * which signs it itself (read live 4 Nov 2026). Only reads: this is what the Posts page
   * loads. `pages` of 50, newest first. A read that stops says at which step.
   *
   * With `pages` 0, only who this Chrome is signed in to Studio as: `{ state, username,
   * nickname }`, for Send to TikTok's account check.
   *
   * Chrome copies only this function's own text into the tab, so everything it needs is
   * inside it. A helper from out here is "not defined" in there: the read threw on every
   * try, and Studio's list sat at 4 Nov 2026 for a month (found 3 Dec 2026).
   */
  async function pageReadStudioPosts(pages) {
    // Studio's list request, whichever version of its address it uses this month.
    const STUDIO_LIST = /\/(tiktok\/creator\/manage|tiktokstudio\/api)\/[^?]*item_list\b/;
    // The signed-in user's @name somewhere in an answer, whatever shape it has this month:
    // TikTok renames these fields now and then (UniqId, unique_id, uniqueId).
    const nameIn = (value, depth = 0) => {
      if (!value || typeof value !== 'object' || depth > 6) return null;
      for (const key of ['UniqId', 'uniqueId', 'unique_id', 'uniq_id']) {
        if (typeof value[key] === 'string' && /^[\w.]{2,30}$/.test(value[key])) {
          const nick = value.NickName || value.nickname || value.nick_name || value.nickName || '';
          return { username: value[key], nickname: typeof nick === 'string' ? nick : '' };
        }
      }
      for (const v of Object.values(value)) {
        const found = nameIn(v, depth + 1);
        if (found) return found;
      }
      return null;
    };
    const whoAmI = async () => {
      // Studio's own "who am I": only ever the signed-in user, so any @name in it is theirs.
      for (const address of ['/tiktokstudio/api/web/user', '/passport/web/account/info/']) {
        try {
          const res = await fetch(address, { credentials: 'include' });
          const found = nameIn(await res.json());
          if (found) return { state: 'READY', ...found };
        } catch (_) {
          /* the next one */
        }
      }
      // The page's own start-up data: the viewer, not anyone in a list.
      try {
        const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
        const user = el && (((JSON.parse(el.textContent).__DEFAULT_SCOPE__ || {})['webapp.app-context'] || {}).user);
        const found = nameIn(user ? { user } : null);
        if (found) return { state: 'READY', ...found };
      } catch (_) {
        /* not there */
      }
      return { state: 'WAIT', step: 'ACCOUNT' };
    };

    if (document.querySelector('#captcha-verify-container, .captcha-disable-scroll')) return { state: 'VERIFY' };
    if (/login/i.test(location.pathname)) return { state: 'NOT_SIGNED_IN' };
    if (!pages) return whoAmI();
    const seen = performance.getEntriesByType('resource').map((e) => e.name).filter((n) => STUDIO_LIST.test(n)).pop();
    if (!seen) return { state: 'WAIT', step: 'LIST_NOT_SEEN' };
    // No proof of whose list it is, no list: it would land on the wrong account.
    const who = await whoAmI();
    if (who.state !== 'READY') return who;
    const bare = new URL(seen);
    for (const key of ['X-Bogus', 'X-Gnarly', 'msToken', '_signature', 'verifyFp', 'fp']) bare.searchParams.delete(key);
    const ask = (href, cursor) =>
      new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open('POST', href);
        x.setRequestHeader('Content-Type', 'application/json');
        x.withCredentials = true;
        x.onerror = () => resolve(null);
        x.onload = () => {
          try {
            resolve(JSON.parse(x.responseText));
          } catch (_) {
            resolve(null);
          }
        };
        x.send(JSON.stringify({ cursor, size: 50, query: { sort_orders: [{ field_name: 'post_time', order: 2 }], conditions: [], is_recent_posts: false } }));
      });
    const listed = (answer) => answer && answer.status_code === 0 && Array.isArray(answer.item_list);
    // The page signs what it sends; if the bare address is refused, the address as the page used it.
    let href = bare.href;
    let first = await ask(href, 0);
    if (!listed(first) && seen !== bare.href) {
      const signed = await ask(seen, 0);
      if (listed(signed)) {
        href = seen;
        first = signed;
      }
    }
    if (!listed(first)) {
      return { state: 'LIMITED', step: 'LIST_REFUSED', code: first ? first.status_code : null, message: first && typeof first.status_msg === 'string' ? first.status_msg.slice(0, 120) : '' };
    }
    const posts = [];
    let answer = first;
    for (let page = 0; page < pages; page++) {
      if (page > 0) {
        answer = await ask(href, answer.cursor);
        if (!listed(answer)) break;
      }
      for (const i of answer.item_list) {
        posts.push({
          id: String(i.item_id || ''),
          title: i.desc || '',
          status: Number(i.status),
          postTime: Number(i.post_time) || null,
          views: Number(i.play_count) || 0,
          likes: Number(i.like_count) || 0,
          comments: Number(i.comment_count) || 0,
          shares: Number(i.share_count) || 0,
        });
      }
      if (!answer.has_more) break;
    }
    return { state: 'READY', account: { username: who.username, nickname: who.nickname }, posts: posts.filter((p) => p.id) };
  }

  /** A page's state, for the seller. Null when there is no problem to report. */
  function problemOf(state) {
    return {
      VERIFY: 'TikTok wants you to confirm you are a person. Open tiktok.com in Chrome, finish it, and try again.',
      LIMITED: 'TikTok is limiting page loads from this browser for now. Try again in a few minutes.',
      WAIT: 'TikTok did not finish loading the page. Try again.',
      NOT_FOUND: 'TikTok has no such page, or it is private.',
      NO_ADDRESS: 'TikTok gives no video address for this one (it happens with ad-authorised videos). If it is yours or your creator’s, play it from your own lists; otherwise save the file and use Duplicate a video file.',
      NO_FILE: 'TikTok would not send the video file. Save it and use Duplicate a video file.',
      TOO_LARGE: 'The video is too large to fetch this way. Save it and use Duplicate a video file.',
      NOT_SIGNED_IN: 'Sign in to TikTok in this Chrome, then try again.',
      NO_AFFILIATE: 'TikTok Affiliate Center did not answer. Open affiliate.tiktok.com in Chrome, sign in, and try again.',
    }[state] || null;
  }

  root.SRD_TikTokWeb = { MAX_FILE_BYTES, usernameOf, videoUrlOf, pageReadCreator, pageReadVideoFile, pageFindCreators, pageReadVideoCover, pageReadStudioPosts, pageFillUpload, pageFillCaption, pageAddProduct, pageSetSchedule, pageSetAiLabel, problemOf };
})(typeof self !== 'undefined' ? self : globalThis);

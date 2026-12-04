// Buzzboard board editor (/creator/<gameId>).
// Loads the game, edits it locally, autosaves with a debounced PUT and adopts the
// server's repaired copy (PROTOCOL.md sections 3, 4 and 11).
import {
  api, ApiError, loginUrl, uploadFile, serverInfo, uploadLimitText, sanitizeRich, richToText, isCardEmpty, formatPoints,
  sfx, youtubeId, mediaElement, applyTheme, wordmarkHtml, toast, openModal, confirmDialog,
  TIME_LIMITS, DEFAULT_TIME_LIMIT, THEMES, MAX_COLUMNS, MAX_ROWS,
} from '/js/common.js';

const MAX_ROUNDS = 3;
const gameId = (() => { try { return decodeURIComponent(location.pathname.split('/')[2] || '').trim(); } catch { return ''; } })();
const GAME_URL = '/api/games/' + encodeURIComponent(gameId);
const TAB_KEY = 'buzzboard.creator.tab.' + gameId;

let game = null;
const view = { tab: 0 };          // round index (number) or 'final'
let stageCleanup = [];            // functions run before the stage re-renders
let editor = null;                // open card editor
let previewOpen = false;

// ------------------------------------------------------------------ helpers
const $ = (sel, root = document) => root.querySelector(sel);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

function el(tag, props, ...kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'html') n.innerHTML = v;
      else if (k === 'dataset') Object.assign(n.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
      else if (v === true) n.setAttribute(k, '');
      else n.setAttribute(k, String(v));
    }
  }
  for (const c of kids.flat()) {
    if (c === null || c === undefined || c === false) continue;
    n.append(c instanceof Node ? c : String(c));
  }
  return n;
}

function rid(prefix) {
  const b = new Uint8Array(5);
  crypto.getRandomValues(b);
  return prefix + '-' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
function blankCard(id) {
  return { id: id || rid('k'), question: '', type: 'regular', choices: [], correctChoice: 0, media: null, answer: '', answerImage: null, timeLimit: DEFAULT_TIME_LIMIT, dailyDouble: false };
}
function blankCategory(rows) {
  return { id: rid('g'), name: '', cards: Array.from({ length: rows }, () => blankCard()) };
}
function blankRound(index, cols = 5, rows = 5) {
  const n = index + 1;
  return {
    id: rid('r'),
    name: n === 1 ? 'Round 1' : n === 2 ? 'Double round' : 'Round ' + n,
    pointStep: 100 * n,
    categories: Array.from({ length: cols }, () => blankCategory(rows)),
  };
}
function blankFinal() {
  return { category: '', question: '', media: null, answer: '', answerImage: null, timeLimit: DEFAULT_TIME_LIMIT };
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const escText = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function rowsOf(round) {
  let n = 0;
  for (const c of (round && round.categories) || []) n = Math.max(n, (c.cards || []).length);
  return n;
}
function getRound(ri) { return (game && game.rounds && game.rounds[ri]) || null; }
function getCard(ri, ci, row) {
  const r = getRound(ri);
  const c = r && r.categories[ci];
  return (c && c.cards[row]) || null;
}
function cardHasContent(k) {
  return !!k && (!isCardEmpty(k) || !!richToText(k.answer) || !!k.answerImage || (k.choices || []).some((x) => String(x).trim()));
}
function catHasContent(c) { return !!c && (!!String(c.name || '').trim() || c.cards.some(cardHasContent)); }
function roundHasContent(r) { return !!r && r.categories.some(catHasContent); }
function answerText(k) {
  const a = richToText(k.answer);
  if (a) return a;
  if (k.type === 'choice') return String((k.choices || [])[k.correctChoice] || '').trim();
  return '';
}
function catLabel(r, ci) {
  const c = r && r.categories[ci];
  return (c && c.name.trim()) || 'Category ' + (ci + 1);
}
function timeLabel(s) { return s === 0 ? 'Unlimited' : s < 60 ? s + ' sec' : (s / 60) + ' min'; }
function timeShort(s) { return s === 0 ? '∞' : s < 60 ? s + 's' : (s / 60) + 'm'; }
const KIND_NAME = { image: 'an image', video: 'a video', music: 'music' };

const S = 'fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"';
const ICON = {
  image: `<svg viewBox="0 0 24 24" ${S}><rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="M21 16l-5-5-9 8"/></svg>`,
  video: `<svg viewBox="0 0 24 24" ${S}><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10 9.2v5.6l4.6-2.8z" fill="currentColor"/></svg>`,
  music: `<svg viewBox="0 0 24 24" ${S}><path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/></svg>`,
  choice: `<svg viewBox="0 0 24 24" ${S}><circle cx="5" cy="7" r="1.5"/><circle cx="5" cy="12" r="1.5"/><circle cx="5" cy="17" r="1.5"/><path d="M10 7h10M10 12h10M10 17h10"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" ${S}><path d="M4 7h16M9 7V4.5h6V7M6.5 7l1 13h9l1-13"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" ${S}><path d="M12 5v14M5 12h14"/></svg>`,
  minus: `<svg viewBox="0 0 24 24" ${S}><path d="M5 12h14"/></svg>`,
  left: `<svg viewBox="0 0 24 24" ${S}><path d="M15 5l-7 7 7 7"/></svg>`,
  right: `<svg viewBox="0 0 24 24" ${S}><path d="M9 5l7 7-7 7"/></svg>`,
  close: `<svg viewBox="0 0 24 24" ${S}><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  grip: `<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>`,
  pencil: `<svg viewBox="0 0 24 24" ${S}><path d="M4 20l4-1 11-11-3-3L5 16z"/><path d="M14 6l3 3"/></svg>`,
  star: `<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.8l2.7 5.9 6.4.7-4.8 4.3 1.3 6.4L12 16.9l-5.6 3.2 1.3-6.4-4.8-4.3 6.4-.7z"/></svg>`,
  check: `<svg viewBox="0 0 24 24" ${S}><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" ${S}><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg>`,
  info: `<svg viewBox="0 0 24 24" ${S}><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>`,
  paste: `<svg viewBox="0 0 24 24" ${S}><rect x="5" y="4" width="14" height="17" rx="2.5"/><path d="M9 4.5V3h6v1.5M8.5 10h7M8.5 14h7M8.5 18h4"/></svg>`,
  clock: `<svg viewBox="0 0 24 24" ${S}><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" ${S}><path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>`,
};

// ------------------------------------------------------------------ uploads
const EXT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', aac: 'audio/aac', weba: 'audio/webm', mp4: 'video/mp4', webm: 'video/webm' };
const ACCEPT = {
  image: ['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'],
  video: ['video/mp4', 'video/webm'],
  audio: ['audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/aac', 'audio/webm'],
};
const ACCEPT_ATTR = {
  image: 'image/png,image/jpeg,image/gif,image/webp',
  video: 'video/mp4,video/webm,.mp4,.webm',
  audio: 'audio/*,.mp3,.m4a,.wav,.ogg,.aac',
};
const ACCEPT_MSG = {
  image: 'Please choose a PNG, JPG, GIF or WebP image',
  video: 'Please choose an MP4 or WebM video',
  audio: 'Please choose an MP3, M4A, WAV or OGG audio file',
};
function fileType(file) {
  let t = String(file.type || '').toLowerCase();
  if (!t || t === 'application/octet-stream') {
    const ext = String(file.name || '').split('.').pop().toLowerCase();
    t = EXT_TYPES[ext] || t;
  }
  return t;
}
async function uploadChecked(file, group) {
  const t = fileType(file);
  if (!ACCEPT[group].includes(t)) throw new ApiError(415, ACCEPT_MSG[group]);
  const f = t === file.type ? file : new File([file], file.name || 'upload', { type: t });
  return uploadFile(f);
}

// ------------------------------------------------------------------ saving
const saver = { seq: 0, savedSeq: 0, inFlight: null, timer: 0, retryTimer: 0, failCount: 0, lastSavedAt: 0, fatal: false, lastError: '', dirtySince: 0, authLost: false, stopped: false, keepaliveSeq: -1 };
const isDirty = () => saver.seq > saver.savedSeq;
// Blob mode: automatic retries after a failed save stop after this many tries (and at once when the storage
// limit is reached); the edits stay in the page and "Save now" (or Play, Back, Ctrl+S...) tries again.
const AUTO_RETRY_MAX = 3;
// Autosave pacing from GET /api/info: wait saveDebounceMs after the last edit, but never longer than
// saveMaxWaitMs after the first unsaved edit (0 = no cap), and never sooner than saveMinGapMs after the last
// save. The Vercel Blob site saves much less often (20 s / 2 min / 60 s) because every save is a storage
// write from a small monthly budget; elsewhere it stays 0.7 s.
// Save now / Play / Preview / Print / Back / Ctrl+S and leaving the page always save at once.
const pacing = { debounceMs: 700, maxWaitMs: 0, minGapMs: 0, blob: false };
serverInfo().then((i) => {
  if (!i) return;
  if (Number(i.saveDebounceMs) > 0) pacing.debounceMs = Number(i.saveDebounceMs);
  if (Number(i.saveMaxWaitMs) >= 0) pacing.maxWaitMs = Number(i.saveMaxWaitMs) || 0;
  if (Number(i.saveMinGapMs) >= 0) pacing.minGapMs = Number(i.saveMinGapMs) || 0;
  pacing.blob = i.mode === 'blob';
  if (isDirty() && !saver.inFlight) scheduleSave(pacedDelay());
  updateStatus();
});
function pacedDelay() {
  let d = pacing.debounceMs;
  if (pacing.maxWaitMs > 0 && saver.dirtySince) d = Math.min(d, Math.max(0, saver.dirtySince + pacing.maxWaitMs - Date.now()));
  if (pacing.minGapMs > 0 && saver.lastSavedAt) d = Math.max(d, saver.lastSavedAt + pacing.minGapMs - Date.now());
  return d;
}

/** Call after every local edit. */
function touch() {
  saver.seq++;
  if (!saver.dirtySince) saver.dirtySince = Date.now();
  // A whole-round undo (paste) would overwrite this new edit, so that offer ends here.
  const ub = document.querySelector('.cr-undo[data-until-edit]');
  if (ub && ub._close) ub._close();
  if (!saver.stopped) scheduleSave(pacedDelay());
  updateStatus();
  refreshReadiness();
}
function scheduleSave(delay) {
  clearTimeout(saver.timer);
  saver.timer = setTimeout(() => { saveNow(); }, delay);
}
function structureSig(g) {
  return JSON.stringify((g.rounds || []).map((r) => [r.id, r.categories.map((c) => [c.id, c.cards.map((k) => k.id)])])) + '|' + (g.final ? 1 : 0);
}
// manual = asked for by the user (Save now, Ctrl+S, Play, Back...): also tries after automatic retries stopped.
async function saveNow(manual = false) {
  clearTimeout(saver.timer);
  if (saver.fatal || !game) return false;
  if (saver.stopped && !manual) return false;
  while (saver.inFlight) { try { await saver.inFlight; } catch {} }
  if (!isDirty()) return true;
  saver.stopped = false;
  clearTimeout(saver.retryTimer);
  const seqAtSend = saver.seq;
  saver.dirtySince = 0; // edits made from now on start a new wait
  // No jump to /login on 401: that would throw away the unsaved edits. Keep them and ask to sign in.
  const p = api(GAME_URL, { method: 'PUT', body: game, authRedirect: false });
  saver.inFlight = p;
  updateStatus();
  let ok = false;
  try {
    const res = await p;
    ok = true;
    saver.savedSeq = Math.max(saver.savedSeq, seqAtSend);
    saver.lastSavedAt = Date.now();
    if (saver.failCount) toast('All changes saved', { kind: 'success' });
    saver.failCount = 0;
    saver.stopped = false;
    saver.lastError = '';
    saver.authLost = false;
    if (res && Array.isArray(res.rounds)) {
      if (saver.seq === seqAtSend) {
        // Nothing changed while saving: adopt the server's repaired copy.
        const before = structureSig(game);
        game = res;
        if (structureSig(res) !== before) renderAll();
      } else {
        game.updatedAt = res.updatedAt;
      }
    }
  } catch (e) {
    saver.failCount++;
    saver.lastError = e.message || 'Save failed';
    if (e.status === 404) {
      saver.fatal = true;
      openGoneDialog();
    } else if (e.status === 401 && e.data && e.data.auth === true) {
      // Signed out (cookie expired, or the passcode was changed elsewhere). The edits stay in this page;
      // saving starts again when the window gets focus back after signing in.
      saver.failCount = 0;
      if (!saver.authLost) { saver.authLost = true; openSignedOutDialog(); }
    } else if ((e.data && e.data.storage === 'limit') || (pacing.blob && saver.failCount >= AUTO_RETRY_MAX)) {
      // Blob mode: monthly storage limit (retrying cannot help and costs requests), or several failures in a
      // row (every try may cost storage operations): stop trying by ourselves. The edits stay here; "Save now"
      // tries again. (Elsewhere retries go on, every 20 s at most, as before.)
      saver.stopped = true;
      toast(e.data && e.data.storage ? e.message : "Couldn't save your changes. Use Save now to try again.", { kind: 'error', ms: 8000 });
    } else {
      if (saver.failCount === 1) toast("Couldn't save your changes. Trying again...", { kind: 'error', ms: 4500 });
      const wait = Math.min(20000, 2000 * Math.pow(2, saver.failCount - 1));
      saver.retryTimer = setTimeout(() => { saveNow(); }, wait);
    }
  } finally {
    saver.inFlight = null;
    updateStatus();
  }
  if (ok && isDirty()) { if (!saver.dirtySince) saver.dirtySince = Date.now(); scheduleSave(pacing.blob ? pacedDelay() : 250); }
  return ok && !isDirty();
}
/** Save right now (and wait). Resolves true when everything is on the server. */
async function flush() {
  if (!game) return true;
  if (!isDirty() && !saver.inFlight) return true;
  let ok = await saveNow(true);
  if (!ok && isDirty() && !saver.fatal && saver.failCount === 0) ok = await saveNow(true);
  return ok && !isDirty();
}
function keepaliveSave() {
  if (!game || !isDirty() || saver.fatal) return true;
  if (saver.authLost) return false; // it would be refused: let the browser warn about leaving instead
  if (saver.keepaliveSeq === saver.seq) return true; // already sent (beforeunload, then pagehide): one write
  try {
    const body = JSON.stringify(game);
    if (body.length > 60000) return false; // too big for a keepalive request
    fetch(GAME_URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }).catch(() => {});
    saver.keepaliveSeq = saver.seq;
    return true;
  } catch { return false; }
}
function updateStatus() {
  const s = $('#save-status');
  if (!s) return;
  let text, cls;
  if (!game) { text = ''; cls = ''; }
  else if (saver.fatal) { text = 'Not saved'; cls = 'is-bad'; }
  else if (saver.authLost) { text = 'Signed out: not saved'; cls = 'is-bad'; }
  else if (saver.inFlight) { text = 'Saving...'; cls = 'is-warn'; }
  else if (saver.stopped && isDirty()) { text = 'Not saved'; cls = 'is-bad'; }
  else if (saver.failCount) { text = "Couldn't save. Retrying..."; cls = 'is-bad'; }
  else if (isDirty()) { text = pacing.blob ? 'Unsaved changes' : 'Saving...'; cls = 'is-warn'; }
  else if (saver.lastSavedAt) {
    const sec = (Date.now() - saver.lastSavedAt) / 1000;
    text = sec < 45 ? 'Saved just now' : sec < 3600 ? 'Saved ' + Math.round(sec / 60) + ' min ago' : 'All changes saved';
    cls = 'is-ok';
  } else { text = 'All changes saved'; cls = 'is-ok'; }
  s.className = 'cr-save status-pill ' + cls;
  s.textContent = text;
  s.title = saver.lastError ? saver.lastError : '';
  // "Save now": whenever something is not on the server yet (and a save is not already running). Only where
  // saves wait long (blob mode) or stopped / failed: elsewhere the next save is under a second away, and a
  // button blinking in and out on every keystroke would make the title field jump.
  const b = $('#save-now-btn');
  const useful = pacing.blob || saver.stopped || saver.failCount > 0;
  if (b) b.classList.toggle('hidden', !game || saver.fatal || !!saver.inFlight || !isDirty() || !useful);
}
function openSignedOutDialog() {
  const body = el('div', null, el('p', { text: 'You were signed out, so your latest changes are not saved yet. Sign in again in a new tab, then come back here: saving carries on. Keep this tab open.' }));
  openModal({ title: 'Sign in to keep saving', body, actions: [{ label: 'Later', value: false, kind: 'ghost' }, { label: 'Sign in (new tab)', value: true, kind: 'primary' }] })
    .then((v) => { if (v) window.open(loginUrl('/'), '_blank', 'noopener'); });
}
function openGoneDialog() {
  const body = el('div', null, el('p', { text: "This game isn't on the server anymore. It may have been deleted in another window." }));
  openModal({ title: 'Game not found', body, actions: [{ label: 'Back to my games', value: true, kind: 'primary' }], dismissible: false })
    .then(() => { location.href = '/'; });
}

// ------------------------------------------------------------------ undo
/** untilEdit: the undo restores a whole snapshot, so hide it as soon as anything else is edited. */
function showUndo(message, undo, { untilEdit = false } = {}) {
  document.querySelector('.cr-undo')?.remove();
  let timer = 0;
  const bar = el('div', { class: 'cr-undo anim-pop', role: 'status', 'data-until-edit': untilEdit ? '1' : null }, el('span', { text: message }));
  const btn = el('button', { type: 'button', class: 'btn btn-sm btn-primary', text: 'Undo' });
  const close = () => { clearTimeout(timer); bar.removeAttribute('data-until-edit'); bar._close = null; bar.classList.add('is-out'); setTimeout(() => bar.remove(), 250); };
  bar._close = close;
  btn.addEventListener('click', () => { close(); try { undo(); } catch (e) { console.error(e); } });
  bar.append(btn);
  document.body.append(bar);
  timer = setTimeout(close, 7000);
  bar.addEventListener('mouseenter', () => clearTimeout(timer));
  bar.addEventListener('mouseleave', () => { timer = setTimeout(close, 3000); });
}
/** Round by id in the current `game` (an autosave may have replaced every object). */
function roundById(id) { return (game && game.rounds.find((r) => r.id === id)) || null; }
/** Pad every category of a round to the same number of cards (the server would do the same). */
function evenRows(r) {
  const n = rowsOf(r);
  r.categories.forEach((c) => { while (c.cards.length < n) c.cards.push(blankCard()); });
}
function restoreRound(snapshot, index) {
  const at = game.rounds.findIndex((r) => r.id === snapshot.id);
  if (at >= 0) game.rounds[at] = snapshot;
  else game.rounds.splice(clamp(index, 0, game.rounds.length), 0, snapshot);
  touch();
  renderAll();
}

// ------------------------------------------------------------------ rendering: top level
function renderAll(fresh) {
  if (!game) return;
  if (view.tab === 'final' && !game.final) view.tab = 0;
  if (typeof view.tab === 'number') view.tab = clamp(view.tab, 0, game.rounds.length - 1);
  applyTheme(game);
  const t = $('#title-input');
  if (document.activeElement !== t) t.value = game.title || '';
  document.title = (game.title || 'Untitled game') + ' · Board editor · Buzzboard';
  renderTabs();
  renderStage(fresh);
  renderSide();
  refreshReadiness();
  updateStatus();
}

function selectTab(tab) {
  view.tab = tab;
  try { sessionStorage.setItem(TAB_KEY, String(tab)); } catch {}
  renderTabs();
  renderStage(true);
  renderSide();
  refreshReadiness();
}

// ------------------------------------------------------------------ tabs
function renderTabs() {
  const nav = $('#tabs');
  nav.replaceChildren();
  game.rounds.forEach((r, i) => {
    const on = view.tab === i;
    let total = 0, filled = 0;
    r.categories.forEach((c) => c.cards.forEach((k) => { total++; if (!isCardEmpty(k)) filled++; }));
    const wrap = el('div', { class: 'cr-tab' + (on ? ' is-on' : '') });
    const btn = el('button', { type: 'button', class: 'round-tab' + (on ? ' is-on' : ''), 'aria-current': on ? 'page' : null, title: on ? 'Double-click to rename' : null },
      el('span', { class: 'cr-tab-name', text: r.name }),
      el('span', { class: 'cr-tab-count', text: filled + '/' + total }));
    btn.addEventListener('click', () => { if (view.tab !== i) selectTab(i); });
    btn.addEventListener('dblclick', () => startRename(i, wrap));
    wrap.append(btn);
    if (on) {
      wrap.append(el('button', { type: 'button', class: 'cr-tab-tool', 'aria-label': 'Rename ' + r.name, title: 'Rename round', html: ICON.pencil, onclick: () => startRename(i, wrap) }));
      if (game.rounds.length > 1) wrap.append(el('button', { type: 'button', class: 'cr-tab-tool is-danger', 'aria-label': 'Remove ' + r.name, title: 'Remove round', html: ICON.close, onclick: () => removeRound(i) }));
    }
    nav.append(wrap);
  });
  if (game.rounds.length < MAX_ROUNDS) {
    nav.append(el('button', { type: 'button', class: 'cr-add-tab', onclick: addRound }, el('span', { class: 'cr-ic', html: ICON.plus }), 'Add round'));
  }
  if (game.final) {
    const on = view.tab === 'final';
    nav.append(el('div', { class: 'cr-tab cr-tab-final' + (on ? ' is-on' : '') },
      el('button', { type: 'button', class: 'round-tab' + (on ? ' is-on' : ''), 'aria-current': on ? 'page' : null, onclick: () => { if (view.tab !== 'final') selectTab('final'); } },
        el('span', { class: 'cr-ic', html: ICON.star }), el('span', { class: 'cr-tab-name', text: 'Final round' }))));
  } else {
    nav.append(el('button', { type: 'button', class: 'cr-add-tab cr-add-final', onclick: addFinal }, el('span', { class: 'cr-ic', html: ICON.star }), 'Add final round'));
  }
}

function startRename(i, wrap) {
  const r = getRound(i);
  if (!r) return;
  const input = el('input', { class: 'cr-tab-input', type: 'text', maxlength: '60', 'aria-label': 'Round name' });
  input.value = r.name;
  wrap.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const commit = (save) => {
    if (done) return;
    done = true;
    const rr = getRound(i);
    if (save && rr) {
      const v = input.value.replace(/\s+/g, ' ').trim();
      const name = v || (i === 0 ? 'Round 1' : i === 1 ? 'Double round' : 'Round ' + (i + 1));
      if (name !== rr.name) { rr.name = name; touch(); }
    }
    renderTabs();
    renderStageHead();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(true); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit(false); }
  });
  input.addEventListener('blur', () => commit(true));
}

function addRound() {
  if (game.rounds.length >= MAX_ROUNDS) return;
  const cur = getRound(typeof view.tab === 'number' ? view.tab : 0);
  const cols = cur ? cur.categories.length : 5;
  const rows = cur ? rowsOf(cur) : 5;
  game.rounds.push(blankRound(game.rounds.length, cols, rows));
  touch();
  selectTab(game.rounds.length - 1);
  toast('Added ' + game.rounds[game.rounds.length - 1].name, { kind: 'success' });
}

async function removeRound(i) {
  const r = getRound(i);
  if (!r || game.rounds.length <= 1) return;
  if (roundHasContent(r)) {
    const ok = await confirmDialog('"' + r.name + '" and all of its questions will be removed.', { title: 'Remove this round?', okLabel: 'Remove round', danger: true });
    if (!ok) return;
  }
  const snap = clone(r);
  game.rounds.splice(i, 1);
  touch();
  selectTab(clamp(i - 1, 0, game.rounds.length - 1));
  showUndo('Removed ' + snap.name, () => { restoreRound(snap, i); selectTab(game.rounds.findIndex((x) => x.id === snap.id)); });
}

function addFinal() {
  if (!game.final) game.final = blankFinal();
  touch();
  selectTab('final');
}

async function removeFinal() {
  const f = game.final;
  if (!f) return;
  const has = f.category.trim() || richToText(f.question) || richToText(f.answer) || f.media || f.answerImage;
  if (has) {
    const ok = await confirmDialog('The final round question and answer will be removed.', { title: 'Remove the final round?', okLabel: 'Remove final round', danger: true });
    if (!ok) return;
  }
  const snap = clone(f);
  game.final = null;
  touch();
  selectTab(game.rounds.length - 1);
  showUndo('Removed the final round', () => { game.final = snap; touch(); selectTab('final'); });
}

// ------------------------------------------------------------------ stage
function runStageCleanup() {
  const fns = stageCleanup;
  stageCleanup = [];
  for (const fn of fns) { try { fn(); } catch {} }
}

function renderStage(fresh) {
  const stage = $('#stage');
  runStageCleanup();
  stage.replaceChildren();
  if (view.tab === 'final' && game.final) { stage.append(renderFinalEditor()); return; }
  const ri = typeof view.tab === 'number' ? view.tab : 0;
  const r = getRound(ri);
  if (!r) return;
  stage.append(
    el('div', { class: 'cr-stage-head', id: 'stage-head' }),
    el('div', { class: 'cr-board-wrap' }, renderBoard(ri, fresh)),
  );
  renderStageHead();
}

function renderStageHead() {
  const head = $('#stage-head');
  if (!head || typeof view.tab !== 'number') return;
  const r = getRound(view.tab);
  if (!r) return;
  let total = 0, filled = 0;
  r.categories.forEach((c) => c.cards.forEach((k) => { total++; if (!isCardEmpty(k)) filled++; }));
  head.replaceChildren(
    el('h2', { class: 'cr-stage-title', text: r.name }),
    el('span', { class: 'cr-stage-meta', id: 'stage-meta', text: r.categories.length + (r.categories.length === 1 ? ' category' : ' categories') + ' · ' + rowsOf(r) + (rowsOf(r) === 1 ? ' row' : ' rows') + ' · ' + filled + ' of ' + total + ' cards filled' }),
    el('span', { class: 'cr-stage-hint', text: 'Click a card to edit it. Drag cards to swap them.' }),
  );
}

function renderBoard(ri, fresh) {
  const r = getRound(ri);
  const rows = rowsOf(r);
  const board = el('div', { class: 'cr-board' + (fresh ? ' is-fresh' : ''), style: '--cols:' + r.categories.length, role: 'group', 'aria-label': r.name + ' board' });
  board.append(el('div', { class: 'cr-corner', 'aria-hidden': 'true' }, el('span', { text: 'Points' })));
  r.categories.forEach((_, ci) => board.append(buildHeader(ri, ci)));
  for (let row = 0; row < rows; row++) {
    board.append(el('div', { class: 'cr-rowlabel points', text: formatPoints((row + 1) * r.pointStep), 'aria-hidden': 'true' }));
    r.categories.forEach((_, ci) => board.append(buildCell(ri, ci, row)));
  }
  wireCardDrag(board, ri);
  return board;
}

function buildHeader(ri, ci) {
  const r = getRound(ri);
  const cat = r.categories[ci];
  const cols = r.categories.length;
  const head = el('div', { class: 'category-head cr-cat', dataset: { col: String(ci) }, style: '--i:' + ci });
  const grip = el('button', { type: 'button', class: 'cr-grip', title: 'Drag to move', 'aria-label': 'Move ' + catLabel(r, ci) + '. Drag, or press the left and right arrow keys.', html: ICON.grip });
  const ta = el('textarea', { class: 'cr-cat-input', rows: '2', maxlength: '80', placeholder: 'Category name', 'aria-label': 'Category ' + (ci + 1) + ' name', spellcheck: 'true' });
  ta.value = cat.name;
  ta.addEventListener('input', () => {
    const c = getRound(ri) && getRound(ri).categories[ci];
    if (!c) return;
    const v = ta.value.replace(/[\r\n]+/g, ' ');
    if (v !== ta.value) ta.value = v;
    c.name = v;
    touch();
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const next = document.querySelector('.cr-cat[data-col="' + (ci + 1) + '"] .cr-cat-input');
      if (next) next.focus(); else ta.blur();
    }
  });
  const tools = el('div', { class: 'cr-cat-tools' },
    el('button', { type: 'button', class: 'cr-mini', 'aria-label': 'Move ' + catLabel(r, ci) + ' left', title: 'Move left', disabled: ci === 0, html: ICON.left, onclick: () => moveColumn(ri, ci, ci - 1) }),
    el('button', { type: 'button', class: 'cr-mini', 'aria-label': 'Move ' + catLabel(r, ci) + ' right', title: 'Move right', disabled: ci === cols - 1, html: ICON.right, onclick: () => moveColumn(ri, ci, ci + 1) }),
    el('button', { type: 'button', class: 'cr-mini is-danger', 'aria-label': 'Remove ' + catLabel(r, ci), title: 'Remove category', disabled: cols <= 1, html: ICON.trash, onclick: () => removeColumn(ri, ci) }),
  );
  grip.addEventListener('pointerdown', (e) => startColumnDrag(e, ri, ci, head, grip));
  grip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' && ci > 0) { e.preventDefault(); moveColumn(ri, ci, ci - 1); }
    else if (e.key === 'ArrowRight' && ci < cols - 1) { e.preventDefault(); moveColumn(ri, ci, ci + 1); }
  });
  head.append(grip, ta, tools);
  return head;
}

function buildCell(ri, ci, row) {
  const r = getRound(ri);
  const card = getCard(ri, ci, row) || blankCard();
  const value = (row + 1) * r.pointStep;
  const empty = isCardEmpty(card);
  const wrap = el('div', {
    class: 'cr-cell' + (empty ? ' is-empty' : '') + (card.dailyDouble ? ' is-dd' : ''),
    dataset: { col: String(ci), row: String(row) },
    style: '--i:' + (row * 8 + ci),
    draggable: empty ? null : 'true',
  });
  const name = catLabel(r, ci);
  const q = richToText(card.question);
  const main = el('button', { type: 'button', class: 'cr-cell-main', 'aria-label': empty ? 'Add a question to ' + name + ' for ' + value + ' points' : 'Edit ' + name + ' for ' + value + ': ' + (q || 'media question') });
  if (empty) {
    main.append(el('span', { class: 'cr-cell-plus', html: ICON.plus }), el('span', { class: 'cr-cell-ghostpts points', text: formatPoints(value) }));
  } else {
    const badges = el('span', { class: 'cr-cell-badges' });
    if (card.dailyDouble) badges.append(el('span', { class: 'badge badge-dd', text: 'DD', title: 'Daily double' }));
    if (card.media) badges.append(el('span', { class: 'cr-ic-badge', title: card.media.kind === 'image' ? 'Image' : card.media.kind === 'video' ? 'Video' : 'Music', html: ICON[card.media.kind] || '' }));
    if (card.type === 'choice') badges.append(el('span', { class: 'cr-ic-badge', title: 'Multiple choice', html: ICON.choice }));
    badges.append(el('span', { class: 'cr-time-badge', title: 'Time limit: ' + timeLabel(card.timeLimit), text: timeShort(card.timeLimit) }));
    const a = answerText(card);
    const mediaLabel = card.media ? (card.media.kind === 'image' ? 'Picture question' : card.media.kind === 'video' ? 'Video question' : 'Music question') : '';
    main.append(
      el('span', { class: 'cr-cell-top' }, el('span', { class: 'cr-cell-pts points', text: formatPoints(value) }), badges),
      el('span', { class: 'cr-cell-q' + (q ? '' : ' is-media'), text: q || mediaLabel }),
      el('span', { class: 'cr-cell-a' + (a ? '' : ' is-missing'), text: a || 'No answer yet' }),
    );
  }
  main.addEventListener('click', () => openCardEditor(ri, ci, row));
  main.addEventListener('keydown', (e) => cellKey(e, ri, ci, row));
  wrap.append(main);
  if (!empty || cardHasContent(card)) {
    wrap.append(el('button', { type: 'button', class: 'cr-cell-del', title: 'Clear this card', 'aria-label': 'Clear the ' + value + ' card in ' + name, html: ICON.trash, onclick: (e) => { e.stopPropagation(); clearCardWithUndo(ri, ci, row); } }));
  }
  return wrap;
}

function updateCell(ri, ci, row) {
  if (view.tab !== ri) return;
  const old = document.querySelector('.cr-board .cr-cell[data-col="' + ci + '"][data-row="' + row + '"]');
  if (!old) return;
  const fresh = buildCell(ri, ci, row);
  old.replaceWith(fresh);
  renderStageHead();
  renderTabs();
}

function focusCell(ci, row) {
  const b = document.querySelector('.cr-board .cr-cell[data-col="' + ci + '"][data-row="' + row + '"] .cr-cell-main');
  if (b) b.focus();
  return !!b;
}

function cellKey(e, ri, ci, row) {
  const r = getRound(ri);
  if (!r) return;
  const cols = r.categories.length, rows = rowsOf(r);
  let nc = ci, nr = row;
  if (e.key === 'ArrowLeft') nc--;
  else if (e.key === 'ArrowRight') nc++;
  else if (e.key === 'ArrowUp') nr--;
  else if (e.key === 'ArrowDown') nr++;
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (cardHasContent(getCard(ri, ci, row))) clearCardWithUndo(ri, ci, row);
    return;
  } else return;
  e.preventDefault();
  if (nr < 0) {
    const ta = document.querySelector('.cr-cat[data-col="' + ci + '"] .cr-cat-input');
    if (ta) ta.focus();
    return;
  }
  focusCell(clamp(nc, 0, cols - 1), clamp(nr, 0, rows - 1));
}

function clearCardWithUndo(ri, ci, row) {
  const card = getCard(ri, ci, row);
  if (!card || !cardHasContent(card)) return;
  const snap = clone(card);
  const roundId = getRound(ri).id;
  Object.assign(card, blankCard(card.id));
  touch();
  updateCell(ri, ci, row);
  focusCell(ci, row);
  showUndo('Card cleared', () => {
    const rr = game.rounds.findIndex((x) => x.id === roundId);
    const k = rr >= 0 ? game.rounds[rr].categories.flatMap((c) => c.cards).find((x) => x.id === snap.id) : null;
    if (!k) { toast("That card isn't on the board anymore", { kind: 'error' }); return; }
    Object.assign(k, snap);
    touch();
    renderAll();
  });
}

// ---- column moving (pointer drag + keyboard + buttons)
function moveColumn(ri, from, to) {
  const r = getRound(ri);
  if (!r || from === to || to < 0 || to >= r.categories.length) return;
  const [c] = r.categories.splice(from, 1);
  r.categories.splice(to, 0, c);
  touch();
  sfx.tick();
  renderStage();
  const grip = document.querySelector('.cr-cat[data-col="' + to + '"] .cr-grip');
  if (grip) { grip.focus(); grip.closest('.cr-cat').classList.add('anim-pop'); }
}

function startColumnDrag(e, ri, ci, head, grip) {
  if (e.button !== 0) return;
  e.preventDefault();
  const board = head.closest('.cr-board');
  const heads = Array.from(board.querySelectorAll('.cr-cat'));
  const rects = heads.map((h) => h.getBoundingClientRect());
  const cells = Array.from(board.querySelectorAll('.cr-cell[data-col="' + ci + '"]'));
  const startX = e.clientX;
  let target = ci, moved = false;
  try { grip.setPointerCapture(e.pointerId); } catch {}
  grip.focus({ preventScroll: true });
  const move = (ev) => {
    const dx = ev.clientX - startX;
    if (!moved && Math.abs(dx) > 4) {
      moved = true;
      board.classList.add('is-col-drag');
      head.classList.add('is-lifted');
      cells.forEach((c) => c.classList.add('is-lifted'));
    }
    if (!moved) return;
    const tilt = clamp(dx / 40, -3, 3);
    head.style.transform = 'translateX(' + dx + 'px) rotate(' + tilt + 'deg)';
    cells.forEach((c) => { c.style.transform = 'translateX(' + dx + 'px)'; });
    const t = rects.filter((rc) => ev.clientX > rc.left + rc.width / 2).length;
    target = t > ci ? t - 1 : t;
    heads.forEach((h, i) => {
      h.classList.toggle('is-drop-before', i === target && target < ci);
      h.classList.toggle('is-drop-after', i === target && target > ci);
    });
  };
  const end = (commit) => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', onUp);
    grip.removeEventListener('pointercancel', onCancel);
    board.classList.remove('is-col-drag');
    head.classList.remove('is-lifted');
    head.style.transform = '';
    cells.forEach((c) => { c.classList.remove('is-lifted'); c.style.transform = ''; });
    heads.forEach((h) => h.classList.remove('is-drop-before', 'is-drop-after'));
    if (commit && moved && target !== ci) moveColumn(ri, ci, target);
  };
  const onUp = () => end(true);
  const onCancel = () => end(false);
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', onUp);
  grip.addEventListener('pointercancel', onCancel);
}

// ---- card drag to swap (HTML5 drag and drop)
const CELL_MIME = 'application/x-buzzboard-cell';
function wireCardDrag(board, ri) {
  let src = null;
  board.addEventListener('dragstart', (e) => {
    const cell = e.target.closest && e.target.closest('.cr-cell');
    if (!cell || cell.classList.contains('is-empty')) return;
    src = { ci: +cell.dataset.col, row: +cell.dataset.row };
    try { e.dataTransfer.setData(CELL_MIME, src.ci + ':' + src.row); e.dataTransfer.setData('text/plain', ''); } catch {}
    e.dataTransfer.effectAllowed = 'move';
    cell.classList.add('is-dragging');
  });
  board.addEventListener('dragend', () => {
    src = null;
    board.querySelectorAll('.is-dragging, .is-drop').forEach((n) => n.classList.remove('is-dragging', 'is-drop'));
  });
  board.addEventListener('dragover', (e) => {
    if (!src) return;
    const cell = e.target.closest && e.target.closest('.cr-cell');
    if (!cell) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    board.querySelectorAll('.is-drop').forEach((n) => { if (n !== cell) n.classList.remove('is-drop'); });
    cell.classList.add('is-drop');
  });
  board.addEventListener('dragleave', (e) => {
    const cell = e.target.closest && e.target.closest('.cr-cell');
    if (cell && !cell.contains(e.relatedTarget)) cell.classList.remove('is-drop');
  });
  board.addEventListener('drop', (e) => {
    if (!src) return;
    const cell = e.target.closest && e.target.closest('.cr-cell');
    if (!cell) return;
    e.preventDefault();
    const to = { ci: +cell.dataset.col, row: +cell.dataset.row };
    const from = src;
    src = null;
    if (from.ci === to.ci && from.row === to.row) return;
    const r = getRound(ri);
    if (!r || !r.categories[from.ci] || !r.categories[to.ci]) return;
    const a = r.categories[from.ci].cards[from.row];
    const b = r.categories[to.ci].cards[to.row];
    if (!a || !b) return;
    r.categories[from.ci].cards[from.row] = b;
    r.categories[to.ci].cards[to.row] = a;
    touch();
    sfx.tick();
    renderStage();
    for (const p of [from, to]) {
      const n = document.querySelector('.cr-board .cr-cell[data-col="' + p.ci + '"][data-row="' + p.row + '"]');
      if (n) n.classList.add('anim-pop');
    }
    focusCell(to.ci, to.row);
  });
}

// ---- size changes
function addColumn(ri) {
  const r = getRound(ri);
  if (!r || r.categories.length >= MAX_COLUMNS) return;
  r.categories.push(blankCategory(Math.max(1, rowsOf(r))));
  touch();
  renderStage();
  renderSide();
  const ta = document.querySelector('.cr-cat[data-col="' + (r.categories.length - 1) + '"]');
  if (ta) ta.classList.add('anim-pop');
}
async function removeColumn(ri, ci) {
  let r = getRound(ri);
  if (!r || r.categories.length <= 1) return;
  if (ci === undefined) ci = r.categories.length - 1;
  let cat = r.categories[ci];
  if (!cat) return;
  const roundId = r.id, catId = cat.id;
  if (catHasContent(cat)) {
    const n = cat.cards.filter((k) => !isCardEmpty(k)).length;
    const ok = await confirmDialog('"' + catLabel(r, ci) + '"' + (n ? ' and its ' + n + (n === 1 ? ' question' : ' questions') : '') + ' will be removed.', { title: 'Remove this category?', okLabel: 'Remove', danger: true });
    if (!ok) return;
    // An autosave may have replaced `game` while the dialog was open: look everything up again.
    r = roundById(roundId);
    ci = r ? r.categories.findIndex((c) => c.id === catId) : -1;
    if (!r || ci < 0 || r.categories.length <= 1) return;
    cat = r.categories[ci];
  }
  const snap = clone(cat);
  r.categories.splice(ci, 1);
  touch();
  renderStage();
  renderSide();
  if (catHasContent(snap)) {
    showUndo('Category removed', () => {
      // Put back only the removed category, so edits made since are kept.
      const rr = roundById(roundId);
      if (!rr) { toast("That round isn't on the board anymore", { kind: 'error' }); return; }
      if (rr.categories.some((c) => c.id === snap.id)) return;
      if (rr.categories.length >= MAX_COLUMNS) { toast('This round already has ' + MAX_COLUMNS + ' categories', { kind: 'error' }); return; }
      rr.categories.splice(clamp(ci, 0, rr.categories.length), 0, snap);
      evenRows(rr);
      touch();
      renderAll();
    });
  }
}
function addRow(ri) {
  const r = getRound(ri);
  if (!r || rowsOf(r) >= MAX_ROWS) return;
  r.categories.forEach((c) => c.cards.push(blankCard()));
  touch();
  renderStage();
  renderSide();
}
async function removeRow(ri) {
  let r = getRound(ri);
  const rows = rowsOf(r);
  if (!r || rows <= 1) return;
  const idx = rows - 1;
  const roundId = r.id;
  const lost = r.categories.filter((c) => cardHasContent(c.cards[idx])).length;
  if (lost) {
    const ok = await confirmDialog('The bottom row (' + formatPoints(rows * r.pointStep) + ' points) has ' + lost + (lost === 1 ? ' card' : ' cards') + ' with content. They will be removed.', { title: 'Remove the last row?', okLabel: 'Remove row', danger: true });
    if (!ok) return;
    // An autosave may have replaced `game` while the dialog was open: look the round up again.
    r = roundById(roundId);
    if (!r || rowsOf(r) !== rows) return;
  }
  // Remember just the removed cards, by category id.
  const removed = r.categories.map((c) => ({ catId: c.id, card: c.cards[idx] ? clone(c.cards[idx]) : null }));
  r.categories.forEach((c) => { c.cards.length = Math.min(c.cards.length, idx); });
  touch();
  renderStage();
  renderSide();
  if (lost) {
    showUndo('Row removed', () => {
      const rr = roundById(roundId);
      if (!rr) { toast("That round isn't on the board anymore", { kind: 'error' }); return; }
      if (rowsOf(rr) >= MAX_ROWS) { toast('This round already has ' + MAX_ROWS + ' rows', { kind: 'error' }); return; }
      const at = Math.min(idx, rowsOf(rr));
      rr.categories.forEach((c) => {
        const hit = removed.find((x) => x.catId === c.id);
        c.cards.splice(Math.min(at, c.cards.length), 0, hit && hit.card ? hit.card : blankCard());
      });
      evenRows(rr);
      touch();
      renderAll();
    });
  }
}

// ------------------------------------------------------------------ shared field widgets
function richEditor({ value, placeholder, softMax, onChange, label, id, compact }) {
  const wrap = el('div', { class: 'cr-richwrap' + (compact ? ' is-compact' : '') });
  const ed = el('div', { class: 'cr-rich', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': label, 'data-placeholder': placeholder || '', spellcheck: 'true', id: id || null });
  ed.innerHTML = sanitizeRich(value || '');
  const counter = el('span', { class: 'cr-counter', 'aria-live': 'off' });
  const tools = [['bold', 'B', 'Bold (Ctrl+B)'], ['italic', 'I', 'Italic (Ctrl+I)'], ['superscript', 'x<sup>2</sup>', 'Superscript'], ['subscript', 'x<sub>2</sub>', 'Subscript']];
  const bar = el('div', { class: 'cr-toolbar', role: 'toolbar', 'aria-label': label + ' formatting' });
  const btns = tools.map(([cmd, txt, title]) => {
    const b = el('button', { type: 'button', class: 'cr-tool cr-tool-' + cmd, title, 'aria-label': title, 'aria-pressed': 'false', html: txt });
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      ed.focus();
      try { document.execCommand(cmd, false, null); } catch {}
      emit();
      syncState();
    });
    bar.append(b);
    return [cmd, b];
  });
  function syncState() {
    for (const [cmd, b] of btns) {
      let on = false;
      try { on = document.queryCommandState(cmd); } catch {}
      b.setAttribute('aria-pressed', String(!!on));
      b.classList.toggle('is-on', !!on);
    }
  }
  function count() {
    const n = richToText(ed.innerHTML).length;
    counter.textContent = n + (softMax ? ' / ' + softMax : '');
    counter.classList.toggle('is-over', !!softMax && n > softMax);
    counter.title = softMax && n > softMax ? 'Long text is hard to read on a big screen' : '';
  }
  function emit() {
    let html = sanitizeRich(ed.innerHTML);
    if (!richToText(html)) html = '';
    if (!html && /^(\s|<br\s*\/?>|&nbsp;)*$/i.test(ed.innerHTML)) ed.innerHTML = ''; // show the placeholder again
    count();
    onChange(html);
  }
  ed.addEventListener('input', emit);
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      if (compact) return;
      try { document.execCommand('insertLineBreak'); } catch { try { document.execCommand('insertHTML', false, '<br>'); } catch {} }
      emit();
    }
  });
  ed.addEventListener('keyup', syncState);
  ed.addEventListener('mouseup', syncState);
  ed.addEventListener('focus', syncState);
  ed.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    if (cd.files && cd.files.length) return; // images are handled by the editor's paste handler
    e.preventDefault();
    const html = cd.getData('text/html');
    let insert;
    if (html) insert = sanitizeRich(html);
    else insert = escText(cd.getData('text/plain')).replace(/\r?\n/g, compact ? ' ' : '<br>');
    try { document.execCommand('insertHTML', false, insert); } catch {}
    emit();
  });
  ed.addEventListener('drop', (e) => { if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) e.preventDefault(); });
  count();
  wrap.append(el('div', { class: 'cr-rich-top' }, bar, counter), ed);
  wrap.editable = ed;
  return wrap;
}

function dropZone({ group, label, hint, onUploaded, compact }) {
  const input = el('input', { type: 'file', accept: ACCEPT_ATTR[group], class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true' });
  const labelEl = el('span', { class: 'cr-drop-label', text: label });
  const zone = el('div', { class: 'cr-drop' + (compact ? ' is-compact' : ''), role: 'button', tabindex: '0', 'aria-label': label },
    el('span', { class: 'cr-drop-icon', html: ICON.upload }), labelEl, hint ? el('span', { class: 'cr-drop-hint', text: hint }) : null, input);
  let busy = false;
  async function handle(file) {
    if (!file || busy) return;
    busy = true;
    zone.classList.add('is-busy');
    labelEl.textContent = 'Uploading...';
    try {
      const url = await uploadChecked(file, group);
      onUploaded(url, file);
    } catch (e) {
      toast(e.message || 'Upload failed', { kind: 'error' });
      zone.classList.remove('anim-shake');
      void zone.offsetWidth;
      zone.classList.add('anim-shake');
    } finally {
      busy = false;
      zone.classList.remove('is-busy');
      labelEl.textContent = label;
    }
  }
  zone.addEventListener('click', (e) => { if (e.target !== input) input.click(); });
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { const f = input.files && input.files[0]; input.value = ''; handle(f); });
  zone.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); zone.classList.add('is-over'); } });
  zone.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; zone.classList.add('is-over'); } });
  zone.addEventListener('dragleave', (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('is-over'); });
  zone.addEventListener('drop', (e) => {
    zone.classList.remove('is-over');
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    handle(e.dataTransfer.files[0]);
  });
  zone.upload = handle;
  return zone;
}
function hasFiles(e) {
  const t = e.dataTransfer && e.dataTransfer.types;
  return !!t && Array.from(t).includes('Files');
}

function imageField({ get, set, label, hint, removeLabel }) {
  const wrap = el('div', { class: 'cr-imgfield' });
  function render() {
    wrap.replaceChildren();
    const url = get();
    if (url) {
      const img = el('img', { src: url, alt: '' });
      img.addEventListener('error', () => img.classList.add('is-broken'));
      wrap.append(el('div', { class: 'cr-imgprev anim-pop' }, img,
        el('button', { type: 'button', class: 'btn btn-danger btn-sm cr-imgprev-remove', onclick: () => { set(null); render(); } }, removeLabel || 'Remove')));
    } else {
      wrap.append(dropZone({ group: 'image', label, hint, compact: true, onUploaded: (u) => { set(u); render(); } }));
    }
  }
  render();
  wrap.refresh = render;
  return wrap;
}

function mediaEditor({ get, set }) {
  const root = el('div', { class: 'cr-media' });
  let tab = (get() && get().kind) || 'image';
  let preview = null;
  const tabs = el('div', { class: 'segmented cr-media-tabs', role: 'tablist', 'aria-label': 'Media type' });
  const panel = el('div', { class: 'cr-media-panel', role: 'tabpanel' });
  const KINDS = [['image', 'Image'], ['video', 'Video'], ['music', 'Music']];
  function stop() { if (preview && preview.stopMedia) { try { preview.stopMedia(); } catch {} } preview = null; }
  function apply(media) { stop(); set(media); renderTabs(); renderPanel(); }
  function renderTabs() {
    const cur = get();
    tabs.replaceChildren(...KINDS.map(([k, l]) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(tab === k), class: tab === k ? 'is-on' : '',
      onclick: () => { if (tab !== k) { tab = k; renderTabs(); renderPanel(); } },
    }, el('span', { class: 'cr-ic', html: ICON[k] }), l, cur && cur.kind === k ? el('span', { class: 'cr-dot', title: 'In use' }) : null)));
  }
  function renderPanel() {
    stop();
    panel.replaceChildren();
    const m = get();
    if (m && m.kind === tab) {
      preview = mediaElement(m, { autoplay: false, controls: true });
      const yt = youtubeId(m.url);
      panel.append(
        el('div', { class: 'cr-media-preview anim-fade' }, preview || el('p', { class: 'muted', text: 'Preview not available' })),
        el('div', { class: 'cr-media-foot' },
          el('span', { class: 'small muted truncate', text: yt ? 'YouTube: ' + m.url : m.kind === 'image' ? 'Uploaded image' : 'Uploaded file' }),
          el('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => apply(null) }, 'Remove ' + (m.kind === 'music' ? 'music' : m.kind))),
      );
      return;
    }
    if (m) panel.append(el('p', { class: 'cr-note', text: 'This card already has ' + KIND_NAME[m.kind] + '. Adding ' + KIND_NAME[tab] + ' will replace it.' }));
    if (tab === 'image') {
      panel.append(dropZone({ group: 'image', label: 'Drop an image here, or click to choose', hint: 'PNG, JPG, GIF or WebP, up to ' + uploadLimitText() + '. You can also paste an image.', onUploaded: (u) => apply({ kind: 'image', url: u }) }));
      return;
    }
    const yt = el('input', { class: 'input', type: 'url', placeholder: 'Paste a YouTube link', 'aria-label': 'YouTube link', autocomplete: 'off' });
    const add = el('button', { type: 'button', class: 'btn btn-primary', text: 'Add' });
    const go = () => {
      const v = yt.value.trim();
      if (!youtubeId(v)) { toast("That doesn't look like a YouTube link", { kind: 'error' }); yt.focus(); return; }
      apply({ kind: tab, url: v });
    };
    add.addEventListener('click', go);
    yt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); go(); } });
    panel.append(
      el('div', { class: 'cr-yt-row' }, yt, add),
      el('div', { class: 'cr-or' }, el('span', { text: 'or' })),
      dropZone({
        group: tab === 'video' ? 'video' : 'audio',
        label: tab === 'video' ? 'Upload a video (MP4 or WebM)' : 'Upload an audio file',
        hint: tab === 'video' ? 'Up to ' + uploadLimitText() : 'MP3, M4A, WAV or OGG, up to ' + uploadLimitText(),
        compact: true,
        onUploaded: (u) => apply({ kind: tab, url: u }),
      }),
    );
    if (tab === 'music') panel.append(el('p', { class: 'small muted mt-2', text: 'Music plays as sound only. For a YouTube link the video stays hidden.' }));
  }
  root.append(tabs, panel);
  renderTabs();
  renderPanel();
  root.stop = stop;
  root.setImage = (url) => { tab = 'image'; apply({ kind: 'image', url }); };
  return root;
}

function timeChips({ get, set }) {
  const wrap = el('div', { class: 'cr-chips', role: 'radiogroup', 'aria-label': 'Time limit' });
  const render = () => {
    wrap.replaceChildren(...TIME_LIMITS.map((s) => {
      const on = get() === s;
      return el('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: 'cr-chip' + (on ? ' is-on' : ''), onclick: () => { set(s); render(); } }, timeLabel(s));
    }));
  };
  render();
  wrap.refresh = render;
  return wrap;
}

function fieldLabel(text, extra) {
  return el('div', { class: 'cr-flabel' }, el('span', { class: 'field-label', text }), extra || null);
}

// ------------------------------------------------------------------ card editor modal
function cardOrder(ri) {
  const r = getRound(ri);
  const out = [];
  if (!r) return out;
  r.categories.forEach((c, ci) => c.cards.forEach((_, row) => out.push([ci, row])));
  return out;
}

function openCardEditor(ri, ci, row) {
  if (!getCard(ri, ci, row)) return;
  if (editor) { editor.go(ci, row); return; }
  const back = el('div', { class: 'modal-backdrop cr-ed-back' });
  const box = el('div', { class: 'modal cr-editor', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cr-ed-title' });
  back.append(box);
  document.body.append(back);
  document.body.classList.add('cr-modal-open');
  const ed = { ri, ci, row, back, box, media: null, answerImg: null, lastFocus: document.activeElement, downOnBack: false };
  editor = ed;
  const C = () => getCard(ed.ri, ed.ci, ed.row);

  function changed() {
    touch();
    updateCell(ed.ri, ed.ci, ed.row);
    syncHead();
  }
  let syncHead = () => {};

  function render(dir) {
    if (ed.media) ed.media.stop();
    const r = getRound(ed.ri);
    const card = C();
    if (!r || !card) { close(); return; }
    const order = cardOrder(ed.ri);
    const idx = order.findIndex(([a, b]) => a === ed.ci && b === ed.row);
    const value = (ed.row + 1) * r.pointStep;

    const prev = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Previous card (Page Up)', title: 'Previous card (Page Up)', html: ICON.left, disabled: idx <= 0, onclick: () => step(-1) });
    const next = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Next card (Page Down)', title: 'Next card (Page Down)', html: ICON.right, disabled: idx >= order.length - 1, onclick: () => step(1) });
    const closeBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Close', title: 'Close (Esc)', html: ICON.close, onclick: close });
    const status = el('span', { class: 'cr-ed-status' });
    syncHead = () => {
      const k = C();
      if (!k) return;
      status.replaceChildren();
      if (isCardEmpty(k)) status.append(el('span', { class: 'cr-pill is-soft', text: 'Empty card' }));
      else if (!answerText(k)) status.append(el('span', { class: 'cr-pill is-warn', text: 'Needs an answer' }));
      else status.append(el('span', { class: 'cr-pill is-ok', html: ICON.check + '<span>Ready</span>' }));
    };
    const head = el('div', { class: 'cr-ed-head' },
      el('div', { class: 'cr-ed-titlewrap' },
        el('h2', { class: 'modal-title cr-ed-title', id: 'cr-ed-title' }, el('span', { class: 'cr-ed-cat', text: catLabel(r, ed.ci) }), el('span', { class: 'cr-ed-value points', text: formatPoints(value) })),
        el('div', { class: 'cr-ed-sub' }, el('span', { text: r.name + ' · card ' + (idx + 1) + ' of ' + order.length }), status)),
      el('div', { class: 'cr-ed-nav' }, prev, next, closeBtn));

    // --- left column: type, question, choices, media
    const typeSeg = el('div', { class: 'segmented cr-type', role: 'radiogroup', 'aria-label': 'Question type' });
    const choicesWrap = el('div', { class: 'cr-choices' });
    const renderType = () => {
      const k = C();
      typeSeg.replaceChildren(...[['regular', 'Regular'], ['choice', 'Multiple choice']].map(([t, l]) => el('button', {
        type: 'button', role: 'radio', 'aria-checked': String(k.type === t), class: k.type === t ? 'is-on' : '',
        onclick: () => {
          const kk = C();
          if (kk.type === t) return;
          kk.type = t;
          if (t === 'choice') { if (!Array.isArray(kk.choices)) kk.choices = []; while (kk.choices.length < 2) kk.choices.push(''); }
          changed();
          renderType();
          renderChoices();
          if (t === 'choice') { const f = choicesWrap.querySelector('input[type="text"]'); if (f) f.focus(); }
        },
      }, l)));
    };
    const radioName = 'cr-correct-' + rid('x');
    const renderChoices = () => {
      const k = C();
      choicesWrap.replaceChildren();
      choicesWrap.classList.toggle('hidden', k.type !== 'choice');
      if (k.type !== 'choice') return;
      if (!Array.isArray(k.choices)) k.choices = [];
      while (k.choices.length < 2) k.choices.push('');
      k.correctChoice = clamp(k.correctChoice | 0, 0, k.choices.length - 1);
      choicesWrap.append(fieldLabel('Choices', el('span', { class: 'field-hint', text: 'Pick the correct one' })));
      k.choices.forEach((txt, i) => {
        const L = 'ABCD'[i];
        const radio = el('input', { type: 'radio', name: radioName, 'aria-label': 'Choice ' + L + ' is correct', checked: k.correctChoice === i });
        radio.addEventListener('change', () => { C().correctChoice = i; changed(); renderChoices(); });
        const input = el('input', { type: 'text', class: 'input', maxlength: '200', placeholder: 'Choice ' + L, 'aria-label': 'Choice ' + L });
        input.value = txt;
        input.addEventListener('input', () => { const kk = C(); if (kk && kk.choices) { kk.choices[i] = input.value; changed(); } });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            const all = choicesWrap.querySelectorAll('input[type="text"]');
            if (all[i + 1]) all[i + 1].focus();
          }
        });
        const rm = el('button', { type: 'button', class: 'cr-mini is-danger', 'aria-label': 'Remove choice ' + L, title: 'Remove choice', html: ICON.close, disabled: k.choices.length <= 2 });
        rm.addEventListener('click', () => {
          const kk = C();
          if (kk.choices.length <= 2) return;
          kk.choices.splice(i, 1);
          if (kk.correctChoice > i) kk.correctChoice--;
          kk.correctChoice = clamp(kk.correctChoice, 0, kk.choices.length - 1);
          changed();
          renderChoices();
        });
        choicesWrap.append(el('label', { class: 'cr-choice' + (k.correctChoice === i ? ' is-correct' : '') }, radio, el('span', { class: 'cr-choice-letter', text: L }), input, rm));
      });
      if (k.choices.length < 4) {
        choicesWrap.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm cr-add-choice', onclick: () => {
          const kk = C();
          if (kk.choices.length >= 4) return;
          kk.choices.push('');
          changed();
          renderChoices();
          const all = choicesWrap.querySelectorAll('input[type="text"]');
          if (all.length) all[all.length - 1].focus();
        } }, el('span', { class: 'cr-ic', html: ICON.plus }), 'Add choice'));
      }
    };
    renderType();
    renderChoices();

    const question = richEditor({ value: card.question, placeholder: 'Type the question...', softMax: 250, label: 'Question', id: 'cr-q', onChange: (html) => { const k = C(); if (k) { k.question = html; changed(); } } });
    ed.media = mediaEditor({ get: () => (C() ? C().media : null), set: (m) => { const k = C(); if (k) { k.media = m; changed(); } } });

    const left = el('div', { class: 'cr-ed-col' },
      el('div', { class: 'cr-ed-block' }, fieldLabel('Question type'), typeSeg),
      el('div', { class: 'cr-ed-block' }, fieldLabel('Question'), question),
      choicesWrap,
      el('div', { class: 'cr-ed-block' }, fieldLabel('Picture, video or music', el('span', { class: 'field-hint', text: 'Optional' })), ed.media));

    // --- right column: answer, answer image, time, daily double
    const answer = richEditor({ value: card.answer, placeholder: 'Type the answer...', softMax: 120, label: 'Answer', compact: true, onChange: (html) => { const k = C(); if (k) { k.answer = html; changed(); } } });
    ed.answerImg = imageField({ get: () => (C() ? C().answerImage : null), set: (u) => { const k = C(); if (k) { k.answerImage = u; changed(); } }, label: 'Add an answer picture', hint: 'Shown with the answer' });
    const chips = timeChips({ get: () => (C() ? C().timeLimit : DEFAULT_TIME_LIMIT), set: (s) => { const k = C(); if (k) { k.timeLimit = s; changed(); } } });
    const allTime = el('button', { type: 'button', class: 'cr-link', text: 'Use for every card in this round' });
    allTime.addEventListener('click', () => {
      const rr = getRound(ed.ri);
      const k = C();
      if (!rr || !k) return;
      let n = 0;
      rr.categories.forEach((c) => c.cards.forEach((x) => { x.timeLimit = k.timeLimit; n++; }));
      touch();
      renderStage();
      toast(timeLabel(k.timeLimit) + ' set for all ' + n + ' cards in ' + rr.name, { kind: 'success' });
    });
    const dd = el('input', { type: 'checkbox', checked: !!card.dailyDouble });
    dd.addEventListener('change', () => { const k = C(); if (k) { k.dailyDouble = dd.checked; changed(); if (dd.checked) sfx.reveal(); } });
    const help = el('span', { class: 'cr-help' },
      el('button', { type: 'button', class: 'cr-help-btn', 'aria-label': 'What is a daily double?', 'aria-describedby': 'cr-dd-tip', text: '?' }),
      el('span', { class: 'cr-tip', role: 'tooltip', id: 'cr-dd-tip', text: "Only the team whose turn it is answers. They bet some of their points first, from 5 up to their score (or the round's top value). Right adds the bet, wrong takes it away." }));

    const right = el('div', { class: 'cr-ed-col' },
      el('div', { class: 'cr-ed-block' }, fieldLabel('Answer'), answer),
      el('div', { class: 'cr-ed-block' }, fieldLabel('Answer picture', el('span', { class: 'field-hint', text: 'Optional' })), ed.answerImg),
      el('div', { class: 'cr-ed-block' }, fieldLabel('Time limit', allTime), chips),
      el('div', { class: 'cr-ed-block cr-dd-row' }, el('label', { class: 'checkbox' }, dd, el('span', { text: 'Daily double' })), help));

    const del = el('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => {
      const r2 = ed.ri, c2 = ed.ci, w2 = ed.row;
      close();
      clearCardWithUndo(r2, c2, w2);
    } }, el('span', { class: 'cr-ic', html: ICON.trash }), 'Delete card');
    del.disabled = !cardHasContent(card);
    const foot = el('div', { class: 'cr-ed-foot' }, del,
      el('span', { class: 'cr-keys small' }, el('kbd', { text: 'Esc' }), ' or ', el('kbd', { text: 'Ctrl' }), '+', el('kbd', { text: 'Enter' }), ' to finish · ', el('kbd', { text: 'PgUp' }), el('kbd', { text: 'PgDn' }), ' to move'),
      el('button', { type: 'button', class: 'btn btn-primary', onclick: close }, 'Done'));

    const body = el('div', { class: 'cr-ed-body' + (dir ? ' cr-slide-' + (dir > 0 ? 'next' : 'prev') : '') }, left, right);
    box.replaceChildren(head, body, foot);
    syncHead();
    // focus the question for empty cards, else the question too (quick editing)
    const q = question.editable;
    setTimeout(() => {
      if (!editor || editor !== ed) return;
      q.focus();
      placeCaretAtEnd(q);
      q.dispatchEvent(new Event('keyup'));
    }, 30);
  }

  function step(d) {
    const order = cardOrder(ed.ri);
    const idx = order.findIndex(([a, b]) => a === ed.ci && b === ed.row);
    const n = order[idx + d];
    if (!n) return;
    ed.ci = n[0];
    ed.row = n[1];
    render(d);
  }
  ed.go = (ci2, row2) => { ed.ci = ci2; ed.row = row2; render(0); };

  function onKey(e) {
    const backs = document.querySelectorAll('.modal-backdrop');
    if (backs[backs.length - 1] !== back) return; // a confirm dialog is on top
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); close(); }
    else if (e.key === 'PageDown') { e.preventDefault(); step(1); }
    else if (e.key === 'PageUp') { e.preventDefault(); step(-1); }
    else if (e.key === 'Tab') trapFocus(e, box);
  }
  async function onPaste(e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const file = Array.from(cd.files || []).find((f) => /^image\//.test(fileType(f)));
    if (!file) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      toast('Uploading the pasted image...');
      const url = await uploadChecked(file, 'image');
      if (editor !== ed || !C()) return;
      ed.media.setImage(url);
      toast('Image added', { kind: 'success' });
    } catch (err) { toast(err.message || 'Upload failed', { kind: 'error' }); }
  }
  function close() {
    if (editor !== ed) return;
    editor = null;
    try { if (ed.media) ed.media.stop(); } catch {}
    document.removeEventListener('keydown', onKey, true);
    back.classList.add('is-closing');
    document.body.classList.remove('cr-modal-open');
    setTimeout(() => back.remove(), 160);
    flush();
    refreshReadiness();
    if (!focusCell(ed.ci, ed.row) && ed.lastFocus && ed.lastFocus.focus) { try { ed.lastFocus.focus(); } catch {} }
  }
  ed.close = close;
  document.addEventListener('keydown', onKey, true);
  box.addEventListener('paste', onPaste, true);
  back.addEventListener('mousedown', (e) => { ed.downOnBack = e.target === back; });
  back.addEventListener('click', (e) => { if (e.target === back && ed.downOnBack) close(); });
  render(0);
}

function placeCaretAtEnd(node) {
  try {
    const range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
}

function trapFocus(e, box) {
  const f = Array.from(box.querySelectorAll('button:not([disabled]), input:not([disabled]):not([tabindex="-1"]), textarea, select, [contenteditable="true"], [tabindex="0"], a[href], iframe'))
    .filter((n) => n.offsetParent !== null || n === document.activeElement);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// ------------------------------------------------------------------ final round editor
function renderFinalEditor() {
  const F = () => game.final;
  const f = F();
  const wrap = el('div', { class: 'card cr-final anim-fade' });
  const cat = el('input', { type: 'text', class: 'input cr-final-cat', maxlength: '80', placeholder: 'For example: Famous landmarks', 'aria-label': 'Final round category' });
  cat.value = f.category || '';
  cat.addEventListener('input', () => { if (F()) { F().category = cat.value; touch(); } });
  const q = richEditor({ value: f.question, placeholder: 'Type the final question...', softMax: 250, label: 'Final question', onChange: (h) => { if (F()) { F().question = h; touch(); } } });
  const media = mediaEditor({ get: () => (F() ? F().media : null), set: (m) => { if (F()) { F().media = m; touch(); } } });
  stageCleanup.push(() => media.stop());
  const a = richEditor({ value: f.answer, placeholder: 'Type the answer...', softMax: 120, compact: true, label: 'Final answer', onChange: (h) => { if (F()) { F().answer = h; touch(); } } });
  const img = imageField({ get: () => (F() ? F().answerImage : null), set: (u) => { if (F()) { F().answerImage = u; touch(); } }, label: 'Add an answer picture', hint: 'Shown with the answer' });
  const chips = timeChips({ get: () => (F() ? F().timeLimit : DEFAULT_TIME_LIMIT), set: (s) => { if (F()) { F().timeLimit = s; touch(); } } });

  wrap.append(
    el('div', { class: 'cr-final-head' },
      el('span', { class: 'cr-final-star', html: ICON.star }),
      el('div', null,
        el('h2', { text: 'Final round' }),
        el('p', { class: 'muted', text: 'Everyone gets one last question. Teams see the category first and bet up to their score, then answer on their phones. You mark each team right or wrong.' }))),
    el('div', { class: 'cr-final-grid' },
      el('div', { class: 'cr-ed-col' },
        el('div', { class: 'cr-ed-block' }, fieldLabel('Category'), cat),
        el('div', { class: 'cr-ed-block' }, fieldLabel('Question'), q),
        el('div', { class: 'cr-ed-block' }, fieldLabel('Picture, video or music', el('span', { class: 'field-hint', text: 'Optional' })), media)),
      el('div', { class: 'cr-ed-col' },
        el('div', { class: 'cr-ed-block' }, fieldLabel('Answer'), a),
        el('div', { class: 'cr-ed-block' }, fieldLabel('Answer picture', el('span', { class: 'field-hint', text: 'Optional' })), img),
        el('div', { class: 'cr-ed-block' }, fieldLabel('Time to answer'), chips),
        el('div', { class: 'cr-final-remove' },
          el('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: removeFinal }, el('span', { class: 'cr-ic', html: ICON.trash }), 'Remove final round')))),
  );
  return wrap;
}

// ------------------------------------------------------------------ side panel
function renderSide() {
  const side = $('#side');
  side.replaceChildren();
  if (typeof view.tab === 'number') {
    const ri = view.tab;
    const r = getRound(ri);
    if (r) {
      const cols = r.categories.length, rows = rowsOf(r);
      side.append(el('section', { class: 'cr-side-sec' },
        el('h3', { class: 'cr-side-title', text: 'Board size' }),
        stepper('Categories', cols, 1, MAX_COLUMNS, () => removeColumn(ri), () => addColumn(ri)),
        stepper('Rows', rows, 1, MAX_ROWS, () => removeRow(ri), () => addRow(ri))));

      const custom = r.pointStep !== 100 && r.pointStep !== 200;
      const seg = el('div', { class: 'segmented cr-seg-dark', role: 'radiogroup', 'aria-label': 'Points per row' });
      const customInput = el('input', { type: 'number', class: 'input cr-step-input', min: '1', max: '100000', step: '1', 'aria-label': 'Custom points per row' });
      customInput.value = String(r.pointStep);
      const customRow = el('div', { class: 'cr-step-custom' + (custom ? '' : ' hidden') }, el('span', { class: 'small', text: 'Points per row' }), customInput);
      const valuesHint = el('p', { class: 'small muted cr-values' });
      const showValues = () => {
        const rr = getRound(ri);
        if (!rr) return;
        const vals = Array.from({ length: rowsOf(rr) }, (_, i) => formatPoints((i + 1) * rr.pointStep));
        valuesHint.textContent = 'Values: ' + vals.join(', ');
      };
      const setStep = (v) => {
        const rr = getRound(ri);
        if (!rr) return;
        const n = clamp(Math.round(Number(v)) || 0, 1, 100000);
        if (n === rr.pointStep) return;
        rr.pointStep = n;
        touch();
        renderStage();
        showValues();
      };
      const opts = [['100', 100], ['200', 200], ['Custom', 'custom']];
      const renderSeg = (customOn) => {
        const rr = getRound(ri);
        seg.replaceChildren(...opts.map(([l, v]) => {
          const on = v === 'custom' ? customOn : (!customOn && rr.pointStep === v);
          return el('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: on ? 'is-on' : '', onclick: () => {
            if (v === 'custom') { customRow.classList.remove('hidden'); renderSeg(true); customInput.focus(); customInput.select(); }
            else { customRow.classList.add('hidden'); setStep(v); customInput.value = String(v); renderSeg(false); }
          } }, l);
        }));
      };
      renderSeg(custom);
      customInput.addEventListener('input', () => { if (customInput.value !== '' && Number(customInput.value) >= 1) setStep(customInput.value); });
      customInput.addEventListener('blur', () => { const rr = getRound(ri); if (rr) customInput.value = String(rr.pointStep); });
      showValues();
      side.append(el('section', { class: 'cr-side-sec' },
        el('h3', { class: 'cr-side-title', text: 'Point values' }), seg, customRow, valuesHint));

      side.append(el('section', { class: 'cr-side-sec' },
        el('button', { type: 'button', class: 'btn btn-secondary btn-block', onclick: openPasteHelper }, el('span', { class: 'cr-ic', html: ICON.paste }), 'Paste questions'),
        el('p', { class: 'small muted mt-2', text: 'Fill this round from a list or a spreadsheet: Category | Question | Answer.' })));
    }
  } else {
    side.append(el('section', { class: 'cr-side-sec' },
      el('h3', { class: 'cr-side-title', text: 'Final round' }),
      el('p', { class: 'small muted', text: 'The host starts the final round from the board when the regular rounds are done. Teams bet from 0 up to their score.' })));
  }

  // look and feel
  const themeSeg = el('div', { class: 'cr-themes', role: 'radiogroup', 'aria-label': 'Theme' });
  const renderThemes = () => {
    themeSeg.replaceChildren(...THEMES.map((t) => {
      const on = game.theme === t.id;
      return el('button', { type: 'button', role: 'radio', 'aria-checked': String(on), class: 'cr-theme cr-theme-' + t.id + (on ? ' is-on' : ''), onclick: () => {
        if (game.theme === t.id) return;
        game.theme = t.id;
        applyTheme(game);
        touch();
        renderThemes();
      } }, el('span', { class: 'cr-theme-swatch', 'aria-hidden': 'true' }), el('span', { text: t.name }));
    }));
  };
  renderThemes();
  const bgNote = el('p', { class: 'small muted' + (game.background ? '' : ' hidden'), text: 'The background picture covers the theme scenery.' });
  const bg = imageField({
    get: () => game.background,
    set: (u) => { game.background = u; applyTheme(game); touch(); bgNote.classList.toggle('hidden', !u); },
    label: 'Drop a background picture, or click to choose',
    hint: 'Optional. Wide pictures look best.',
    removeLabel: 'Remove background',
  });
  side.append(el('section', { class: 'cr-side-sec' },
    el('h3', { class: 'cr-side-title', text: 'Look' }), themeSeg,
    el('div', { class: 'cr-flabel mt-3' }, el('span', { class: 'field-label', text: 'Background picture' })), bg, bgNote));

  side.append(el('section', { class: 'cr-side-sec' },
    el('h3', { class: 'cr-side-title', text: 'Board check' }),
    el('ul', { class: 'cr-checklist', id: 'side-check' })));
  refreshReadiness();
}

function stepper(label, value, min, max, onDec, onInc) {
  return el('div', { class: 'cr-stepper' },
    el('span', { class: 'cr-stepper-label', text: label }),
    el('div', { class: 'cr-stepper-ctl' },
      el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'Fewer ' + label.toLowerCase(), disabled: value <= min, html: ICON.minus, onclick: onDec }),
      el('output', { class: 'points cr-stepper-val', 'aria-live': 'polite', text: String(value) }),
      el('button', { type: 'button', class: 'btn btn-ghost btn-icon btn-sm', 'aria-label': 'More ' + label.toLowerCase(), disabled: value >= max, html: ICON.plus, onclick: onInc })));
}

// ------------------------------------------------------------------ readiness
function readiness() {
  const out = { total: 0, filled: 0, empty: 0, noAnswer: 0, noName: 0, badChoice: 0, dd: 0, final: null, where: [] };
  if (!game) return out;
  game.rounds.forEach((r) => {
    r.categories.forEach((c, ci) => {
      let catFilled = 0;
      c.cards.forEach((k, row) => {
        out.total++;
        if (isCardEmpty(k)) { out.empty++; return; }
        out.filled++;
        catFilled++;
        if (k.dailyDouble) out.dd++;
        if (!answerText(k)) { out.noAnswer++; if (out.where.length < 6) out.where.push(r.name + ': ' + catLabel(r, ci) + ' for ' + formatPoints((row + 1) * r.pointStep)); }
        if (k.type === 'choice' && (k.choices || []).filter((x) => String(x).trim()).length < 2) out.badChoice++;
      });
      if (catFilled && !c.name.trim()) out.noName++;
    });
  });
  if (game.final) out.final = { question: !!(richToText(game.final.question) || game.final.media), answer: !!richToText(game.final.answer) };
  out.issues = out.noAnswer + out.noName + out.badChoice + (out.final && !(out.final.question && out.final.answer) ? 1 : 0);
  return out;
}

function checkItems(st) {
  const items = [];
  const plural = (n, a, b) => n + ' ' + (n === 1 ? a : b);
  items.push(st.empty === 0
    ? { ok: true, text: 'All ' + st.total + ' cards have a question' }
    : { ok: st.filled > 0 ? 'info' : false, text: st.filled + ' of ' + st.total + ' cards filled. ' + plural(st.empty, 'empty card shows', 'empty cards show') + ' as a blank tile.' });
  items.push(st.noAnswer === 0 ? { ok: true, text: 'Every question has an answer' } : { ok: false, text: plural(st.noAnswer, 'question has', 'questions have') + ' no answer', detail: st.where });
  if (st.noName) items.push({ ok: false, text: plural(st.noName, 'category needs', 'categories need') + ' a name' });
  if (st.badChoice) items.push({ ok: false, text: plural(st.badChoice, 'multiple choice card needs', 'multiple choice cards need') + ' at least 2 choices' });
  items.push({ ok: 'info', text: st.dd ? plural(st.dd, 'daily double', 'daily doubles') + ' hidden on the board' : 'No daily doubles yet' });
  if (st.final) items.push(st.final.question && st.final.answer ? { ok: true, text: 'Final round is ready' } : { ok: false, text: 'Final round needs a ' + (!st.final.question ? 'question' : 'answer') });
  return items;
}

function checkList(items) {
  return items.map((it) => el('li', { class: 'cr-check-item ' + (it.ok === true ? 'is-ok' : it.ok === 'info' ? 'is-info' : 'is-warn') },
    el('span', { class: 'cr-check-ic', html: it.ok === true ? ICON.check : it.ok === 'info' ? ICON.info : ICON.warn }),
    el('span', null, it.text, it.detail && it.detail.length ? el('span', { class: 'cr-check-detail', text: it.detail.join(' · ') }) : null)));
}

function refreshReadiness() {
  if (!game) return;
  const st = readiness();
  const badge = $('#check-badge');
  if (badge) {
    badge.classList.toggle('is-ok', !st.issues);
    badge.innerHTML = st.issues ? String(st.issues) : ICON.check;
    badge.title = st.issues ? st.issues + ' things to check' : 'Looks ready';
  }
  const list = $('#side-check');
  if (list) list.replaceChildren(...checkList(checkItems(st)));
  renderStageHead();
  // The filled/total badges change when the board is resized. Not while a round name is being typed.
  if (!document.querySelector('#tabs .cr-tab-input')) renderTabs();
}

function showChecklist() {
  document.querySelector('.cr-check')?.remove();
  const st = readiness();
  let timer = 0;
  const close = () => { clearTimeout(timer); box.classList.add('is-out'); setTimeout(() => box.remove(), 250); };
  const box = el('div', { class: 'cr-check anim-pop', role: 'status', 'aria-live': 'polite' },
    el('div', { class: 'cr-check-head' },
      el('strong', { text: st.issues ? 'A few things to check' : st.filled ? 'Your board looks ready' : 'Your board is empty' }),
      el('button', { type: 'button', class: 'cr-mini', 'aria-label': 'Close', html: ICON.close, onclick: () => close() })),
    el('ul', { class: 'cr-checklist' }, checkList(checkItems(st))));
  document.body.append(box);
  if (!st.issues && st.filled) sfx.correct();
  timer = setTimeout(close, 9000);
  box.addEventListener('mouseenter', () => clearTimeout(timer));
  box.addEventListener('mouseleave', () => { timer = setTimeout(close, 4000); });
}

// ------------------------------------------------------------------ paste questions helper
function parsePasted(text) {
  const lines = String(text || '').split(/\r?\n/);
  const groups = [];
  const byKey = new Map();
  const bad = [];
  let count = 0;
  lines.forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const parts = (raw.includes('\t') ? raw.split('\t') : raw.split('|')).map((s) => s.trim().replace(/^"(.*)"$/, '$1').trim());
    const [cat, q, a] = [parts[0] || '', parts[1] || '', parts.slice(2).join(raw.includes('\t') ? ' ' : ' | ').trim()];
    if (count === 0 && groups.length === 0 && /^(category|categories|topic)$/i.test(cat) && /^question/i.test(q)) return; // header row
    if (!cat || !q) { bad.push(i + 1); return; }
    const key = cat.toLowerCase();
    let g = byKey.get(key);
    if (!g) { g = { name: cat.slice(0, 80), items: [] }; byKey.set(key, g); groups.push(g); }
    g.items.push({ q: q.slice(0, 4000), a: a.slice(0, 4000) });
    count++;
  });
  return { groups, bad, count };
}

/** Mutates round. Returns { placed, skipped, newCols, cols, rows }. */
function applyPaste(round, groups, mode) {
  let placed = 0, skipped = 0;
  const toCard = (it) => Object.assign(blankCard(), { question: escText(it.q), answer: escText(it.a) });
  if (mode === 'replace') {
    const use = groups.slice(0, MAX_COLUMNS);
    groups.slice(MAX_COLUMNS).forEach((g) => { skipped += g.items.length; });
    const rows = clamp(Math.max(1, ...use.map((g) => Math.min(g.items.length, MAX_ROWS))), 1, MAX_ROWS);
    round.categories = use.map((g) => {
      const cards = g.items.slice(0, MAX_ROWS).map(toCard);
      skipped += Math.max(0, g.items.length - MAX_ROWS);
      placed += cards.length;
      while (cards.length < rows) cards.push(blankCard());
      return { id: rid('g'), name: g.name, cards };
    });
    if (!round.categories.length) round.categories = [blankCategory(rows)];
    return { placed, skipped, cols: round.categories.length, rows };
  }
  // fill empty spots
  for (const g of groups) {
    let ci = round.categories.findIndex((c) => c.name.trim().toLowerCase() === g.name.toLowerCase());
    if (ci === -1) ci = round.categories.findIndex((c) => !catHasContent(c));
    if (ci === -1 && round.categories.length < MAX_COLUMNS) { round.categories.push(blankCategory(rowsOf(round) || 1)); ci = round.categories.length - 1; }
    if (ci === -1) { skipped += g.items.length; continue; }
    const cat = round.categories[ci];
    if (!cat.name.trim()) cat.name = g.name;
    for (const it of g.items) {
      let row = cat.cards.findIndex((k) => !cardHasContent(k));
      if (row === -1 && rowsOf(round) < MAX_ROWS) {
        round.categories.forEach((c) => c.cards.push(blankCard()));
        row = cat.cards.length - 1;
      }
      if (row === -1) { skipped++; continue; }
      const id = cat.cards[row].id;
      cat.cards[row] = Object.assign(toCard(it), { id });
      placed++;
    }
  }
  return { placed, skipped, cols: round.categories.length, rows: rowsOf(round) };
}

function openPasteHelper() {
  const ri = typeof view.tab === 'number' ? view.tab : 0;
  const r0 = getRound(ri);
  if (!r0) return;
  let mode = roundHasContent(r0) ? 'fill' : 'replace';
  const back = el('div', { class: 'modal-backdrop' });
  const box = el('div', { class: 'modal cr-paste', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cr-paste-title' });
  back.append(box);
  const ta = el('textarea', { class: 'textarea cr-paste-input', 'aria-label': 'Questions to paste', spellcheck: 'false',
    placeholder: 'Animals | Which animal is known as the ship of the desert? | The camel\nAnimals | How many hearts does an octopus have? | Three\nSpace | Which planet has the most moons? | Saturn' });
  const modeSeg = el('div', { class: 'segmented cr-paste-mode', role: 'radiogroup', 'aria-label': 'How to add' });
  const previewBox = el('div', { class: 'cr-paste-preview', 'aria-live': 'polite' });
  const summary = el('p', { class: 'cr-paste-summary small' });
  const applyBtn = el('button', { type: 'button', class: 'btn btn-primary', text: 'Add to board', disabled: true });
  const cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel' });
  let parsed = { groups: [], bad: [], count: 0 };
  let timer = 0;

  const renderMode = () => {
    modeSeg.replaceChildren(...[['fill', 'Fill empty spots'], ['replace', 'Replace this round']].map(([m, l]) => el('button', {
      type: 'button', role: 'radio', 'aria-checked': String(mode === m), class: mode === m ? 'is-on' : '', onclick: () => { mode = m; renderMode(); update(); },
    }, l)));
  };
  function update() {
    parsed = parsePasted(ta.value);
    previewBox.replaceChildren();
    const r = getRound(ri);
    if (!r) return;
    if (!parsed.count) {
      summary.textContent = parsed.bad.length ? 'Each line needs at least a category and a question, separated by | or a tab.' : 'Paste one question per line to see a preview.';
      summary.className = 'cr-paste-summary small' + (parsed.bad.length ? ' is-warn' : ' muted');
      applyBtn.disabled = true;
      return;
    }
    const dry = clone(r);
    const res = applyPaste(dry, parsed.groups, mode);
    const parts = [];
    parts.push(res.placed + (res.placed === 1 ? ' question' : ' questions') + ' will be added');
    if (mode === 'replace') parts.push('this replaces everything in ' + r.name + ' (' + res.cols + ' x ' + res.rows + ')');
    if (res.skipped) parts.push(res.skipped + ' won\'t fit (max ' + MAX_COLUMNS + ' categories x ' + MAX_ROWS + ' rows)');
    if (parsed.bad.length) parts.push('skipped line' + (parsed.bad.length === 1 ? ' ' : 's ') + parsed.bad.slice(0, 6).join(', ') + (parsed.bad.length > 6 ? '...' : '') + ' (needs a category and a question)');
    summary.textContent = parts.join(' · ');
    summary.className = 'cr-paste-summary small' + (res.skipped || parsed.bad.length ? ' is-warn' : ' is-ok');
    applyBtn.disabled = res.placed === 0;
    applyBtn.textContent = mode === 'replace' ? 'Replace ' + r.name : 'Add ' + res.placed + (res.placed === 1 ? ' question' : ' questions');
    // mini preview of the resulting round
    const grid = el('div', { class: 'cr-mini-board', style: '--cols:' + dry.categories.length });
    dry.categories.forEach((c) => grid.append(el('div', { class: 'cr-mini-head', text: c.name || '—' })));
    for (let row = 0; row < rowsOf(dry); row++) {
      dry.categories.forEach((c) => {
        const k = c.cards[row];
        const old = r.categories.flatMap((x) => x.cards).some((x) => x.id === k.id && cardHasContent(x) && x.question === k.question);
        const isNew = !isCardEmpty(k) && !old;
        grid.append(el('div', { class: 'cr-mini-cell' + (isCardEmpty(k) ? ' is-empty' : '') + (isNew ? ' is-new' : ''), title: isCardEmpty(k) ? '' : richToText(k.question) + ' → ' + (answerText(k) || 'no answer') },
          isCardEmpty(k) ? '' : el('span', { class: 'cr-mini-q', text: richToText(k.question) }),
          isCardEmpty(k) ? '' : el('span', { class: 'cr-mini-a', text: answerText(k) || 'No answer' })));
      });
    }
    previewBox.append(grid);
  }
  function close() {
    document.removeEventListener('keydown', onKey, true);
    back.remove();
    const b = document.querySelector('.cr-side .btn-secondary');
    if (b) b.focus();
  }
  function apply() {
    const r = getRound(ri);
    if (!r || !parsed.count) return;
    const snap = clone(r);
    const res = applyPaste(r, parsed.groups, mode);
    touch();
    close();
    renderAll(true);
    sfx.correct();
    toast('Added ' + res.placed + (res.placed === 1 ? ' question' : ' questions') + ' to ' + r.name, { kind: 'success' });
    showUndo('Pasted ' + res.placed + (res.placed === 1 ? ' question' : ' questions'), () => restoreRound(snap, ri), { untilEdit: true });
  }
  function onKey(e) {
    const backs = document.querySelectorAll('.modal-backdrop');
    if (backs[backs.length - 1] !== back) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (!applyBtn.disabled) apply(); }
    else if (e.key === 'Tab') trapFocus(e, box);
  }
  ta.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 120); });
  applyBtn.addEventListener('click', apply);
  cancelBtn.addEventListener('click', close);
  back.addEventListener('mousedown', (e) => { back.dataset.down = e.target === back ? '1' : ''; });
  back.addEventListener('click', (e) => { if (e.target === back && back.dataset.down === '1') close(); });
  document.addEventListener('keydown', onKey, true);
  renderMode();
  box.append(
    el('h2', { class: 'modal-title', id: 'cr-paste-title' }, el('span', { class: 'cr-ic', html: ICON.paste }), 'Paste questions into ' + r0.name),
    el('p', { class: 'small muted', text: 'One question per line: Category | Question | Answer. You can also copy three columns straight from a spreadsheet. Questions with the same category go in the same column, top to bottom.' }),
    ta,
    el('div', { class: 'cr-paste-opts' }, modeSeg, summary),
    previewBox,
    el('div', { class: 'modal-actions' }, cancelBtn, applyBtn));
  document.body.append(back);
  update();
  ta.focus();
}

// ------------------------------------------------------------------ preview (local play, nothing saved)
function openPreview() {
  if (!game || previewOpen) return;
  previewOpen = true;
  const data = clone(game);
  const st = { ri: typeof view.tab === 'number' ? view.tab : 0, used: new Set(), media: null, timer: 0, typer: 0, card: null };
  const lastFocus = document.activeElement;
  const ov = el('div', { class: 'cr-preview', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Preview' });
  const tabs = el('div', { class: 'round-tabs' });
  const bodyEl = el('div', { class: 'cr-pv-body' });
  const resetBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Reset tiles', onclick: () => { st.used.clear(); showBoard(); } });
  const closeBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: close }, el('span', { class: 'cr-ic', html: ICON.close }), 'Close preview');
  ov.append(el('div', { class: 'cr-pv-top' },
    el('div', { class: 'row gap-2' }, el('span', { html: wordmarkHtml({ size: 22 }) }), el('span', { class: 'badge cr-pv-badge', text: 'Preview' })),
    tabs,
    el('div', { class: 'row gap-2' }, resetBtn, closeBtn)),
    el('p', { class: 'cr-pv-note small', text: 'Try your board the way the room will see it. Nothing here is saved or scored.' }),
    bodyEl);
  document.body.append(ov);
  document.body.classList.add('cr-previewing');

  function stopCard() {
    clearInterval(st.timer); st.timer = 0;
    clearTimeout(st.typer); st.typer = 0;
    if (st.media && st.media.stopMedia) { try { st.media.stopMedia(); } catch {} }
    st.media = null;
    st.card = null;
  }
  function renderTabs() {
    tabs.replaceChildren(...data.rounds.map((r, i) => el('button', { type: 'button', class: 'round-tab' + (st.ri === i && st.card !== 'final' ? ' is-on' : ''), onclick: () => { stopCard(); st.ri = i; showBoard(); } }, r.name)));
    if (data.final) tabs.append(el('button', { type: 'button', class: 'round-tab' + (st.card === 'final' ? ' is-on' : ''), onclick: () => showFinal() }, el('span', { class: 'cr-ic', html: ICON.star }), ' Final round'));
  }
  function showBoard() {
    stopCard();
    renderTabs();
    const r = data.rounds[st.ri];
    bodyEl.replaceChildren();
    if (!r) return;
    const board = el('div', { class: 'board cr-pv-board anim-fade', style: '--cols:' + r.categories.length });
    r.categories.forEach((c) => board.append(el('div', { class: 'category-head', text: c.name || '' })));
    const rows = rowsOf(r);
    let firstTile = null;
    for (let row = 0; row < rows; row++) {
      r.categories.forEach((c, ci) => {
        const k = c.cards[row];
        const value = (row + 1) * r.pointStep;
        const empty = isCardEmpty(k);
        const used = !empty && st.used.has(k.id);
        const t = el('button', { type: 'button', class: 'tile' + (empty ? ' tile-empty' : '') + (used ? ' tile-used' : '') + (k && k.dailyDouble && !empty && !used ? ' tile-dd' : ''), disabled: empty, 'aria-label': empty ? 'Empty' : (c.name || 'Category') + ' for ' + value + (used ? ', played' : '') }, empty ? '' : formatPoints(value));
        if (!empty) {
          t.addEventListener('click', () => {
            if (used) { st.used.delete(k.id); showBoard(); return; }
            showCard(r, ci, row);
          });
          if (!firstTile && !used) firstTile = t;
        }
        board.append(t);
      });
    }
    bodyEl.append(board, el('p', { class: 'cr-pv-hint small', text: 'Click a tile to open it. Click a played tile to bring it back.' }));
    if (firstTile) firstTile.focus({ preventScroll: true });
  }
  function typewrite(target, html) {
    target.innerHTML = sanitizeRich(html);
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) return;
    const nodes = [];
    const walk = (n) => { for (const c of Array.from(n.childNodes)) { if (c.nodeType === 3) nodes.push([c, c.textContent]); else walk(c); } };
    walk(target);
    const total = nodes.reduce((s, [, t]) => s + t.length, 0);
    if (!total) return;
    nodes.forEach(([n]) => { n.textContent = ''; });
    let shown = 0;
    const per = Math.max(8, Math.min(40, 2200 / total));
    const finish = () => { clearTimeout(st.typer); st.typer = 0; nodes.forEach(([n, t]) => { n.textContent = t; }); };
    const tick = () => {
      shown += 1;
      let left = shown;
      for (const [n, t] of nodes) { const k = Math.min(t.length, left); n.textContent = t.slice(0, k); left -= k; }
      if (shown < total) st.typer = setTimeout(tick, per); else st.typer = 0;
    };
    target.addEventListener('click', finish, { once: true });
    tick();
  }
  function timerUi(seconds, onEnd) {
    const bar = el('div', { class: 'timer-bar' });
    const txt = el('span', { class: 'timer-text' });
    const pauseBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', text: 'Pause' });
    const wrap = el('div', { class: 'cr-pv-timer' }, bar, el('div', { class: 'row gap-2' }, txt, pauseBtn));
    if (!seconds) {
      txt.textContent = 'No time limit';
      txt.classList.add('cr-pv-notime');
      bar.classList.add('hidden');
      pauseBtn.classList.add('hidden');
      return { node: wrap, stop() {} };
    }
    let left = seconds * 1000, last = performance.now(), paused = false, lastSec = seconds, done = false;
    const draw = () => {
      bar.style.setProperty('--fraction', String(left / (seconds * 1000)));
      bar.classList.toggle('is-low', left <= 5000);
      txt.textContent = done ? "Time's up" : String(Math.floor(Math.ceil(left / 1000) / 60)) + ':' + String(Math.ceil(left / 1000) % 60).padStart(2, '0');
    };
    clearInterval(st.timer);
    st.timer = setInterval(() => {
      const now = performance.now();
      if (!paused && !done) {
        left = Math.max(0, left - (now - last));
        const sec = Math.ceil(left / 1000);
        if (sec !== lastSec && sec <= 5 && sec > 0) sfx.tick();
        lastSec = sec;
        if (left <= 0) { done = true; clearInterval(st.timer); st.timer = 0; sfx.timeup(); wrap.classList.add('anim-shake'); onEnd && onEnd(); }
      }
      last = now;
      draw();
    }, 200);
    pauseBtn.addEventListener('click', () => { paused = !paused; pauseBtn.textContent = paused ? 'Resume' : 'Pause'; });
    draw();
    return { node: wrap, stop() { clearInterval(st.timer); st.timer = 0; pauseBtn.disabled = true; } };
  }
  function questionView({ category, value, card, dd, isFinal }) {
    const view2 = el('div', { class: 'cr-pv-card anim-pop' });
    const meta = el('div', { class: 'cr-pv-meta' }, el('span', { class: 'cr-pv-cat', text: category || (isFinal ? 'Final round' : '') }), value ? el('span', { class: 'cr-pv-value points', text: formatPoints(value) }) : null);
    const q = el('div', { class: 'cr-pv-q' });
    const mediaBox = el('div', { class: 'cr-pv-media' });
    const choices = el('ol', { class: 'cr-pv-choices' });
    const answer = el('div', { class: 'cr-pv-answer hidden' });
    const actions = el('div', { class: 'cr-pv-actions' });
    let timer = { stop() {} };
    const backBtn = el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { if (!isFinal && card) st.used.add(card.id); showBoard(); } }, el('span', { class: 'cr-ic', html: ICON.left }), 'Back to board');
    const revealBtn = el('button', { type: 'button', class: 'btn btn-success btn-lg', text: 'Show answer' });
    revealBtn.addEventListener('click', () => {
      timer.stop();
      clearTimeout(st.typer);
      const a = sanitizeRich(card.answer);
      answer.replaceChildren(el('span', { class: 'cr-pv-answer-label', text: 'Answer' }));
      const at = el('div', { class: 'cr-pv-answer-text' });
      if (richToText(a)) at.innerHTML = a;
      else if (card.type === 'choice' && card.choices && card.choices[card.correctChoice]) at.textContent = card.choices[card.correctChoice];
      else at.textContent = 'This question has no answer yet';
      answer.append(at);
      if (card.answerImage) answer.append(el('img', { class: 'media media-image cr-pv-answer-img', src: card.answerImage, alt: '' }));
      answer.classList.remove('hidden');
      answer.classList.add('anim-pop');
      choices.querySelectorAll('li').forEach((li, i) => li.classList.toggle('is-correct', i === card.correctChoice));
      revealBtn.classList.add('hidden');
      sfx.reveal();
      backBtn.focus();
    });
    const startQuestion = () => {
      view2.replaceChildren(meta, q, mediaBox, choices, answer, actions);
      typewrite(q, card.question);
      st.media = mediaElement(card.media, { autoplay: false, controls: true });
      if (st.media) mediaBox.append(st.media);
      if (card.type === 'choice') {
        (card.choices || []).forEach((c, i) => choices.append(el('li', null, el('span', { class: 'cr-pv-letter', text: 'ABCD'[i] }), el('span', { text: c || '…' }))));
      }
      timer = timerUi(card.timeLimit, null);
      actions.replaceChildren(timer.node, el('div', { class: 'row gap-2' }, backBtn, revealBtn));
      revealBtn.focus({ preventScroll: true });
    };
    if (dd || isFinal) {
      const splash = el('div', { class: 'cr-pv-splash anim-pop' },
        el('div', { class: 'cr-pv-splash-title', text: isFinal ? 'Final round' : 'Daily double!' }),
        isFinal ? el('div', { class: 'cr-pv-splash-cat', text: category || 'No category yet' }) : null,
        el('p', { class: 'muted', text: isFinal ? 'In the game, every team bets first, then answers on their phone.' : 'In the game, the team whose turn it is bets some of their points first.' }));
      const go = el('button', { type: 'button', class: 'btn btn-primary btn-lg', text: 'Show question', onclick: startQuestion });
      view2.append(meta, splash, el('div', { class: 'cr-pv-actions' }, el('div', { class: 'row gap-2' }, isFinal ? null : backBtn, go)));
      if (dd) sfx.fanfare(); else sfx.reveal();
      setTimeout(() => go.focus({ preventScroll: true }), 30);
    } else {
      startQuestion();
    }
    return view2;
  }
  function showCard(r, ci, row) {
    stopCard();
    const card = r.categories[ci].cards[row];
    st.card = card.id;
    bodyEl.replaceChildren(questionView({ category: r.categories[ci].name, value: (row + 1) * r.pointStep, card, dd: card.dailyDouble }));
  }
  function showFinal() {
    stopCard();
    if (!data.final) return;
    st.card = 'final';
    renderTabs();
    const f = data.final;
    const card = { id: 'final', question: f.question, media: f.media, answer: f.answer, answerImage: f.answerImage, timeLimit: f.timeLimit, type: 'regular', choices: [] };
    bodyEl.replaceChildren(questionView({ category: f.category, value: 0, card, isFinal: true }));
  }
  function onKey(e) {
    if (document.querySelector('.modal-backdrop')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (st.card) { if (st.card !== 'final') st.used.add(st.card); showBoard(); } else close();
    } else if (e.key === 'Tab') trapFocus(e, ov);
  }
  function close() {
    stopCard();
    document.removeEventListener('keydown', onKey, true);
    document.body.classList.remove('cr-previewing');
    ov.remove();
    previewOpen = false;
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch {} }
  }
  document.addEventListener('keydown', onKey, true);
  showBoard();
}

// ------------------------------------------------------------------ top bar actions
async function goPlay() {
  const btn = $('#play-btn');
  btn.disabled = true;
  const ok = await flush();
  if (!ok) {
    btn.disabled = false;
    const go = await confirmDialog("Your latest changes haven't been saved yet. The game will use the last saved version.", { title: 'Play anyway?', okLabel: 'Play anyway', cancelLabel: 'Keep editing' });
    if (!go) return;
  }
  const st = readiness();
  if (st.filled === 0) {
    btn.disabled = false;
    const go = await confirmDialog('There are no questions on the board yet, so every tile will be blank.', { title: 'Play an empty board?', okLabel: 'Play anyway', cancelLabel: 'Keep editing' });
    if (!go) return;
  }
  location.href = '/host/' + encodeURIComponent(gameId);
}

async function goPrint() {
  const w = window.open('', '_blank');
  await flush();
  const url = '/print/' + encodeURIComponent(gameId);
  if (w && !w.closed) { try { w.location.href = url; return; } catch {} }
  window.open(url, '_blank') || (location.href = url);
}

async function goHome(e) {
  e.preventDefault();
  await flush();
  location.href = '/';
}

// ------------------------------------------------------------------ boot
function showLoadError(e) {
  const box = $('#loading');
  const notFound = e && (e.status === 404 || e.status === 400);
  box.replaceChildren(el('div', { class: 'card cr-load-error anim-pop' },
    el('h2', { text: notFound ? "We couldn't find that game" : "Couldn't load your game" }),
    el('p', { class: 'muted', text: notFound ? 'It may have been deleted, or the link is not quite right.' : (e && e.message) || 'Something went wrong.' }),
    el('div', { class: 'row gap-2' },
      notFound ? null : el('button', { type: 'button', class: 'btn btn-primary', onclick: () => location.reload() }, 'Try again'),
      el('a', { class: 'btn btn-ghost', href: '/' }, 'Back to my games'))));
}

async function init() {
  $('#brand').innerHTML = wordmarkHtml({ size: 22 });
  serverInfo(); // upload size limit (4 MB on the hosted site) for hints and checks before uploading
  if (!gameId || !/^[a-z0-9-]{1,64}$/.test(gameId)) { showLoadError({ status: 404 }); return; }
  try {
    game = await api(GAME_URL);
  } catch (e) {
    showLoadError(e);
    return;
  }
  if (!game || !Array.isArray(game.rounds) || !game.rounds.length) { showLoadError({ message: 'This game file looks damaged.' }); return; }
  try {
    const saved = sessionStorage.getItem(TAB_KEY);
    if (saved === 'final' && game.final) view.tab = 'final';
    else if (saved !== null && /^\d+$/.test(saved)) view.tab = clamp(+saved, 0, game.rounds.length - 1);
  } catch {}
  $('#loading').classList.add('hidden');
  $('#shell').classList.remove('hidden');
  const title = $('#title-input');
  title.disabled = false;
  ['#check-btn', '#print-btn', '#preview-btn', '#play-btn'].forEach((s) => { $(s).disabled = false; });
  title.addEventListener('input', () => {
    game.title = title.value.slice(0, 120);
    document.title = (title.value.trim() || 'Untitled game') + ' · Board editor · Buzzboard';
    touch();
  });
  title.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); title.blur(); } });
  title.addEventListener('blur', () => { if (!title.value.trim()) { title.value = 'Untitled game'; game.title = 'Untitled game'; touch(); } });
  $('#check-btn').addEventListener('click', showChecklist);
  $('#print-btn').addEventListener('click', goPrint);
  $('#preview-btn').addEventListener('click', openPreview);
  $('#play-btn').addEventListener('click', goPlay);
  $('#back-btn').addEventListener('click', goHome);
  $('#save-now-btn').addEventListener('click', () => {
    flush().then((ok) => { if (ok) toast('Saved', { kind: 'success', ms: 1400 }); updateStatus(); });
  });
  renderAll(true);
  setInterval(updateStatus, 15000);
}

// flush on blur / hide / unload so edits are never lost
// (Not in blob mode: there every save is a storage write, so leaving a field just waits for the timer.)
document.addEventListener('focusout', () => { if (isDirty() && !saver.inFlight && !pacing.blob) scheduleSave(150); });
// (Blob mode: no save on window blur either - every alt-tab would be a storage write. Hiding the tab,
// leaving the page and the timer still save.)
window.addEventListener('blur', () => { if (isDirty() && !pacing.blob) saveNow(); });
// Back from signing in (another tab): try the pending save again.
window.addEventListener('focus', () => { if (saver.authLost && isDirty()) saveNow(true); });
// Hiding the tab saves at once, except: the keepalive save already sent these edits (closing the tab fires
// beforeunload first, then this: one write, not two), or, in blob mode, the last save was less than
// saveMinGapMs ago (switching tabs to look something up must not cost a storage write each time; the paced
// timer still saves, and leaving the page sends the keepalive save).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden' || !isDirty() || saver.keepaliveSeq === saver.seq) return;
  if (pacing.blob && pacing.minGapMs > 0 && saver.lastSavedAt && Date.now() - saver.lastSavedAt < pacing.minGapMs) {
    if (!saver.inFlight && !saver.stopped) scheduleSave(pacedDelay());
    return;
  }
  saveNow();
});
window.addEventListener('pagehide', () => { keepaliveSave(); });
window.addEventListener('beforeunload', (e) => {
  if (!game || saver.fatal) return;
  if (!isDirty() && !saver.inFlight) return;
  const sent = keepaliveSave();
  if (!sent || saver.failCount) { e.preventDefault(); e.returnValue = ''; }
});
window.addEventListener('online', () => { if (isDirty()) saveNow(); });
// Ctrl+S saves now instead of saving the web page
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    flush().then((ok) => { if (ok) toast('Saved', { kind: 'success', ms: 1400 }); });
  }
});
// a file dropped outside a drop zone should not navigate away from the editor
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

init().catch((e) => { console.error(e); showLoadError(e); });


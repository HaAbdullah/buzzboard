// Buzzboard shared browser helpers (ES module, no dependencies).
// Import from any page:  import { api, subscribe, sfx } from '/js/common.js';
// Full reference: PROTOCOL.md section "common.js".

// ---------------------------------------------------------------- constants
export const TIME_LIMITS = [10, 20, 30, 60, 120, 180, 0]; // seconds, 0 = no limit
export const DEFAULT_TIME_LIMIT = 60;
export const THEMES = [
  { id: 'default', name: 'Night stage' },
  { id: 'winter', name: 'Winter' },
];
export const MAX_COLUMNS = 8;
export const MAX_ROWS = 8;

// ---------------------------------------------------------------- api
export class ApiError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data; }
}

/** Where to sign in as the host (hosted site), coming back to the current page afterwards. */
export function loginUrl(next = location.pathname + location.search) {
  return '/login?next=' + encodeURIComponent(next);
}

const RETRY_ATTEMPTS = 25;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (lo, hi) => lo + Math.random() * (hi - lo);

/**
 * JSON request. Throws ApiError(status, message) on non-2xx.
 * On the hosted site, a host-only call without the passcode cookie answers 401 {auth:true}:
 * the page then goes to /login and comes back here (pass { authRedirect: false } to handle it yourself).
 * Phone endpoints never answer that, so phones are never sent to /login.
 * Live-game calls (/api/sessions/...) answered with 503 { retry: true } (blob mode: this server instance
 * does not hold the game right now) are sent again after 120-350 ms, up to 25 times (~6 s), before the
 * error is thrown. The first try goes out at once, so nothing is slower when the first answer is good.
 * fastRetry: the first 5 of those waits are only 0-10 ms, the rest 30-80 ms (buzzes: a wrong route must not
 * cost the race, and a press should not be lost to bad luck within its ~1.5 s).
 * maxRetryMs: stop retrying once this long has passed since the first try (buzzes: ~1.5 s; an older press
 * is worth nothing).
 * body may be a function: it is called again for every try (host actions: the attachment id can change
 * while an answer says "retry").
 */
export async function api(path, { method = 'GET', body, authRedirect = true, retry = true, fastRetry = false, maxRetryMs = 0 } = {}) {
  const opts = { method, headers: {} };
  const bodyOf = typeof body === 'function' ? body : () => body;
  if (body !== undefined) opts.headers['Content-Type'] = 'application/json';
  const canRetry = retry && /^\/api\/sessions\//.test(path);
  const t0 = Date.now();
  for (let attempt = 1; ; attempt++) {
    if (body !== undefined) opts.body = JSON.stringify(bodyOf());
    let res;
    try {
      res = await fetch(path, opts);
    } catch (e) {
      throw new ApiError(0, "Can't reach the game server. Check your connection.");
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
    if (res.status === 401 && data && data.auth === true && authRedirect) {
      location.href = loginUrl();
      return new Promise(() => {}); // the page is going away
    }
    // (With maxRetryMs the time is the limit, up to 40 tries.)
    if (res.status === 503 && data && data.retry === true && canRetry && attempt < (maxRetryMs > 0 ? 40 : RETRY_ATTEMPTS)
        && !(maxRetryMs > 0 && Date.now() - t0 >= maxRetryMs)) {
      await sleep(fastRetry ? (attempt <= 5 ? jitter(0, 10) : jitter(30, 80)) : jitter(120, 350));
      continue;
    }
    if (!res.ok) throw new ApiError(res.status, (data && data.error) || 'Request failed (' + res.status + ')', data);
    return data;
  }
}

// ---------------------------------------------------------------- server info
const DEFAULT_MAX_UPLOAD = 25 * 1024 * 1024;
let infoPromise = null;
let infoCache = null;
/** GET /api/info once per page: { hosted, maxUploadBytes, lanUrls, preferredUrl, ... }. Never rejects (null on failure). */
export function serverInfo() {
  if (!infoPromise) {
    infoPromise = api('/api/info').then((i) => { infoCache = i; return i; }).catch(() => { infoPromise = null; return null; });
  }
  return infoPromise;
}
/** Largest upload in bytes (25 MB on your own computer, 4 MB on the hosted site). Sync: uses the last serverInfo(). */
export function maxUploadBytes() {
  return (infoCache && Number(infoCache.maxUploadBytes)) || DEFAULT_MAX_UPLOAD;
}
/** "25 MB" / "4 MB" */
export function uploadLimitText() {
  return Math.round(maxUploadBytes() / (1024 * 1024)) + ' MB';
}
function uploadLimitMessage() {
  return infoCache && infoCache.hosted
    ? 'Files can be up to ' + uploadLimitText() + ' on the hosted site'
    : 'Files can be up to ' + uploadLimitText();
}

/** Upload a File/Blob. Resolves to its URL ("/uploads/xyz.png"). Checks the size limit before sending. */
export async function uploadFile(file) {
  if (!file) throw new ApiError(400, 'No file chosen');
  await serverInfo();
  if (file.size > maxUploadBytes()) throw new ApiError(413, uploadLimitMessage());
  let res;
  try {
    res = await fetch('/api/uploads', { method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file });
  } catch {
    throw new ApiError(0, "Can't reach the game server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.auth === true) {
    location.href = loginUrl();
    return new Promise(() => {});
  }
  if (res.status === 413) throw new ApiError(413, data.error || uploadLimitMessage(), data);
  if (!res.ok) throw new ApiError(res.status, data.error || 'Upload failed', data);
  return data.url;
}

/**
 * Host sign-in state: { hosted, claimed, authed }. Local mode is always { hosted:false, authed:true }.
 * When the server cannot be asked: { hosted:null, claimed:null, authed:false, error } - never "signed in".
 */
export async function authStatus() {
  try { return await api('/api/auth', { authRedirect: false }); }
  catch (e) { return { hosted: null, claimed: null, authed: false, error: (e && e.message) || 'Could not reach the server' }; }
}

// ---------------------------------------------------------------- clock
let clockSkew = 0; // serverTime - localTime
/** Record the server clock (called automatically by subscribe()). */
export function syncClock(serverNow) {
  if (typeof serverNow === 'number' && isFinite(serverNow)) clockSkew = serverNow - Date.now();
}
/** Current time on the server's clock (ms epoch). */
export function serverTime() { return Date.now() + clockSkew; }
/** Remaining ms of a timer object from a view (null when unlimited). */
export function timerRemainingMs(timer) {
  if (!timer || timer.unlimited) return null;
  if (timer.running && typeof timer.endsAt === 'number') return Math.max(0, timer.endsAt - serverTime());
  return Math.max(0, timer.remainingMs || 0);
}
/** 0..1 fraction of the timer left (1 when unlimited). */
export function timerFraction(timer) {
  const r = timerRemainingMs(timer);
  if (r === null || !timer.durationMs) return 1;
  return Math.max(0, Math.min(1, r / timer.durationMs));
}
/** "1:05" style text, whole seconds rounded up. */
export function formatClock(ms) {
  if (ms === null || ms === undefined) return '∞';
  const s = Math.ceil(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// ---------------------------------------------------------------- live updates
// Blob mode: views carry `epoch` (host attachments), its server tag `esig`, and `rev` (changes). The
// highest epoch seen per game goes along (with its tag) with every action and stream request, so a server
// instance that lost the game steps aside. Other modes never send these fields, so nothing is added there.
const liveSeen = new Map(); // code -> { epoch, esig, rev }
function raiseEpoch(code, epoch, esig, rev) {
  const cur = liveSeen.get(code) || { epoch: 0, esig: null, rev: 0 };
  const next = { epoch: cur.epoch, esig: cur.esig, rev: typeof rev === 'number' ? Math.max(cur.rev, rev) : cur.rev };
  if (epoch > cur.epoch || (epoch === cur.epoch && !cur.esig)) { next.epoch = epoch; next.esig = typeof esig === 'string' ? esig : null; }
  liveSeen.set(code, next);
}
/** Remember epoch/rev from a view (subscribe() and the action helpers call this). */
export function noteLiveState(v) {
  if (!v || typeof v.code !== 'string' || typeof v.epoch !== 'number') return;
  raiseEpoch(v.code, v.epoch, v.esig, v.rev);
}
/** Highest epoch seen for a game code, or null (local / Redis mode). */
export function liveEpoch(code) { const x = liveSeen.get(String(code)); return x ? x.epoch : null; }
/** The server's tag for liveEpoch(code) (proves the epoch is real), or null. */
export function liveEsig(code) { const x = liveSeen.get(String(code)); return x ? x.esig : null; }
/** Raise the known epoch (host page: after a restore). */
export function noteLiveEpoch(code, epoch, esig) {
  if (typeof epoch !== 'number') return;
  raiseEpoch(String(code), epoch, esig);
}
function withQuery(url, params) {
  const extra = Object.entries(params || {}).filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (!extra.length) return url;
  const u = new URL(url, location.href);
  for (const [k, v] of extra) u.searchParams.set(k, String(v));
  return u.pathname + u.search;
}

/**
 * Subscribe to a session event stream.
 * onState(view) gets every full state. onStatus(status, info) gets
 * 'connecting' (first connect) | 'open' (a state arrived after a gap) | 'reconnecting' (3 s without a
 * state while disconnected) | 'fatal' (info = {status, error, reason}; no more retries).
 * Silent reconnects (no status change): "bye" (planned end: at once), "retry" (blob mode: this server
 * instance does not hold the game) and "need-snapshot" (host stream, blob mode: calls
 * opts.onNeedSnapshot(data), which resolves false when there is nothing to restore -> fatal 'no-snapshot').
 * "retry" / "need-snapshot" are answered again after 150-400 ms while a state arrived in the last 60 s (it
 * is usually just a request that reached the wrong server instance); only after that does the wait grow to
 * 5 s, and 15 s after 2 minutes, so phones left open on a game nobody hosts any more cost little. A "retry"
 * with { away: true } (the server holds the game, its host is just away) keeps the wait at 1-2 s for up to
 * 10 minutes since the last state, so the page is back within a second or two of the host.
 * An action answer (hostAction / playerAction) with a higher epoch than this stream's states reconnects the
 * stream (blob mode: it is on an instance that lost the game). After "away" { away: true } (the stream's
 * instance has had no word from its host for 30 s) the page asks GET /api/sessions/:code every ~5 s until a
 * state or { away: false } arrives, and moves when an answer names a higher epoch.
 * Any stream error (network drop) closes the EventSource and reconnects through connect(), so the query
 * parameters (epoch, snapshot rev...) are always current: the browser's own reconnect would reuse the URL
 * the stream was opened with.
 * opts.giveUpMs (default 30 min; 3 min once the game showed its results; 0 = never): after that long
 * with only "retry" answers, stop with fatal { status: 410, reason: 'expired' }.
 * opts.params() -> extra query parameters, read again on every (re)connect (default: the game's highest
 * known epoch and its tag, blob mode only). opts.events = { name: fn(data) } for other named events.
 * Returns { close(), reconnect(), live(), whenLive(ms) }: live() is true while the current stream has
 * delivered a state; whenLive(ms) resolves true once it has (false after ms).
 */
export function subscribe(url, onState, onStatus = () => {}, opts = {}) {
  let es = null, closed = false, timer = null, delay = 1000, byeAt = 0;
  let warnTimer = null, warned = false, everState = false;
  let misses = 0, lastStateAt = Date.now(), lastPhase = '', awaitingSnapshot = false, awayAt = 0;
  let live = false, streamEpoch = null, nudgedAt = 0, probeTimer = null;
  const liveWaiters = new Set();
  const giveUpMs = opts.giveUpMs === undefined ? 30 * 60 * 1000 : opts.giveUpMs;
  // Delay before the next try after a "retry" / "need-snapshot" answer (no state since the last one).
  function missDelay() {
    misses++;
    const since = Date.now() - lastStateAt;
    if (misses <= 6 || since < 60000) return jitter(150, 400);
    // The server holds the game and only waits for its host ({ away: true }): poll every 1-2 s for up to
    // 10 minutes, so the page is back as soon as the host is.
    if (Date.now() - awayAt < 30000 && since < 10 * 60000) return jitter(1000, 2000);
    const cap = since > 120000 ? 15000 : 5000;
    return Math.min(cap, 400 * Math.pow(2, misses - 6)) * jitter(0.75, 1.25);
  }
  function setLive(v) {
    live = v;
    if (!v) return;
    for (const f of liveWaiters) f(true);
    liveWaiters.clear();
  }
  function gaveUp() {
    if (!giveUpMs) return false;
    const limit = lastPhase === 'results' ? Math.min(giveUpMs, 3 * 60 * 1000) : giveUpMs;
    return Date.now() - lastStateAt > limit;
  }
  const codeM = /\/api\/sessions\/([^/?]+)\//.exec(url);
  const code = codeM ? decodeURIComponent(codeM[1]) : '';
  const quiet = () => Date.now() - byeAt < 5000;
  const params = () => {
    if (opts.params) return opts.params();
    const e = liveEpoch(code);
    return e === null ? {} : { epoch: e, esig: liveEsig(code) };
  };
  // "Reconnecting" only after 3 s without a state: short blips stay invisible.
  function markDown() {
    if (warned || warnTimer || closed) return;
    warnTimer = setTimeout(() => { warnTimer = null; if (!closed) { warned = true; onStatus('reconnecting'); } }, 3000);
  }
  function markUp() {
    clearTimeout(warnTimer); warnTimer = null;
    if (warned) { warned = false; onStatus('open'); }
  }
  function again(ms, cur) {
    if (closed) return;
    stopProbe();
    if (cur) cur.close();
    if (es === cur) { es = null; setLive(false); }
    clearTimeout(timer);
    markDown();
    timer = setTimeout(() => connect(), ms);
  }
  function fatal(cur, info) {
    closed = true;
    if (cur) cur.close();
    clearTimeout(timer); clearTimeout(warnTimer);
    endWaits();
    onStatus('fatal', info || {});
  }
  function endWaits() {
    live = false;
    stopProbe();
    for (const f of liveWaiters) f(false);
    liveWaiters.clear();
    const set = nudgers.get(code);
    if (set) { set.delete(nudge); if (!set.size) nudgers.delete(code); }
  }
  // An action answer showed a higher epoch than this stream's states (blob mode): the stream is on an
  // instance that lost the game and does not know it yet. Reconnect (the new URL carries the proven epoch,
  // which also makes that instance step down).
  function nudge(epoch) {
    if (closed || !live || streamEpoch === null || !(epoch > streamEpoch) || Date.now() - nudgedAt < 3000) return;
    nudgedAt = Date.now();
    setTimeout(() => { if (!closed && live && streamEpoch !== null && epoch > streamEpoch) again(0, es); }, 400);
  }
  // Blob mode, "away" { away: true }: the instance this stream is on has had no proof from its host for a while.
  // Usually the host is just away (asleep, offline), but it may be serving from another instance whose news never
  // reach this one. Ask the game status every ~5 s (it reaches any instance): an answer with a higher epoch than
  // this stream's means another instance serves the game, so reconnect (carrying that proven epoch). (A state does
  // not stop the checks: presence changes still arrive while the host is away; { away: false } does.)
  function stopProbe() { clearTimeout(probeTimer); probeTimer = null; }
  function probe(cur) {
    stopProbe();
    probeTimer = setTimeout(async () => {
      if (closed || es !== cur || !live) return;
      try {
        const gid = new URL(url, location.href).searchParams.get('gid');
        const res = await fetch(withQuery('/api/sessions/' + encodeURIComponent(code), { gid, epoch: liveEpoch(code), esig: liveEsig(code) }));
        const d = await res.json().catch(() => null);
        if (es !== cur || !probeTimer) return;
        if (d && typeof d.epoch === 'number' && streamEpoch !== null && d.epoch > streamEpoch && typeof d.esig === 'string') {
          noteLiveEpoch(code, d.epoch, d.esig);
          return again(0, cur);
        }
      } catch {}
      if (es === cur && probeTimer) probe(cur);
    }, jitter(4000, 6000));
  }
  function connect(first = false) {
    if (closed) return;
    stopProbe();
    if (es) { try { es.close(); } catch {} es = null; } // never leave an older stream open behind this one
    if (first) onStatus('connecting');
    setLive(false);
    streamEpoch = null;
    const cur = new EventSource(withQuery(url, params()));
    es = cur;
    cur.addEventListener('open', () => { if (es === cur) delay = 1000; });
    cur.addEventListener('state', (e) => {
      if (es !== cur) return;
      let v; try { v = JSON.parse(e.data); } catch { return; }
      syncClock(v.serverNow);
      noteLiveState(v);
      if (typeof v.epoch === 'number') streamEpoch = Math.max(streamEpoch || 0, v.epoch);
      misses = 0; lastStateAt = Date.now();
      if (typeof v.phase === 'string') lastPhase = v.phase;
      markUp();
      if (!everState) { everState = true; onStatus('open'); }
      setLive(true);
      onState(v);
    });
    cur.addEventListener('away', (e) => {
      if (es !== cur || closed) return;
      let d = {}; try { d = JSON.parse(e.data); } catch {}
      if (d && d.away) probe(cur); else stopProbe();
    });
    for (const [name, fn] of Object.entries(opts.events || {})) {
      cur.addEventListener(name, (e) => {
        if (es !== cur) return;
        let d; try { d = JSON.parse(e.data); } catch { return; }
        try { fn(d); } catch {}
      });
    }
    cur.addEventListener('bye', () => {
      if (es !== cur || closed) return;
      byeAt = Date.now();
      again(0, cur);
    });
    cur.addEventListener('retry', (e) => {
      if (es !== cur || closed) return;
      byeAt = Date.now();
      let d = {}; try { d = JSON.parse(e.data); } catch {}
      if (d && d.away) awayAt = Date.now();
      if (gaveUp()) return fatal(cur, { status: 410, reason: 'expired', error: 'This game has ended' });
      again(missDelay(), cur);
    });
    cur.addEventListener('need-snapshot', (e) => {
      if (es !== cur || closed) return;
      byeAt = Date.now();
      cur.close();
      es = null;
      setLive(false);
      markDown();
      let d = {}; try { d = JSON.parse(e.data); } catch {}
      const wait = missDelay();
      if (!opts.onNeedSnapshot) return again(wait, null);
      awaitingSnapshot = true;
      Promise.resolve().then(() => opts.onNeedSnapshot(d)).then((ok) => {
        awaitingSnapshot = false;
        if (closed) return;
        if (ok === false) return fatal(null, { status: 410, reason: 'no-snapshot', error: 'This game has ended on the server' });
        // A restore that worked: reconnect soon (the instance that took it is not necessarily the next one).
        again(ok === true ? Math.min(wait, 200) : wait, null);
      }, () => { awaitingSnapshot = false; again(Math.max(1000, wait), null); });
    });
    cur.addEventListener('fatal', (e) => {
      if (es !== cur) return;
      let info = {}; try { info = JSON.parse(e.data); } catch {}
      fatal(cur, info);
    });
    cur.onerror = () => {
      if (closed || es !== cur) return;
      // Never let the browser reconnect by itself: it would reuse this stream's URL, whose epoch / rev /
      // sepoch may be old by now (blob mode: an old copy could take over). Reconnect with fresh params.
      const silentRetry = quiet();
      markDown();
      again(silentRetry ? 250 : delay, cur);
      if (!silentRetry) delay = Math.min(delay * 2, 10000);
    };
  }
  const onVisible = () => {
    if (awaitingSnapshot) return; // a restore is running; it reconnects when it is done
    if (document.visibilityState === 'visible' && !closed && (!es || es.readyState === 2)) { delay = 1000; again(0, es); }
  };
  document.addEventListener('visibilitychange', onVisible);
  if (code) { if (!nudgers.has(code)) nudgers.set(code, new Set()); nudgers.get(code).add(nudge); }
  connect(true);
  return {
    close() { closed = true; clearTimeout(timer); clearTimeout(warnTimer); if (es) es.close(); endWaits(); document.removeEventListener('visibilitychange', onVisible); },
    reconnect() { if (!closed) again(0, es); },
    /** true while the current stream has delivered a state (not reconnecting). */
    live: () => live && !closed,
    /** Resolves true as soon as the stream is live again, false after ms (or when it closes). */
    whenLive(ms) {
      if (live || closed) return Promise.resolve(live && !closed);
      return new Promise((resolve) => {
        const f = (v) => { clearTimeout(t); liveWaiters.delete(f); resolve(v); };
        const t = setTimeout(() => f(false), ms);
        liveWaiters.add(f);
      });
    },
  };
}
// code -> Set of subscribe() nudge functions (see nudge() above).
const nudgers = new Map();
function nudgeStreams(code, v) {
  if (!v || typeof v.epoch !== 'number') return;
  for (const f of nudgers.get(String(code)) || []) f(v.epoch);
}

/** Host event-stream URL. */
export function hostEventsUrl(code, key) {
  return '/api/sessions/' + encodeURIComponent(code) + '/events?role=host&key=' + encodeURIComponent(key);
}
/** Player event-stream URL. gid (blob mode, from the /join answer) names the game behind the code. */
export function playerEventsUrl(code, playerId, token, gid) {
  return '/api/sessions/' + encodeURIComponent(code) + '/events?role=player&playerId=' + encodeURIComponent(playerId) + '&token=' + encodeURIComponent(token)
    + (gid ? '&gid=' + encodeURIComponent(gid) : '');
}
const epochFields = (code) => ({ epoch: liveEpoch(code) ?? undefined, esig: liveEsig(code) ?? undefined });
/**
 * POST a host action: hostAction(code, key, {type:'openCard', ...}) -> {ok, state, ...}
 * opts.aid() (blob mode) -> the attachment id whose state the host screen shows; read again for every try.
 */
export async function hostAction(code, key, action, opts = {}) {
  const r = await api('/api/sessions/' + encodeURIComponent(code) + '/host', {
    method: 'POST',
    body: () => Object.assign({}, action, { key, aid: (opts.aid && opts.aid()) || undefined }, epochFields(code)),
  });
  if (r && r.state) { noteLiveState(r.state); nudgeStreams(code, r.state); }
  return r;
}
/**
 * POST a player action: playerAction(code, {playerId, token, gid?}, {type:'buzz', cardId, buzzSeq})
 * A buzz is retried fast (0-10 ms, then 30-80 ms) and for at most ~1.5 s: a press only counts on the question
 * it was made for.
 */
export async function playerAction(code, creds, action) {
  const buzz = action && action.type === 'buzz';
  const r = await api('/api/sessions/' + encodeURIComponent(code) + '/player', {
    method: 'POST', fastRetry: buzz, maxRetryMs: buzz ? 1500 : 0,
    body: () => Object.assign({}, action, { playerId: creds.playerId, token: creds.token, gid: creds.gid || undefined }, epochFields(code)),
  });
  if (r && r.state) { noteLiveState(r.state); nudgeStreams(code, r.state); }
  return r;
}

// ---------------------------------------------------------------- local storage
function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function lsSet(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch {} }
/** Phone credentials per game code: { playerId, token, name, gid? } */
export function savePlayer(code, creds) { lsSet('buzzboard.player.' + code, creds); }
export function loadPlayer(code) { return lsGet('buzzboard.player.' + code); }
export function clearPlayer(code) { lsSet('buzzboard.player.' + code, null); }
/** Host session per game id: { code, hostKey, mode } so a host refresh rejoins the live game. */
export function saveHostSession(gameId, info) { lsSet('buzzboard.host.' + gameId, info); }
export function loadHostSession(gameId) { return lsGet('buzzboard.host.' + gameId); }
export function clearHostSession(gameId) { lsSet('buzzboard.host.' + gameId, null); }

// ---------------------------------------------------------------- text
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]); }

const RICH_ALIAS = { strong: 'b', em: 'i' };
const RICH_INLINE = new Set(['b', 'i', 'sup', 'sub']);
const RICH_DROP = ['script', 'style', 'template', 'noscript', 'iframe', 'object', 'textarea', 'title'];
/** Same rules as lib/rich.js: keeps b,i,sup,sub,br only (no attributes). */
export function sanitizeRich(input) {
  if (input === null || input === undefined) return '';
  let html = String(input).replace(/<!--[\s\S]*?(-->|$)/g, '');
  for (const tag of RICH_DROP) html = html.replace(new RegExp('<' + tag + '\\b[\\s\\S]*?(<\\/' + tag + '\\s*>|$)', 'gi'), '');
  const out = [], stack = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^<>]*>/g;
  const text = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let last = 0, m;
  while ((m = re.exec(html))) {
    out.push(text(html.slice(last, m.index)));
    last = re.lastIndex;
    const closing = m[1] === '/';
    let tag = m[2].toLowerCase();
    tag = RICH_ALIAS[tag] || tag;
    if (tag === 'br') { out.push('<br>'); continue; }
    if ((tag === 'p' || tag === 'div') && closing) { out.push('<br>'); continue; }
    if (!RICH_INLINE.has(tag)) continue;
    if (!closing) { if (stack.length < 12) { stack.push(tag); out.push('<' + tag + '>'); } }
    else {
      const idx = stack.lastIndexOf(tag);
      if (idx !== -1) while (stack.length > idx) out.push('</' + stack.pop() + '>');
    }
  }
  out.push(text(html.slice(last)));
  while (stack.length) out.push('</' + stack.pop() + '>');
  return out.join('').replace(/(<br>\s*)+$/g, '').replace(/^(\s*<br>)+/g, '').trim();
}
/** Put sanitised rich text into an element. */
export function renderRich(el, html) { el.innerHTML = sanitizeRich(html); return el; }
/** Rich text -> plain text. */
export function richToText(html) {
  const d = document.createElement('div');
  d.innerHTML = sanitizeRich(String(html || '').replace(/<br\s*\/?>/gi, ' '));
  return (d.textContent || '').replace(/\s+/g, ' ').trim();
}
/** A card is empty when its question has no text and it has no media. */
export function isCardEmpty(card) { return !card || (!richToText(card.question) && !card.media); }

/** 1200 -> "1,200", -200 -> "−200" */
export function formatPoints(n) {
  const v = Number(n) || 0;
  const s = Math.abs(v).toLocaleString('en-US');
  return v < 0 ? '−' + s : s;
}

// ---------------------------------------------------------------- avatars
function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const AVATAR_BG = ['#ffb627', '#ff5d73', '#2fd6a0', '#5b8cff', '#a77bff', '#ff8a3d', '#21c3e0', '#f75fbf', '#9bd34a', '#ffd166'];
const AVATAR_FACE = ['#fbf9ff', '#ffe9c7', '#ffd6dc', '#d9fff2', '#e3ecff'];
/** Deterministic friendly geometric face as an SVG string (viewBox 0 0 64 64). */
export function avatarSvg(seed) {
  const h = hash(String(seed || '?'));
  const pick = (arr, shift) => arr[(h >>> shift) % arr.length];
  const bg = pick(AVATAR_BG, 0);
  const face = pick(AVATAR_FACE, 4);
  const ink = '#141633';
  const shape = (h >>> 8) % 4;
  const eyes = (h >>> 11) % 4;
  const mouth = (h >>> 14) % 4;
  const extra = (h >>> 17) % 5;
  const cheeks = (h >>> 20) % 2 === 0;
  let f;
  if (shape === 0) f = `<circle cx="32" cy="35" r="20" fill="${face}"/>`;
  else if (shape === 1) f = `<rect x="13" y="16" width="38" height="38" rx="12" fill="${face}"/>`;
  else if (shape === 2) f = `<path d="M32 13 L51 24 L51 45 L32 56 L13 45 L13 24 Z" fill="${face}" stroke="${face}" stroke-width="6" stroke-linejoin="round"/>`;
  else f = `<ellipse cx="32" cy="36" rx="21" ry="18" fill="${face}"/>`;
  let ex = '';
  if (extra === 1) ex = `<line x1="32" y1="15" x2="32" y2="7" stroke="${ink}" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="6" r="3.5" fill="${pick(AVATAR_BG, 23)}"/>`;
  else if (extra === 2) ex = `<circle cx="16" cy="18" r="6" fill="${face}"/><circle cx="48" cy="18" r="6" fill="${face}"/>`;
  else if (extra === 3) ex = `<path d="M20 17 L24 8 L28 16 L32 7 L36 16 L40 8 L44 17 Z" fill="#ffb627" stroke="${ink}" stroke-width="1.5" stroke-linejoin="round"/>`;
  else if (extra === 4) ex = `<path d="M18 22 Q32 6 46 22" fill="none" stroke="${ink}" stroke-width="4" stroke-linecap="round"/>`;
  let e;
  if (eyes === 0) e = `<circle cx="25" cy="33" r="3.2" fill="${ink}"/><circle cx="39" cy="33" r="3.2" fill="${ink}"/>`;
  else if (eyes === 1) e = `<ellipse cx="25" cy="33" rx="2.6" ry="4" fill="${ink}"/><ellipse cx="39" cy="33" rx="2.6" ry="4" fill="${ink}"/>`;
  else if (eyes === 2) e = `<path d="M21 34 Q25 29 29 34 M35 34 Q39 29 43 34" fill="none" stroke="${ink}" stroke-width="2.6" stroke-linecap="round"/>`;
  else e = `<circle cx="25" cy="33" r="4.5" fill="#fff" stroke="${ink}" stroke-width="2"/><circle cx="26" cy="34" r="2" fill="${ink}"/><circle cx="39" cy="33" r="4.5" fill="#fff" stroke="${ink}" stroke-width="2"/><circle cx="40" cy="34" r="2" fill="${ink}"/>`;
  let m;
  if (mouth === 0) m = `<path d="M25 42 Q32 48 39 42" fill="none" stroke="${ink}" stroke-width="2.8" stroke-linecap="round"/>`;
  else if (mouth === 1) m = `<path d="M25 41 Q32 51 39 41 Z" fill="${ink}"/><path d="M28 45 Q32 48 36 45" fill="#ff5d73"/>`;
  else if (mouth === 2) m = `<ellipse cx="32" cy="44" rx="3.5" ry="3" fill="${ink}"/>`;
  else m = `<path d="M26 43 Q29 46 32 43 Q35 46 38 43" fill="none" stroke="${ink}" stroke-width="2.6" stroke-linecap="round"/>`;
  const ch = cheeks ? `<circle cx="20" cy="40" r="3" fill="#ff5d73" opacity=".35"/><circle cx="44" cy="40" r="3" fill="#ff5d73" opacity=".35"/>` : '';
  return `<svg class="avatar-svg" viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><rect width="64" height="64" rx="18" fill="${bg}"/>${ex}${f}${ch}${e}${m}</svg>`;
}
// Blob mode: a team photo request can reach a server instance that does not hold the game (503). Try a few
// more times. Only for games whose views carry an epoch (blob mode), so other modes are untouched.
if (typeof document !== 'undefined') {
  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    const m = /\/api\/sessions\/(\d{4})\/avatars\//.exec(img.getAttribute('src') || '');
    if (!m || liveEpoch(m[1]) === null) return;
    const n = Number(img.dataset.bbRetry || 0);
    if (n >= 8) return;
    img.dataset.bbRetry = String(n + 1);
    setTimeout(() => { img.src = withQuery(img.getAttribute('src'), { r: n + 1 }); }, jitter(200, 600));
  }, true);
}

/** <span class="avatar"> with the team photo (team.avatarUrl) or a generated face. size in px. */
export function teamAvatarHtml(team, size) {
  const style = size ? ` style="--avatar-size:${Number(size)}px"` : '';
  if (team && team.avatarUrl) return `<span class="avatar"${style}><img src="${escapeHtml(team.avatarUrl)}" alt=""></span>`;
  return `<span class="avatar"${style}>${avatarSvg(team ? team.name : '?')}</span>`;
}

// ---------------------------------------------------------------- QR
/** QR code as an SVG string. Needs <script src="/vendor/qrcode.js"></script> on the page. */
export function qrSvg(text, { margin = 2, dark = '#141633', light = '#ffffff', ecLevel = 'M', title = '' } = {}) {
  const qrcode = globalThis.qrcode;
  if (typeof qrcode !== 'function') throw new Error('Add <script src="/vendor/qrcode.js"></script> before using qrSvg');
  const qr = qrcode(0, ecLevel);
  qr.addData(String(text));
  qr.make();
  const n = qr.getModuleCount();
  const size = n + margin * 2;
  let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + margin} ${r + margin}h1v1h-1z`;
  return `<svg class="qr" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg" shape-rendering="crispEdges" role="img" aria-label="${escapeHtml(title || 'QR code')}"><rect width="${size}" height="${size}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
}

// ---------------------------------------------------------------- sound
const MUTE_KEY = 'buzzboard.muted';
let audioCtx = null;
let muted = lsGet(MUTE_KEY) === true;
const muteListeners = new Set();
function ctx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function unlockAudio() { ctx(); }
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
  window.addEventListener('keydown', unlockAudio, { once: true, capture: true });
}
function tone(freq, start, dur, { type = 'sine', gain = 0.18, to = null, attack = 0.01 } = {}) {
  const ac = ctx();
  if (!ac) return;
  const t0 = ac.currentTime + start;
  const o = ac.createOscillator();
  const g = ac.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t0);
  if (to) o.frequency.exponentialRampToValueAtTime(to, t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(ac.destination);
  o.start(t0);
  o.stop(t0 + dur + 0.05);
}
const SOUNDS = {
  buzz() { tone(150, 0, 0.4, { type: 'square', gain: 0.12 }); tone(190, 0, 0.4, { type: 'sawtooth', gain: 0.06 }); },
  correct() { [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, i * 0.08, 0.28, { type: 'triangle', gain: 0.2 })); },
  wrong() { tone(260, 0, 0.22, { type: 'sawtooth', gain: 0.1, to: 200 }); tone(190, 0.2, 0.4, { type: 'sawtooth', gain: 0.1, to: 120 }); },
  tick() { tone(1200, 0, 0.04, { type: 'square', gain: 0.05, attack: 0.002 }); },
  timeup() { tone(330, 0, 0.25, { type: 'square', gain: 0.1 }); tone(247, 0.25, 0.25, { type: 'square', gain: 0.1 }); tone(165, 0.5, 0.6, { type: 'square', gain: 0.1 }); },
  reveal() { tone(400, 0, 0.3, { type: 'sine', gain: 0.15, to: 900 }); tone(1318.5, 0.28, 0.3, { type: 'triangle', gain: 0.1 }); tone(1760, 0.36, 0.35, { type: 'triangle', gain: 0.08 }); },
  fanfare() {
    const n = [[523.25, 0, 0.18], [659.25, 0.18, 0.18], [783.99, 0.36, 0.18], [1046.5, 0.54, 0.6], [783.99, 0.54, 0.6], [659.25, 0.54, 0.6]];
    n.forEach(([f, s, d]) => tone(f, s, d, { type: 'triangle', gain: 0.14 }));
  },
};
/** Synthesised sound effects. sfx.play('buzz') or sfx.buzz(). Mute is global + remembered. */
export const sfx = {
  play(name) { if (!muted && SOUNDS[name]) { try { SOUNDS[name](); } catch {} } },
  buzz() { this.play('buzz'); }, correct() { this.play('correct'); }, wrong() { this.play('wrong'); },
  tick() { this.play('tick'); }, timeup() { this.play('timeup'); }, reveal() { this.play('reveal'); }, fanfare() { this.play('fanfare'); },
  get muted() { return muted; },
  setMuted(v) { muted = !!v; lsSet(MUTE_KEY, muted); muteListeners.forEach((cb) => { try { cb(muted); } catch {} }); },
  toggleMute() { this.setMuted(!muted); return muted; },
  onMuteChange(cb) { muteListeners.add(cb); return () => muteListeners.delete(cb); },
  unlock: unlockAudio,
};

// ---------------------------------------------------------------- media
/** YouTube video id from any common YouTube URL, else null. */
export function youtubeId(url) {
  if (typeof url !== 'string') return null;
  const m = url.trim().match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/|v\/)|youtube-nocookie\.com\/embed\/|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
  return m ? m[1] : null;
}
function youtubeStart(url) {
  const m = String(url).match(/[?&#](?:t|start)=(\d+h)?(\d+m)?(\d+)s?/);
  if (!m) return 0;
  return (parseInt(m[1] || '0') * 3600) + (parseInt(m[2] || '0') * 60) + parseInt(m[3] || '0');
}
function ytCommand(iframe, func, args = []) {
  try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args }), '*'); } catch {}
}
// Restart a YouTube player at the clip's start. The elapsed time is not known here, so it returns null.
function ytReplay(iframe, start) { ytCommand(iframe, 'seekTo', [start || 0, true]); ytCommand(iframe, 'playVideo'); return null; }
// Restart an <audio>/<video> from the beginning; returns how many seconds were rewound.
function htmlReplay(el) {
  let back = 0;
  try { back = Number(el.currentTime) || 0; el.currentTime = 0; const p = el.play && el.play(); if (p && p.catch) p.catch(() => {}); } catch {}
  return back;
}
const NOTE_SVG = '<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="30" fill="#ffb627"/><path d="M26 44V20l18-4v22" fill="none" stroke="#141633" stroke-width="4" stroke-linejoin="round"/><circle cx="22" cy="44" r="6" fill="#141633"/><circle cx="40" cy="40" r="6" fill="#141633"/></svg>';

/**
 * Build a DOM node for card media ({kind, url}).
 * opts: { autoplay=false, audioOnly=false, controls=true }
 * The returned node has node.stopMedia() to pause/stop playback.
 */
export function mediaElement(media, { autoplay = false, audioOnly = false, controls = true } = {}) {
  if (!media || !media.url) return null;
  const yt = youtubeId(media.url);
  let node;
  if (media.kind === 'image') {
    node = document.createElement('img');
    node.className = 'media media-image';
    node.src = media.url;
    node.alt = '';
    node.stopMedia = () => {};
    return node;
  }
  const audio = media.kind === 'music' || audioOnly;
  if (yt) {
    const params = new URLSearchParams({ autoplay: autoplay ? '1' : '0', rel: '0', playsinline: '1', enablejsapi: '1', modestbranding: '1' });
    const start = youtubeStart(media.url);
    if (start) params.set('start', String(start));
    if (audio) params.set('controls', '0');
    const iframe = document.createElement('iframe');
    iframe.src = 'https://www.youtube-nocookie.com/embed/' + yt + '?' + params;
    iframe.allow = 'autoplay; encrypted-media; picture-in-picture';
    iframe.setAttribute('allowfullscreen', '');
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    if (!audio) {
      iframe.className = 'media media-video media-youtube';
      iframe.title = 'Video';
      node = iframe;
      node.stopMedia = () => { ytCommand(iframe, 'pauseVideo'); };
      node.replayMedia = () => ytReplay(iframe, start);
      return node;
    }
    iframe.className = 'media-hidden-player';
    iframe.title = 'Audio player';
    iframe.tabIndex = -1;
    node = document.createElement('div');
    node.className = 'media media-music';
    node.innerHTML = '<span class="media-music-icon">' + NOTE_SVG + '</span>';
    let playing = autoplay;
    if (controls) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-ghost btn-sm media-music-toggle';
      const label = () => { btn.textContent = playing ? 'Pause music' : 'Play music'; };
      label();
      btn.addEventListener('click', () => { playing = !playing; ytCommand(iframe, playing ? 'playVideo' : 'pauseVideo'); label(); });
      node.appendChild(btn);
      node.replayMedia = () => { playing = true; label(); return ytReplay(iframe, start); };
    } else {
      node.replayMedia = () => ytReplay(iframe, start);
    }
    node.appendChild(iframe);
    node.stopMedia = () => { ytCommand(iframe, 'pauseVideo'); };
    return node;
  }
  if (audio) {
    node = document.createElement('div');
    node.className = 'media media-music';
    node.innerHTML = '<span class="media-music-icon">' + NOTE_SVG + '</span>';
    const el = document.createElement('audio');
    el.src = media.url;
    el.preload = 'auto';
    el.controls = controls;
    if (autoplay) { el.autoplay = true; el.play && el.play().catch(() => {}); }
    node.appendChild(el);
    node.stopMedia = () => { try { el.pause(); } catch {} };
    node.replayMedia = () => htmlReplay(el);
    return node;
  }
  const v = document.createElement('video');
  v.className = 'media media-video';
  v.src = media.url;
  v.controls = controls;
  v.playsInline = true;
  v.preload = 'metadata';
  if (autoplay) { v.autoplay = true; v.play && v.play().catch(() => {}); }
  v.stopMedia = () => { try { v.pause(); } catch {} };
  v.replayMedia = () => htmlReplay(v);
  return v;
}

// ---------------------------------------------------------------- theme
/** Apply a game's theme to <body>: theme-default / theme-winter, plus custom background. */
export function applyTheme(game, el = document.body) {
  const theme = game && game.theme === 'winter' ? 'winter' : 'default';
  el.classList.remove('theme-default', 'theme-winter');
  el.classList.add('theme-' + theme);
  if (game && game.background) {
    el.classList.add('has-custom-bg');
    el.style.setProperty('--custom-bg', 'url("' + String(game.background).replace(/["\\\n\r]/g, '') + '")');
  } else {
    el.classList.remove('has-custom-bg');
    el.style.removeProperty('--custom-bg');
  }
}

// ---------------------------------------------------------------- brand
const BOLT_SVG = '<svg class="wordmark-mark" viewBox="0 0 48 48" aria-hidden="true"><rect x="4" y="34" width="40" height="9" rx="4.5" fill="#ff5d73"/><path d="M8 34a16 16 0 0 1 32 0z" fill="#ffb627"/><path d="M26 12 17 27h7l-3 11 11-16h-7l3-10z" fill="#141633"/><circle cx="15" cy="23" r="2" fill="#fff" opacity=".7"/></svg>';
/** The Buzzboard wordmark: small buzzer mark + styled text. size = font-size in px (optional). */
export function wordmarkHtml({ size } = {}) {
  const style = size ? ` style="font-size:${Number(size)}px"` : '';
  return `<span class="wordmark"${style}>${BOLT_SVG}<span class="wordmark-text">Buzz<span>board</span></span></span>`;
}
export function markSvg() { return BOLT_SVG; }

// ---------------------------------------------------------------- confetti
/**
 * Confetti burst. target: a <canvas>, a container element (a canvas overlay is added), or nothing (full screen).
 * opts: { count=180, duration=4000, colors }. Returns stop(). Does nothing with prefers-reduced-motion.
 */
export function confetti(target, { count = 180, duration = 4000, colors = ['#ffb627', '#ff5d73', '#2fd6a0', '#fbf9ff', '#5b8cff', '#a77bff'] } = {}) {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};
  let canvas, own = false;
  if (target instanceof HTMLCanvasElement) canvas = target;
  else {
    own = true;
    canvas = document.createElement('canvas');
    canvas.className = 'confetti-canvas';
    const host = target || document.body;
    if (!target) canvas.style.position = 'fixed';
    host.appendChild(canvas);
  }
  const g = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const resize = () => {
    const r = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, r.width * dpr); canvas.height = Math.max(1, r.height * dpr);
  };
  resize();
  const W = () => canvas.width, H = () => canvas.height;
  const parts = Array.from({ length: count }, () => ({
    x: W() * (0.2 + Math.random() * 0.6), y: H() * 0.35 + Math.random() * H() * 0.1,
    vx: (Math.random() - 0.5) * 18 * dpr, vy: -(8 + Math.random() * 14) * dpr,
    w: (6 + Math.random() * 8) * dpr, h: (4 + Math.random() * 6) * dpr,
    rot: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.4,
    color: colors[Math.floor(Math.random() * colors.length)], round: Math.random() < 0.3,
  }));
  const start = performance.now();
  let raf = 0, stopped = false;
  function frame(t) {
    if (stopped) return;
    const el = t - start;
    g.clearRect(0, 0, W(), H());
    const fade = Math.max(0, Math.min(1, (duration - el) / 600));
    for (const p of parts) {
      p.vy += 0.45 * dpr; p.vx *= 0.99; p.vy *= 0.99;
      p.x += p.vx; p.y += p.vy; p.rot += p.vr;
      g.save(); g.globalAlpha = fade; g.translate(p.x, p.y); g.rotate(p.rot); g.fillStyle = p.color;
      if (p.round) { g.beginPath(); g.arc(0, 0, p.h / 2, 0, Math.PI * 2); g.fill(); }
      else g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.rot * 2)) + 1);
      g.restore();
    }
    if (el < duration) raf = requestAnimationFrame(frame); else stop();
  }
  function stop() {
    stopped = true; cancelAnimationFrame(raf);
    if (own) canvas.remove(); else g.clearRect(0, 0, W(), H());
  }
  raf = requestAnimationFrame(frame);
  return stop;
}

// ---------------------------------------------------------------- toast + modal
/** Small message at the bottom of the screen. kind: 'info' | 'success' | 'error'. */
export function toast(message, { kind = 'info', ms = 3200 } = {}) {
  let wrap = document.querySelector('.toast-stack');
  if (!wrap) { wrap = document.createElement('div'); wrap.className = 'toast-stack'; wrap.setAttribute('aria-live', 'polite'); document.body.appendChild(wrap); }
  const t = document.createElement('div');
  t.className = 'toast toast-' + kind;
  t.textContent = message;
  wrap.appendChild(t);
  setTimeout(() => { t.classList.add('toast-out'); setTimeout(() => t.remove(), 300); }, ms);
  return t;
}

/**
 * Modal dialog. body: string (plain text) or Node.
 * actions: [{ label, value, kind: 'primary'|'ghost'|'danger' }]. Resolves with the clicked value, or null on Esc/backdrop.
 */
export function openModal({ title = '', body = '', actions = [{ label: 'OK', value: true, kind: 'primary' }], dismissible = true } = {}) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-backdrop';
    const box = document.createElement('div');
    box.className = 'modal';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    if (title) { const h = document.createElement('h2'); h.className = 'modal-title'; h.textContent = title; box.appendChild(h); }
    const b = document.createElement('div'); b.className = 'modal-body';
    if (typeof body === 'string') b.textContent = body; else if (body) b.appendChild(body);
    box.appendChild(b);
    const row = document.createElement('div'); row.className = 'modal-actions';
    const done = (v) => { document.removeEventListener('keydown', onKey); back.remove(); resolve(v); };
    for (const a of actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-' + (a.kind || 'ghost');
      btn.textContent = a.label;
      btn.addEventListener('click', () => done(a.value));
      row.appendChild(btn);
    }
    box.appendChild(row);
    back.appendChild(box);
    const onKey = (e) => { if (e.key === 'Escape' && dismissible) done(null); };
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', (e) => { if (e.target === back && dismissible) done(null); });
    document.body.appendChild(back);
    const primary = row.querySelector('.btn-primary') || row.querySelector('button');
    if (primary) primary.focus();
  });
}
/** Yes/no question. Resolves true/false. */
export async function confirmDialog(message, { title = 'Are you sure?', okLabel = 'Yes', cancelLabel = 'Cancel', danger = false } = {}) {
  const v = await openModal({ title, body: message, actions: [{ label: cancelLabel, value: false, kind: 'ghost' }, { label: okLabel, value: true, kind: danger ? 'danger' : 'primary' }] });
  return v === true;
}

/** Toggle browser fullscreen for an element (default: whole page). */
export function toggleFullscreen(el = document.documentElement) {
  if (document.fullscreenElement) return document.exitFullscreen().catch(() => {});
  return (el.requestFullscreen ? el.requestFullscreen() : Promise.resolve()).catch(() => {});
}

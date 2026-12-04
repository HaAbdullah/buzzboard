// Buzzboard host / big-screen page (/host/<gameId>).
// The page is a pure render of the latest host view from the SSE stream plus a
// little local animation state. Every change goes through a host action.
import {
  api, subscribe, hostEventsUrl, hostAction, liveEpoch, liveEsig, noteLiveEpoch,
  timerRemainingMs, timerFraction, formatClock,
  saveHostSession, loadHostSession, clearHostSession,
  escapeHtml, sanitizeRich, richToText, formatPoints,
  teamAvatarHtml, qrSvg, sfx, mediaElement, applyTheme,
  wordmarkHtml, confetti, toast, openModal, confirmDialog, toggleFullscreen,
} from '/js/common.js';

// ------------------------------------------------------------------ basics
const $ = (id) => document.getElementById(id);
const gameId = (() => { try { return decodeURIComponent(location.pathname.split('/')[2] || '').trim(); } catch { return ''; } })();
const JOIN_BASE_KEY = 'buzzboard.joinBase';

const ICON = {
  sound: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h4l5-4v14l-5-4H3z" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  muted: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h4l5-4v14l-5-4H3z" fill="currentColor"/><path d="M16 9l5 6M21 9l-5 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  full: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="2.2" fill="currentColor"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/><circle cx="19" cy="12" r="2.2" fill="currentColor"/></svg>',
  people: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.5" fill="currentColor"/><path d="M2.5 20c.5-4 3.2-6 6.5-6s6 2 6.5 6z" fill="currentColor"/><circle cx="17" cy="9" r="2.6" fill="currentColor" opacity=".7"/><path d="M16 14.2c2.9.1 5 1.9 5.5 5.8h-4.3" fill="currentColor" opacity=".7"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>',
  undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 7L4 12l5 5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.5 12H14a5.5 5.5 0 0 1 0 11h-2" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
  next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cross: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
  phone: '<svg viewBox="0 0 64 64" aria-hidden="true"><rect x="16" y="4" width="32" height="56" rx="7" fill="#fbf9ff"/><rect x="20" y="11" width="24" height="38" rx="3" fill="#23265a"/><circle cx="32" cy="30" r="9" fill="#ff5d73"/><circle cx="32" cy="28.5" r="9" fill="#ff8b9b"/><rect x="28" y="53" width="8" height="2.6" rx="1.3" fill="#b9bce6"/></svg>',
  hand: '<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M22 34V14a4 4 0 0 1 8 0v16-20a4 4 0 0 1 8 0v20-16a4 4 0 0 1 8 0v22-12a4 4 0 0 1 8 0v18c0 12-8 20-19 20-8 0-12-4-17-11l-8-12a4 4 0 0 1 6-5z" fill="#ffb627" stroke="#141633" stroke-width="3" stroke-linejoin="round"/></svg>',
  star: '<svg viewBox="0 0 100 100" aria-hidden="true"><path d="M50 2l9 30 31-6-21 24 21 24-31-6-9 30-9-30-31 6 21-24L10 26l31 6z" fill="currentColor"/></svg>',
};

const PHASE_LABEL = { lobby: 'In the lobby', intro: 'Starting', board: 'On the board', card: 'Card open', final: 'Final round', results: 'Showing results' };

// ------------------------------------------------------------------ state
let game = null;          // the game from GET /api/games/:id (for setup screens)
let info = null;          // GET /api/info
let session = null;       // { code, hostKey, mode }
let sub = null;           // SSE subscription
let S = null;             // latest host view
let everOpen = false;
let ui = freshUi();

function freshUi() {
  return {
    seenTeams: new Set(), lobbySig: '', qrSig: '',
    introStep: 0, introSig: '',
    tileRects: {},
    card: null,            // open card render state
    final: null,           // final round render state
    tw: null,              // active typewriter
    fit: null,             // { outer, inner, max, min } element to fit
    clockEl: null, lastTickSec: null,
    scoreShown: {}, scoreAnim: {},
    mutedSynced: false,
    manualJudgeOpen: false,
    joinOpen: false,
    teamsModal: null,
    resultsSig: '',
    inflight: new Set(),
    lastRoundIndex: null,
  };
}

// ------------------------------------------------------------------ blob mode backup
// On the Vercel Blob deployment the live game sits in the memory of one server instance, and THIS screen
// is its durable backup: every host state carries a signed snapshot, the board arrives once per connection
// ("game" event) and team photos as "avatar" events. All of it is kept here and in localStorage, and sent
// back (POST /restore) whenever a server instance asks for it ("need-snapshot"). The 3 s ping tells
// stale server instances that another one took over (and renews the authority's lease); when this screen's
// epoch goes up (it attached somewhere new), or the authority asks for proof ("prove"), a burst of pings goes
// out at once, so an instance that still thinks it holds the game steps down within about a second.
// Host actions carry the attachment id (aid) of the state on screen and wait while the stream reconnects,
// and a change acknowledged by an older attachment is handed to the new one (checkRebase()).
// Local and Redis mode never send snapshots, so none of this runs there.
const BACKUP_KEY = (code) => 'buzzboard.snap.' + code;
const BACKUP_GAME_KEY = (code) => 'buzzboard.snapgame.' + code;
const BACKUP_AV_KEY = (code) => 'buzzboard.snapav.' + code;
let backup = emptyBackup(null);
function emptyBackup(code) { return { code, snap: null, aid: null, game: null, ghash: null, avatars: {}, tops: new Map() }; }
function lsJson(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function lsPut(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }
function lsDel(k) { try { localStorage.removeItem(k); } catch {} }
const newerER = (a, b) => !b || a.epoch > b.epoch || (a.epoch === b.epoch && a.rev >= b.rev);
const BACKUP_MAX_AGE_MS = 6 * 60 * 60 * 1000; // the server forgets an idle game after 6 h (and refuses older backups)
const backupFresh = (snap) => !!(snap && Date.now() - (Number(snap.at) || 0) < BACKUP_MAX_AGE_MS);

// Drop backups nobody can use any more: games this browser no longer hosts, or older than the server keeps.
function sweepBackups() {
  let keys = [];
  try { for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i)); } catch { return; }
  const live = new Set();
  for (const k of keys) {
    if (!k || !k.startsWith('buzzboard.host.')) continue;
    const h = lsJson(k);
    if (h && h.code) live.add(String(h.code));
  }
  for (const k of keys) {
    const m = k && /^buzzboard\.snap(?:game|av)?\.(.+)$/.exec(k);
    if (!m) continue;
    const code = m[1];
    const top = lsJson(BACKUP_KEY(code));
    if (!live.has(code) || !top || !backupFresh(top.snap)) lsDel(k);
  }
}

function loadBackup(code) {
  const b = emptyBackup(code);
  const top = lsJson(BACKUP_KEY(code));
  if (top && top.snap && top.snap.code === code && backupFresh(top.snap)) { b.snap = top.snap; b.aid = top.aid || null; b.tops.set(b.snap.epoch, b.snap); }
  const g = lsJson(BACKUP_GAME_KEY(code));
  if (g && g.hash && g.game) { b.game = g.game; b.ghash = g.hash; }
  const av = lsJson(BACKUP_AV_KEY(code));
  if (av && typeof av === 'object') b.avatars = av;
  return b;
}
function clearBackup(code) {
  if (!code) return;
  lsDel(BACKUP_KEY(code)); lsDel(BACKUP_GAME_KEY(code)); lsDel(BACKUP_AV_KEY(code));
  if (backup.code === code) backup = emptyBackup(null);
}
function noteSnapshot(code, snap, aid) {
  if (!snap || typeof snap !== 'object' || snap.code !== code) return;
  if (backup.code !== code) backup = loadBackup(code);
  // The newest snapshot per epoch (memory only, last few epochs): an acknowledged change from an older
  // attachment can arrive after the screen already re-attached elsewhere (see checkRebase()).
  const top = backup.tops.get(snap.epoch);
  if (!top || snap.rev > top.rev) {
    backup.tops.set(snap.epoch, snap);
    for (const e of [...backup.tops.keys()].sort((a, b) => a - b).slice(0, -4)) backup.tops.delete(e);
  }
  if (!newerER(snap, backup.snap)) return;
  backup.snap = snap;
  if (aid) backup.aid = aid;
  if (!lsPut(BACKUP_KEY(code), { snap, aid: backup.aid })) {
    // Storage full: team photos are the first thing to go (teams then show their drawn faces).
    lsDel(BACKUP_AV_KEY(code));
    // Still no room: remove the older copy. Resuming from it later would roll the game back.
    if (!lsPut(BACKUP_KEY(code), { snap, aid: backup.aid })) lsDel(BACKUP_KEY(code));
  }
}
function noteGame(code, d) {
  if (!d || !d.hash || !d.game) return;
  if (backup.code !== code) backup = loadBackup(code);
  backup.game = d.game; backup.ghash = d.hash;
  if (!lsPut(BACKUP_GAME_KEY(code), { hash: d.hash, game: d.game })) {
    lsDel(BACKUP_AV_KEY(code));
    lsPut(BACKUP_GAME_KEY(code), { hash: d.hash, game: d.game });
  }
}
function noteAvatar(code, a) {
  if (!a || !a.teamId || !a.dataUrl) return;
  if (backup.code !== code) backup = loadBackup(code);
  backup.avatars[a.teamId] = a;
  if (!lsPut(BACKUP_AV_KEY(code), backup.avatars)) lsDel(BACKUP_AV_KEY(code)); // kept in memory only
}
// Stream URL parameters: what this screen knows, so the server can tell whether its copy is current.
function streamParams(code) {
  const e = liveEpoch(code);
  const b = backup.code === code ? backup : null;
  return { epoch: e, esig: liveEsig(code), rev: b && b.snap ? b.snap.rev : null, sepoch: b && b.snap ? b.snap.epoch : null, ghash: b ? b.ghash : null };
}
// "need-snapshot" answers that could not be served from this screen's backup, since the last state. Routing
// is random, so one instance without the game says nothing about the others: only after this many over
// this long is the game called ended.
const NO_SNAP_GIVE_UP = { tries: 10, ms: 15000 };
let noSnap = { n: 0, since: 0 };
function noSnapshotYet() {
  if (!noSnap.n) noSnap.since = Date.now();
  noSnap.n++;
  return noSnap.n >= NO_SNAP_GIVE_UP.tries && Date.now() - noSnap.since >= NO_SNAP_GIVE_UP.ms ? false : 'again';
}
// The server instance this stream reached does not have the game (or has an older copy): send ours.
// Resolves true (restored), 'again' (try the stream again, with back-off) or false (the game is gone).
async function restoreGame(sess) {
  const code = sess.code;
  if (backup.code !== code) backup = loadBackup(code);
  const b = backup;
  if (!b.snap) return noSnapshotYet();
  const body = { key: sess.hostKey, epoch: Math.max(liveEpoch(code) || 0, b.snap.epoch), snapshot: b.snap, game: b.game || undefined, avatars: Object.values(b.avatars || {}) };
  const url = '/api/sessions/' + encodeURIComponent(code) + '/restore';
  let r;
  try {
    r = await api(url, { method: 'POST', body });
  } catch (e) {
    if (e.status === 413 && body.avatars.length) { body.avatars = []; r = await api(url, { method: 'POST', body }); }
    else if (e.status === 410) { clearBackup(code); return false; } // older than the server keeps games
    // 400 "board missing" can come from an instance that lacks the board while another still has the game.
    else if (e.status === 400 || e.status === 403) return noSnapshotYet();
    else throw e; // network trouble or still reconnecting: subscribe() tries again in a second
  }
  if (r && typeof r.epoch === 'number') noteLiveEpoch(code, r.epoch, r.esig);
  return true;
}
// The attachment this screen's stream is on: { aid, base: { epoch, rev } it was built from, rebased }.
let attachSeen = null;
function noteAttach(v) {
  if (!v.attachId || !v.base) return;
  if (!attachSeen || attachSeen.aid !== v.attachId) attachSeen = { aid: v.attachId, base: v.base, rebased: false };
  else attachSeen.base = v.base;
}
// A change acknowledged by the old attachment can be newer than what the current one was built from (the
// click reached the old instance while this screen re-attached elsewhere). Then send that snapshot to the
// current attachment, which takes it over, so the acknowledged change is not lost. Once per attachment.
function checkRebase(sess) {
  const a = attachSeen;
  if (!a || a.rebased || backup.code !== sess.code) return;
  const mine = backup.tops.get(a.base.epoch);
  if (!mine || !(mine.rev > a.base.rev)) return;
  a.rebased = true;
  const code = sess.code;
  api('/api/sessions/' + encodeURIComponent(code) + '/restore', {
    method: 'POST',
    body: { key: sess.hostKey, epoch: liveEpoch(code) ?? undefined, snapshot: mine, game: undefined, rebase: { aid: a.aid } },
  }).then((r) => { if (r && typeof r.epoch === 'number') noteLiveEpoch(code, r.epoch, r.esig); }, () => {});
}
let pingTimer = null, pingLastAt = 0, pingFastUntil = 0, pingedEpoch = 0;
function sendPing() {
  if (!session || backup.code !== session.code || !backup.snap) return;
  const code = session.code;
  pingLastAt = Date.now();
  fetch('/api/sessions/' + encodeURIComponent(code) + '/ping', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: session.hostKey, epoch: liveEpoch(code) ?? backup.snap.epoch, esig: liveEsig(code) ?? undefined, sepoch: backup.snap.epoch, rev: backup.snap.rev, aid: backup.aid }),
  }).catch(() => {});
}
// Several separate requests at once: they spread over the server instances, so an old authority hears
// about the new epoch (or the current one gets its proof) quickly. All in this same tick (timers are
// throttled in a background tab, events are not). Then ping every second for 15 s.
function pingBurst(n = 4) {
  for (let i = 0; i < n; i++) sendPing();
  pingFastUntil = Date.now() + 15000;
}
function pingIfEpochRose() {
  const e = session ? liveEpoch(session.code) : null;
  if (typeof e === 'number' && e > pingedEpoch) { pingedEpoch = e; pingBurst(); }
}
function startPing() {
  if (pingTimer) return;
  pingTimer = setInterval(() => {
    if (Date.now() < pingFastUntil || Date.now() - pingLastAt >= 2900) sendPing();
  }, 1000);
}
// POST /api/sessions answer: blob mode includes the first snapshot and the board.
function startBackup(r) {
  if (!r || !r.snapshot) return;
  clearBackup(r.code);
  backup = emptyBackup(r.code);
  if (r.game) noteGame(r.code, { hash: r.snapshot.gameHash, game: r.game });
  noteSnapshot(r.code, r.snapshot, null);
  noteLiveEpoch(r.code, r.snapshot.epoch, r.snapshot.esig);
}
function forgetSession(code) {
  clearHostSession(gameId);
  clearBackup(code);
}

// ------------------------------------------------------------------ helpers
function teamById(v, id) { return (v && v.teams || []).find((t) => t.id === id) || null; }
function rankMap(v) { const m = {}; for (const r of (v.leaderboard || [])) m[r.teamId] = r.rank; return m; }
function currentRound(v) {
  const rounds = (v.game && v.game.rounds) || [];
  const ri = Math.max(0, Math.min(rounds.length - 1, v.roundIndex | 0));
  return { ri, round: rounds[ri] || null, rounds };
}
function isTyping(e) {
  const t = e.target;
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
}
function modalOpen() { return !!document.querySelector('.modal-backdrop'); }
function nameOf(v, id) { const t = teamById(v, id); return t ? t.name : 'A team'; }
function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
function reducedMotion() { return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
function restartAnim(el, cls) { if (!el) return; el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); }
function kbd(k) { return `<kbd class="hb-kbd">${k}</kbd>`; }

/** Send a host action. Duplicate clicks while the same action is in flight are ignored. */
async function act(type, fields = {}, { quiet = false, lock = true } = {}) {
  if (!session) return null;
  const lockKey = type + ':' + (fields.teamId || '');
  if (lock && ui.inflight.has(lockKey)) return null;
  ui.inflight.add(lockKey);
  try {
    // Blob mode: while the stream reconnects (no state from it yet) the screen may be moving to another
    // server instance; an action sent now could land on the old one and be lost. Wait for the stream.
    const sess = session;
    if (backup.code === sess.code && backup.snap && sub && sub.whenLive && !(await sub.whenLive(8000))) {
      if (!quiet) toast('Reconnecting to the game. Try again in a moment.', { kind: 'error' });
      return null;
    }
    if (session !== sess) return null;
    const r = await hostAction(sess.code, sess.hostKey, Object.assign({ type }, fields), {
      aid: () => (backup.code === sess.code ? backup.aid : null),
    });
    if (r && r.state) handleState(r.state, true);
    return r || { ok: true };
  } catch (e) {
    if (!quiet) toast(e.message || 'Something went wrong', { kind: 'error' });
    return null;
  } finally {
    ui.inflight.delete(lockKey);
  }
}

// ------------------------------------------------------------------ join url
function isLocalHostname() {
  const h = location.hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1' || h.endsWith('.localhost');
}
function lanUrls() {
  const a = (S && S.lanUrls) || (info && info.lanUrls) || [];
  return Array.isArray(a) ? a : [];
}
function joinBase() {
  if (!isLocalHostname()) return location.origin;
  const lan = lanUrls();
  let saved = null; try { saved = localStorage.getItem(JOIN_BASE_KEY); } catch {}
  if (saved && lan.includes(saved)) return saved;
  return lan[0] || location.origin;
}
function joinUrl() { return joinBase() + '/join?code=' + encodeURIComponent(session ? session.code : ''); }
function joinDisplay() { return joinBase().replace(/^https?:\/\//, '') + '/join'; }
function joinUnreachable() { return isLocalHostname() && lanUrls().length === 0; }

function qrHtml(text) {
  try { return qrSvg(text, { margin: 1, title: 'Scan to join' }); }
  catch { return '<div class="hb-qr-missing">QR code unavailable</div>'; }
}
function codeTilesHtml(code) {
  return `<div class="hb-code-tiles" aria-label="Game code ${escapeHtml(code)}">${String(code || '').split('').map((d, i) => `<span style="--i:${i}">${escapeHtml(d)}</span>`).join('')}</div>`;
}
function addressPickerHtml() {
  const lan = lanUrls();
  if (!isLocalHostname() || lan.length < 2) return '';
  const cur = joinBase();
  return `<label class="hb-addr"><span class="small muted">Network</span>
    <select class="select hb-addr-select" data-change="joinBase" aria-label="Network address for phones">
      ${lan.map((u) => `<option value="${escapeHtml(u)}"${u === cur ? ' selected' : ''}>${escapeHtml(u.replace(/^https?:\/\//, ''))}</option>`).join('')}
    </select></label>`;
}
function unreachableHtml() {
  return joinUnreachable()
    ? '<p class="hb-warn small">Phones can\'t open "localhost". Connect this computer to Wi-Fi or a hotspot, then refresh this page.</p>'
    : '';
}

// ------------------------------------------------------------------ boot / setup
function setupScreen(title, bodyHtml) {
  $('setup').classList.remove('hidden');
  $('app').classList.add('hidden');
  $('setupTitle').textContent = title;
  $('setupBody').innerHTML = bodyHtml;
}
function setupError(title, msg) {
  setupScreen(title, `<p class="hb-setup-msg">${escapeHtml(msg)}</p><div class="row-wrap center mt-3"><a class="btn btn-primary btn-lg" href="/">Go to my games</a></div>`);
}

async function boot() {
  $('setupBrand').innerHTML = wordmarkHtml({ size: 30 });
  $('brand').innerHTML = wordmarkHtml({ size: 22 });
  $('muteBtn').innerHTML = sfx.muted ? ICON.muted : ICON.sound;
  $('fullBtn').innerHTML = ICON.full;
  $('moreBtn').innerHTML = ICON.more;
  wireStatic();
  requestAnimationFrame(frame);

  if (!gameId) return setupError('No game chosen', 'Open a game from your games list to host it.');
  try {
    game = await api('/api/games/' + encodeURIComponent(gameId));
  } catch (e) {
    if (e.status === 404 || e.status === 400) return setupError("We couldn't find that game", 'It may have been deleted. Pick another game from your list.');
    return setupError("Couldn't load the game", e.message || 'Please try again.');
  }
  applyTheme(game);
  document.title = (game.title || 'Game') + ' - Buzzboard host';
  api('/api/info').then((i) => { info = i; if (S) renderLobby(S, S); }).catch(() => {});

  sweepBackups();
  const saved = loadHostSession(gameId);
  if (saved && saved.code && saved.hostKey) {
    // Blob mode: this screen holds the backup, so the game can be resumed even when no server instance
    // has it in memory right now (it is restored on connect). No need to ask the server first.
    const b = loadBackup(saved.code);
    if (b.snap && b.snap.state) {
      const stt = b.snap.state;
      return showResume(saved, { exists: true, code: saved.code, phase: stt.phase, mode: stt.mode, teamCount: (stt.teams || []).length });
    }
    let st = null, blip = false;
    try { st = await api('/api/sessions/' + encodeURIComponent(saved.code)); } catch (e) { st = null; blip = !!(e && e.status === 503 && e.data && e.data.retry); }
    if (st && st.exists) return showResume(saved, st);
    // Blob mode without a local backup: nobody holds the host stream, so the status check can only say
    // "retry". Connect anyway: an instance that still has the game attaches us; otherwise the stream asks
    // for a snapshot we do not have and the "ended on the server" screen follows.
    if (blip) return connect({ code: saved.code, hostKey: saved.hostKey, mode: saved.mode || 'phones' });
    clearHostSession(gameId);
  }
  showModeChooser();
}

function showResume(saved, st) {
  setupScreen(game.title || 'Your game', `
    <div class="card hb-resume">
      <div class="hb-resume-kicker">A game is already running</div>
      <div class="row gap-3 center mt-2">
        ${codeTilesHtml(st.code)}
      </div>
      <p class="muted text-center mt-2">${escapeHtml(PHASE_LABEL[st.phase] || 'Live')} · ${escapeHtml(plural(st.teamCount || 0, 'team', 'teams'))} · ${st.mode === 'manual' ? 'You pick who answers' : 'Phones buzz in'}</p>
      <div class="stack gap-2 mt-3">
        <button type="button" class="btn btn-primary btn-lg btn-block" data-setup="resume">Resume game in progress</button>
        <button type="button" class="btn btn-ghost btn-block" data-setup="new">Start a new game</button>
      </div>
    </div>`);
  const body = $('setupBody');
  body.querySelector('[data-setup="resume"]').focus();
  setupHandlers({
    resume: () => connect({ code: saved.code, hostKey: saved.hostKey, mode: saved.mode || st.mode }),
    new: () => showModeChooser(),
  });
}

function playableCount(g) {
  let n = 0;
  for (const r of (g && g.rounds) || []) for (const c of r.categories || []) for (const k of c.cards || []) {
    if (k && (richToText(k.question) || k.media)) n++;
  }
  return n;
}

function showModeChooser() {
  const empty = playableCount(game) === 0;
  setupScreen(game.title || 'Your game', `
    <h2 class="hb-setup-q">Who gets to answer?</h2>
    <div class="hb-modes">
      <button type="button" class="hb-mode" data-setup="phones">
        <span class="badge badge-live hb-mode-badge">Recommended</span>
        <span class="hb-mode-icon">${ICON.phone}</span>
        <span class="hb-mode-title">First to buzz</span>
        <span class="hb-mode-text">Players buzz in on their phones. The fastest team answers.</span>
        <span class="hb-mode-key">${kbd('1')}</span>
      </button>
      <button type="button" class="hb-mode" data-setup="manual">
        <span class="hb-mode-icon">${ICON.hand}</span>
        <span class="hb-mode-title">You pick who answers</span>
        <span class="hb-mode-text">No phones needed. Add the teams and click who got it.</span>
        <span class="hb-mode-key">${kbd('2')}</span>
      </button>
    </div>
    ${empty ? '<p class="hb-warn text-center mt-3">This game has no questions yet - every tile will be blank.</p>' : ''}
    <div class="row-wrap center mt-4">
      <a class="btn btn-ghost" href="/creator/${encodeURIComponent(gameId)}">Back to editor</a>
      <a class="btn btn-ghost" href="/">My games</a>
    </div>`);
  $('setupBody').querySelector('[data-setup="phones"]').focus();
  setupHandlers({ phones: () => createSession('phones'), manual: () => createSession('manual') });
}

let setupActions = {};
function setupHandlers(map) { setupActions = map; }

// Guards against starting two sessions at once (double click, keys 1/2, Play again).
let creating = false;

async function createSession(mode) {
  if (creating) return;
  creating = true;
  const body = $('setupBody');
  const actions = setupActions;
  setupHandlers({}); // the keyboard shortcuts must not fire again while this runs
  body.querySelectorAll('button').forEach((b) => { b.disabled = true; });
  try {
    const r = await api('/api/sessions', { method: 'POST', body: { gameId, mode } });
    const sess = { code: r.code, hostKey: r.hostKey, mode };
    const old = loadHostSession(gameId);
    if (old && old.code && old.code !== r.code) clearBackup(old.code);
    saveHostSession(gameId, sess);
    startBackup(r);
    connect(sess);
  } catch (e) {
    toast(e.message || "Couldn't start the game", { kind: 'error' });
    body.querySelectorAll('button').forEach((b) => { b.disabled = false; });
    setupHandlers(actions);
  } finally {
    creating = false;
  }
}

function connect(sess) {
  setupHandlers({});
  if (sub) sub.close();
  teardownCard();
  teardownFinal();
  session = sess;
  S = null;
  everOpen = false;
  ui = freshUi();
  $('board').dataset.sig = '';
  $('scores').dataset.sig = '';
  $('lobby').innerHTML = '';
  $('results').innerHTML = '';
  setupScreen('Connecting to your game...', '<span class="spinner" aria-hidden="true"></span>');
  if (backup.code !== sess.code) backup = loadBackup(sess.code);
  if (backup.snap) noteLiveEpoch(sess.code, backup.snap.epoch, backup.snap.esig);
  noSnap = { n: 0, since: 0 };
  pingedEpoch = 0;
  attachSeen = null;
  sub = subscribe(hostEventsUrl(sess.code, sess.hostKey), handleState, onStatus, {
    giveUpMs: 0, // the host screen never gives up on its own game
    params: () => streamParams(sess.code),
    onNeedSnapshot: () => restoreGame(sess),
    events: {
      game: (d) => noteGame(sess.code, d),
      avatar: (a) => noteAvatar(sess.code, a),
      prove: () => pingBurst(4), // blob mode: the instance holding this stream asks the host to prove it is here
    },
  });
  startPing();
}

function showEndedOnServer() {
  setupScreen('This game has ended on the server', `
    <p class="hb-setup-msg">The live game is gone from the server and this screen has no copy of it to bring it back. Start a new one.</p>
    <div class="row-wrap center mt-3">
      <button type="button" class="btn btn-primary btn-lg" data-setup="new">Start a new game</button>
      <a class="btn btn-ghost btn-lg" href="/creator/${encodeURIComponent(gameId)}">Back to editor</a>
    </div>`);
  setupHandlers({ new: () => showModeChooser() });
}

function onStatus(status, infoObj) {
  const pill = $('statusPill');
  if (status === 'open') { everOpen = true; pill.classList.add('hidden'); return; }
  if (status === 'reconnecting' || (status === 'connecting' && everOpen)) {
    pill.textContent = 'Reconnecting...';
    pill.classList.remove('hidden');
    return;
  }
  if (status === 'fatal') {
    pill.classList.add('hidden');
    const endedCode = session && session.code;
    if (infoObj && infoObj.reason === 'no-snapshot') {
      // Blob mode: for ~15 s no server instance had the game and this screen has no usable backup of it.
      // The saved host key stays (a later refresh tries again); starting a new game replaces it.
      session = null; S = null; teardownCard(); teardownFinal();
      return showEndedOnServer();
    }
    forgetSession(endedCode);
    const st = infoObj && infoObj.status;
    const msg = st === 403
      ? "This screen doesn't have the host key for that game anymore."
      : 'The live game is no longer running. The server may have restarted, or the game timed out.';
    if (!S) { showModeChooser(); toast(msg, { kind: 'error', ms: 5000 }); return; }
    openModal({
      title: 'This game has ended',
      body: msg,
      dismissible: false,
      actions: [{ label: 'Back to editor', value: 'editor', kind: 'ghost' }, { label: 'Start a new game', value: 'new', kind: 'primary' }],
    }).then((v) => {
      if (v === 'editor') location.href = '/creator/' + encodeURIComponent(gameId);
      else { session = null; S = null; teardownCard(); teardownFinal(); showModeChooser(); }
    });
  }
}

// ------------------------------------------------------------------ state handling
let staleReconnectAt = 0;
// fromPost: the state came with an action answer (it may simply be overtaken by the stream: never reconnect for it).
function handleState(v, fromPost = false) {
  if (!v || v.role !== 'host' || !session || v.code !== session.code) return;
  if (v.snapshot) noteSnapshot(session.code, v.snapshot, v.attachId); // blob mode backup, before any early return
  if (v.snapshot && !fromPost) noteAttach(v);
  if (v.snapshot) checkRebase(session);
  noSnap.n = 0;
  if (v.snapshot) pingIfEpochRose();
  const prev = S;
  if (prev && typeof v.epoch === 'number' && typeof prev.epoch === 'number') {
    // Blob mode: order by (epoch, rev), never by version (a restored copy counts its versions anew). An older
    // state is never shown; one from an older or another attachment means this stream reached a stale copy:
    // reconnect at once (the server then asks for our snapshot instead of keeping the old one).
    // (An action answer can be overtaken by the stream, e.g. across a planned reconnect: just dropped.)
    const c = v.epoch !== prev.epoch ? v.epoch - prev.epoch : (v.rev | 0) - (prev.rev | 0);
    if (c === 0) { S = Object.assign({}, prev, { serverNow: v.serverNow }); return; }
    if (c < 0) {
      if (!fromPost && (v.epoch < prev.epoch || (v.attachId && prev.attachId && v.attachId !== prev.attachId)) && sub && Date.now() - staleReconnectAt > 2000) {
        staleReconnectAt = Date.now();
        sub.reconnect();
      }
      return;
    }
  } else if (prev && v.version <= prev.version) { if (v.version === prev.version) S = Object.assign({}, prev, { serverNow: v.serverNow }); return; }
  S = v;
  if (!prev) {
    $('setup').classList.add('hidden');
    $('app').classList.remove('hidden');
  }
  // mirror the shared mute flag (first state: push this screen's preference)
  if (!ui.mutedSynced) {
    ui.mutedSynced = true;
    if (!!v.muted !== sfx.muted) act('setMuted', { muted: sfx.muted }, { quiet: true });
  } else if (!!v.muted !== sfx.muted) {
    sfx.setMuted(!!v.muted);
  }
  try { render(prev, v); } catch (e) { console.error('Render failed', e); }
  try { sounds(prev, v); } catch (e) { /* sound is optional */ }
}

function render(prev, v) {
  applyTheme(v.game);
  document.title = (v.title || 'Game') + ' - Buzzboard host';
  document.body.dataset.phase = v.phase;
  $('app').dataset.phase = v.phase;
  $('app').dataset.mode = v.mode;
  $('gameTitle').textContent = v.title || '';
  renderTop(v);
  renderBoard(v);
  renderScores(v);
  renderLobby(v, prev);
  renderIntro(v, prev);
  renderCard(v, prev);
  renderFinal(v, prev);
  renderResults(v, prev);
  renderJoinOverlay(v);
  refreshTeamsModal(v);
  measureBars();
}

function sounds(prev, v) {
  if (!prev) return;
  if (v.phase === 'results' && prev.phase !== 'results') { sfx.fanfare(); confetti(null, { count: 260, duration: 5000 }); return; }
  if (v.phase === 'lobby' && v.teams.length > prev.teams.length) sfx.tick();
  const c = v.card, pc = prev.card;
  if (c && pc && c.id === pc.id && c.openedAt === pc.openedAt) {
    if (c.stage === 'answering' && pc.stage !== 'answering') sfx.buzz();
    if (c.results.length > pc.results.length) {
      const r = c.results[c.results.length - 1];
      if (r.correct) sfx.correct(); else sfx.wrong();
    } else if (c.revealed && !pc.revealed) sfx.reveal();
    if (c.closedReason === 'timeup' && pc.closedReason !== 'timeup') sfx.timeup();
  }
  const f = v.final, pf = prev.final;
  if (f && pf && v.phase === 'final') {
    if (f.stage === 'judging' && pf.stage === 'question') {
      const rem = timerRemainingMs(f.timer);
      if (rem !== null && rem <= 0) sfx.timeup();
    }
    for (const id of Object.keys(f.judged || {})) {
      const a = f.judged[id], b = (pf.judged || {})[id];
      if (!b || b.correct !== a.correct) { if (a.correct) sfx.correct(); else sfx.wrong(); }
    }
    if (f.revealed && !pf.revealed) sfx.reveal();
    if (f.stage === 'category' && pf.stage !== 'category') sfx.reveal();
  }
  if (v.phase === 'final' && prev.phase !== 'final') sfx.reveal();
}

// ------------------------------------------------------------------ top bar
function allPlayableUsed(v, roundOnly) {
  const rounds = v.game.rounds || [];
  const list = roundOnly === undefined ? rounds : [rounds[roundOnly]].filter(Boolean);
  let any = false;
  for (const r of list) for (const c of r.categories) for (const k of c.cards) {
    if (!k.empty) { any = true; if (!k.used) return false; }
  }
  return any;
}

function renderTop(v) {
  const { ri, rounds } = currentRound(v);
  const showTabs = (v.phase === 'board' || v.phase === 'card') && rounds.length > 1;
  const tabs = $('roundTabs');
  const tabSig = JSON.stringify([showTabs, ri, rounds.map((r) => r.name)]);
  if (tabs.dataset.sig !== tabSig) {
    tabs.dataset.sig = tabSig;
    tabs.classList.toggle('hidden', !showTabs);
    tabs.innerHTML = showTabs ? rounds.map((r, i) => `<button type="button" class="round-tab${i === ri ? ' is-on' : ''}" data-round="${i}" aria-pressed="${i === ri}">${escapeHtml(r.name || 'Round ' + (i + 1))}</button>`).join('') : '';
  }

  const pickTag = $('pickerTag');
  const picker = teamById(v, v.pickerId);
  const showPick = v.phase === 'board' && picker;
  pickTag.classList.toggle('hidden', !showPick);
  const pickSig = showPick ? picker.id + picker.name + picker.avatarUrl : '';
  if (pickTag.dataset.sig !== pickSig) {
    pickTag.dataset.sig = pickSig;
    pickTag.innerHTML = showPick ? `${teamAvatarHtml(picker, 26)}<span class="truncate"><b>${escapeHtml(picker.name)}</b> picks</span>` : '';
  }

  // board actions: next round / final / finish
  const ba = $('boardActions');
  let html = '';
  if (v.phase === 'board') {
    const roundDone = allPlayableUsed(v, ri);
    const allDone = allPlayableUsed(v);
    if (roundDone && ri < rounds.length - 1) html += `<button type="button" class="btn btn-primary btn-sm hb-glow" data-top="nextRound">Next round ${ICON.next}</button>`;
    if (v.game.hasFinal) html += `<button type="button" class="btn ${allDone ? 'btn-primary hb-glow' : 'btn-ghost'} btn-sm" data-top="final">Final round</button>`;
    else if (allDone) html += '<button type="button" class="btn btn-primary btn-sm hb-glow" data-top="finish">See results</button>';
  }
  if (ba.dataset.sig !== html) { ba.dataset.sig = html; ba.innerHTML = html; }

  const n = v.teams.length;
  const online = v.teams.filter((t) => t.kind !== 'phone' || t.connected).length;
  const pb = $('playersBtn');
  const pbHtml = `${ICON.people}<span class="points">${n}</span>`;
  if (pb.dataset.sig !== pbHtml) { pb.dataset.sig = pbHtml; pb.innerHTML = pbHtml; }
  pb.title = n === 0 ? 'No teams yet' : `${plural(n, 'team', 'teams')} (${online} connected) - manage teams and scores`;
  $('muteBtn').innerHTML = sfx.muted ? ICON.muted : ICON.sound;
  $('muteBtn').setAttribute('aria-pressed', String(sfx.muted));
  $('muteBtn').title = sfx.muted ? 'Sound is off (M)' : 'Sound is on (M)';
}

// ------------------------------------------------------------------ board
function renderBoard(v) {
  const board = $('board');
  const { ri, round } = currentRound(v);
  if (!round || !round.categories || !round.categories.length) {
    if (board.dataset.sig !== 'none') { board.dataset.sig = 'none'; board.innerHTML = '<p class="hb-empty-board">This round has no categories yet.</p>'; }
    return;
  }
  const playable = v.phase === 'board';
  const sig = JSON.stringify([ri, playable, round.categories.map((c) => [c.name, c.cards.map((k) => (k.used ? 1 : 0) + (k.empty ? 2 : 0))])]);
  if (board.dataset.sig === sig) return;
  const roundChanged = ui.lastRoundIndex !== ri;
  ui.lastRoundIndex = ri;
  board.dataset.sig = sig;
  const cats = round.categories;
  const rows = Math.max(1, ...cats.map((c) => c.cards.length));
  board.style.setProperty('--cols', cats.length);
  board.style.setProperty('--rows', rows);
  let html = cats.map((c, ci) => `<div class="category-head hb-cat" style="--i:${ci}"><span class="hb-cat-text">${escapeHtml(c.name || '')}</span></div>`).join('');
  for (let rw = 0; rw < rows; rw++) {
    for (let ci = 0; ci < cats.length; ci++) {
      const k = cats[ci].cards[rw];
      const delay = `--i:${rw * cats.length + ci}`;
      if (!k || k.empty) html += `<div class="tile tile-empty hb-tile" style="${delay}" aria-hidden="true"></div>`;
      else if (k.used) html += `<div class="tile tile-used hb-tile" style="${delay}"><button type="button" class="hb-undo" data-undo="${escapeHtml(k.id)}" title="Put this tile back on the board" aria-label="Put ${escapeHtml(cats[ci].name)} ${k.value} back on the board">${ICON.undo}</button></div>`;
      else html += `<button type="button" class="tile hb-tile hb-live" style="${delay}" data-ri="${ri}" data-ci="${ci}" data-rw="${rw}"${playable ? '' : ' tabindex="-1"'} aria-label="${escapeHtml(cats[ci].name || 'Category ' + (ci + 1))} for ${k.value}"><span class="points">${formatPoints(k.value)}</span></button>`;
    }
  }
  board.innerHTML = html;
  board.classList.toggle('is-entering', roundChanged);
  if (roundChanged) setTimeout(() => board.classList.remove('is-entering'), 1400);
}

function moveTileFocus(dx, dy) {
  const cur = document.activeElement;
  if (!cur || !cur.classList.contains('hb-live')) {
    const first = $('board').querySelector('button.hb-live');
    if (first) first.focus();
    return;
  }
  const ci = +cur.dataset.ci, rw = +cur.dataset.rw;
  const tiles = [...$('board').querySelectorAll('button.hb-live')];
  let best = null, bestD = Infinity;
  for (const t of tiles) {
    const tc = +t.dataset.ci, tr = +t.dataset.rw;
    const ddx = tc - ci, ddy = tr - rw;
    if (dx && Math.sign(ddx) !== dx) continue;
    if (dy && Math.sign(ddy) !== dy) continue;
    const d = dx ? Math.abs(ddx) * 10 + Math.abs(ddy) : Math.abs(ddy) * 10 + Math.abs(ddx);
    if (d < bestD) { bestD = d; best = t; }
  }
  if (best) best.focus();
}

// ------------------------------------------------------------------ scores strip
function renderScores(v) {
  const el = $('scores');
  const show = (v.phase === 'board' || v.phase === 'card' || v.phase === 'final') && v.teams.length > 0;
  el.classList.toggle('hidden', !show);
  if (!show) return;
  const ranks = rankMap(v);
  const c = v.card;
  const active = c ? c.activeTeamId : null;
  const locked = c ? c.lockedOut : [];
  const sig = JSON.stringify([v.teams.map((t) => [t.id, t.name, t.avatarUrl, t.connected, t.kind, ranks[t.id]]), v.pickerId, active, locked, v.teams.length > 8]);
  if (el.dataset.sig !== sig) {
    el.dataset.sig = sig;
    el.classList.toggle('is-many', v.teams.length > 8);
    el.innerHTML = v.teams.map((t) => {
      const cls = ['hb-score'];
      if (t.id === v.pickerId) cls.push('is-picker');
      if (t.id === active) cls.push('is-active');
      if (locked.includes(t.id)) cls.push('is-locked');
      if (t.kind === 'phone' && !t.connected) cls.push('is-offline');
      if (ranks[t.id] === 1 && v.teams.length > 1) cls.push('is-leader');
      const shown = ui.scoreShown[t.id] !== undefined ? ui.scoreShown[t.id] : t.score;
      return `<button type="button" class="${cls.join(' ')}" data-team="${escapeHtml(t.id)}" title="${escapeHtml(t.name)}${t.kind === 'phone' && !t.connected ? ' (phone disconnected)' : ''} - click to edit">
        <span class="hb-score-rank">${ranks[t.id] ? '#' + ranks[t.id] : ''}</span>
        ${teamAvatarHtml(t, 44)}
        <span class="hb-score-body">
          <span class="hb-score-name truncate">${escapeHtml(t.name)}</span>
          <span class="hb-score-num points" data-score-for="${escapeHtml(t.id)}">${formatPoints(Math.round(shown))}</span>
        </span>
        ${t.id === v.pickerId ? '<span class="hb-picks-tag">Picks</span>' : ''}
      </button>`;
    }).join('');
  }
  for (const t of v.teams) animateScore(t.id, t.score);
  for (const id of Object.keys(ui.scoreShown)) if (!teamById(v, id)) { delete ui.scoreShown[id]; delete ui.scoreAnim[id]; }
}

function animateScore(id, target) {
  const cur = ui.scoreShown[id];
  if (cur === undefined) { ui.scoreShown[id] = target; setScoreText(id, target); return; }
  const a = ui.scoreAnim[id];
  if (a && a.to === target) return;
  if (!a && cur === target) { setScoreText(id, target); return; }
  const from = cur;
  ui.scoreAnim[id] = { from, to: target, start: performance.now(), dur: reducedMotion() ? 1 : 900 };
  const item = $('scores').querySelector(`.hb-score[data-team="${CSS.escape(id)}"]`);
  if (item && from !== target) {
    const d = target - from;
    const fl = document.createElement('span');
    fl.className = 'hb-delta ' + (d > 0 ? 'is-up' : 'is-down');
    fl.textContent = (d > 0 ? '+' : '') + formatPoints(d);
    item.appendChild(fl);
    setTimeout(() => fl.remove(), 1600);
    restartAnim(item, d > 0 ? 'flash-up' : 'flash-down');
  }
}
function setScoreText(id, n) {
  const el = $('scores').querySelector(`[data-score-for="${CSS.escape(id)}"]`);
  if (el) el.textContent = formatPoints(Math.round(n));
}

// ------------------------------------------------------------------ lobby
function renderLobby(v, prev) {
  const el = $('lobby');
  const show = v.phase === 'lobby';
  el.classList.toggle('hidden', !show);
  if (!show) return;
  const manual = v.mode === 'manual';
  if (!el.firstElementChild) {
    el.innerHTML = `
      <div class="hb-lobby-inner">
        <div class="hb-lobby-head">
          <div class="hb-lobby-kicker">${manual ? 'Get the teams ready' : 'Grab your phones'}</div>
          <h1 class="hb-lobby-title"></h1>
        </div>
        <div class="hb-lobby-grid${manual ? ' is-manual' : ''}">
          ${manual ? '' : `
          <div class="card hb-join">
            <div class="hb-qr" data-slot="qr"></div>
            <div class="hb-join-side">
              <div class="hb-join-label">Join at</div>
              <div class="hb-join-url" data-slot="url"></div>
              <div class="hb-join-label mt-3">Game code</div>
              <div data-slot="code"></div>
              <div data-slot="addr"></div>
              <div data-slot="warn"></div>
            </div>
          </div>`}
          <div class="panel hb-lobby-teams">
            <div class="row-between">
              <h2 class="hb-lobby-h2">Teams <span class="badge" data-slot="count">0</span></h2>
              ${manual ? '' : '<button type="button" class="btn btn-ghost btn-sm" data-lobby="addByHand">Add a team by hand</button>'}
            </div>
            ${manual ? `<form class="hb-add-team" data-form="addTeam" autocomplete="off">
              <input class="input" name="name" maxlength="24" placeholder="Team name" aria-label="Team name">
              <button type="submit" class="btn btn-primary">Add team</button>
            </form>` : ''}
            <div class="hb-team-grid" data-slot="teams"></div>
          </div>
        </div>
        <div class="hb-lobby-foot">
          <button type="button" class="btn btn-primary btn-xl hb-start" data-lobby="start">Start game ${ICON.next}</button>
          <span class="small muted" data-slot="hint"></span>
        </div>
      </div>`;
    if (manual) setTimeout(() => { const i = el.querySelector('.hb-add-team input'); if (i) i.focus(); }, 50);
  }
  el.querySelector('.hb-lobby-title').textContent = v.title || '';
  if (!manual) {
    const qrSig = joinUrl();
    if (ui.qrSig !== qrSig) {
      ui.qrSig = qrSig;
      el.querySelector('[data-slot="qr"]').innerHTML = qrHtml(qrSig);
      el.querySelector('[data-slot="url"]').textContent = joinDisplay();
      el.querySelector('[data-slot="code"]').innerHTML = codeTilesHtml(v.code);
      el.querySelector('[data-slot="addr"]').innerHTML = addressPickerHtml();
      el.querySelector('[data-slot="warn"]').innerHTML = unreachableHtml();
    }
  }
  el.querySelector('[data-slot="count"]').textContent = String(v.teams.length);
  el.querySelector('[data-slot="hint"]').textContent = v.teams.length
    ? (manual ? 'You can add or remove teams any time from the teams menu.' : 'Latecomers can still join after you start.')
    : (manual ? 'Add at least one team, or start anyway and add them later.' : 'You can start with no teams - latecomers can still join.');

  const sig = JSON.stringify([v.teams.map((t) => [t.id, t.name, t.avatarUrl, t.connected]), v.pickerId]);
  if (sig === ui.lobbySig) return;
  ui.lobbySig = sig;
  const grid = el.querySelector('[data-slot="teams"]');
  if (!v.teams.length) {
    grid.innerHTML = `<div class="hb-waiting">${manual ? 'No teams yet. Type a name above.' : 'Waiting for teams to join'}<span class="hb-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`;
  } else {
    grid.innerHTML = v.teams.map((t) => {
      const isNew = !ui.seenTeams.has(t.id);
      return `<div class="hb-lteam${isNew ? ' is-new' : ''}${t.kind === 'phone' && !t.connected ? ' is-offline' : ''}">
        ${teamAvatarHtml(t, 64)}
        <span class="hb-lteam-name">${escapeHtml(t.name)}</span>
        ${t.id === v.pickerId ? '<span class="hb-first-tag">First to pick</span>' : ''}
        ${t.kind === 'phone' && !t.connected ? '<span class="hb-offline-tag">Offline</span>' : ''}
        <button type="button" class="hb-lteam-x" data-lobby="remove" data-team="${escapeHtml(t.id)}" title="Remove ${escapeHtml(t.name)}" aria-label="Remove ${escapeHtml(t.name)}">${ICON.close}</button>
      </div>`;
    }).join('');
  }
  v.teams.forEach((t) => ui.seenTeams.add(t.id));
}

// ------------------------------------------------------------------ intro
function introSteps(v) {
  const steps = ['title'];
  if (v.teams.length) steps.push('teams');
  steps.push('rules');
  return steps;
}
function hasDailyDouble(v) {
  for (const r of v.game.rounds || []) for (const c of r.categories) for (const k of c.cards) if (k.dailyDouble && !k.empty) return true;
  return false;
}
function renderIntro(v, prev) {
  const el = $('intro');
  const show = v.phase === 'intro';
  el.classList.toggle('hidden', !show);
  if (!show) { ui.introSig = ''; return; }
  if (!prev || prev.phase !== 'intro') ui.introStep = 0;
  const steps = introSteps(v);
  ui.introStep = Math.min(ui.introStep, steps.length - 1);
  const step = steps[ui.introStep];
  const sig = JSON.stringify([step, step === 'teams' ? v.teams.map((t) => [t.id, t.name, t.avatarUrl]) : 0, v.title]);
  if (sig === ui.introSig) return;
  ui.introSig = sig;
  const rounds = v.game.rounds.length;
  let content = '';
  if (step === 'title') {
    content = `<div class="hb-intro-kicker">Welcome to</div>
      <h1 class="hb-intro-title">${escapeHtml(v.title)}</h1>
      <div class="hb-intro-sub">${escapeHtml(plural(rounds, 'round', 'rounds'))}${v.game.hasFinal ? ' + a final round' : ''}${v.teams.length ? ' · ' + escapeHtml(plural(v.teams.length, 'team', 'teams')) : ''}</div>`;
  } else if (step === 'teams') {
    content = `<h2 class="hb-intro-h2">Meet the teams</h2>
      <div class="hb-intro-teams">${v.teams.map((t, i) => `<div class="hb-intro-team" style="--i:${i}">${teamAvatarHtml(t, 96)}<span>${escapeHtml(t.name)}</span></div>`).join('')}</div>`;
  } else {
    const phones = v.mode === 'phones';
    const picker = teamById(v, v.pickerId);
    const rules = [
      `${picker ? `<b>${escapeHtml(picker.name)}</b> picks` : 'Pick'} the first tile. Bigger numbers are harder questions.`,
      phones ? 'Know the answer? Hit the buzzer on your phone. The first team to buzz answers.' : 'Know the answer? Raise your hand. The host picks who answers.',
      'Right answers win the points and pick the next tile. Wrong answers lose them.',
    ];
    if (hasDailyDouble(v)) rules.push('Look out for daily doubles: wager your own points on one question.');
    if (v.game.hasFinal) rules.push('Everyone plays the final round. Wager wisely!');
    content = `<h2 class="hb-intro-h2">How to play</h2><ol class="hb-rules">${rules.map((r, i) => `<li style="--i:${i}"><span>${r}</span></li>`).join('')}</ol>`;
  }
  const last = ui.introStep >= steps.length - 1;
  el.innerHTML = `
    <div class="hb-spots" aria-hidden="true"><i></i><i></i><i></i></div>
    <div class="hb-intro-content" data-step="${step}">${content}</div>
    <div class="hb-intro-nav">
      <button type="button" class="btn btn-ghost" data-intro="skip">Skip intro</button>
      <div class="hb-intro-dots" aria-hidden="true">${steps.map((s, i) => `<i class="${i === ui.introStep ? 'is-on' : ''}"></i>`).join('')}</div>
      <button type="button" class="btn btn-primary btn-lg hb-intro-next" data-intro="next" aria-label="${last ? 'Go to the board' : 'Next'}">${last ? 'Let\'s play' : 'Next'} ${ICON.next}</button>
    </div>`;
  const nb = el.querySelector('[data-intro="next"]');
  if (nb) nb.focus({ preventScroll: true });
}
function introNext() {
  if (!S || S.phase !== 'intro') return;
  const steps = introSteps(S);
  if (ui.introStep >= steps.length - 1) { act('skipIntro'); return; }
  ui.introStep++;
  renderIntro(S, S);
}

// ------------------------------------------------------------------ typewriter + fit
function typewriterize(container, html) {
  container.innerHTML = sanitizeRich(html);
  const texts = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) texts.push(walker.currentNode);
  const chars = [];
  for (const t of texts) {
    const frag = document.createDocumentFragment();
    // words stay together so lines only break at spaces
    for (const part of t.data.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) { const s = document.createElement('span'); s.className = 'tw'; s.textContent = part; frag.appendChild(s); chars.push(s); continue; }
      const w = document.createElement('span');
      w.className = 'tw-word';
      for (const ch of Array.from(part)) { const s = document.createElement('span'); s.className = 'tw'; s.textContent = ch; w.appendChild(s); chars.push(s); }
      frag.appendChild(w);
    }
    t.replaceWith(frag);
  }
  return chars;
}
function startTypewriter(chars, animate, onDone) {
  if (!chars.length || !animate || reducedMotion()) {
    chars.forEach((c) => c.classList.add('on'));
    ui.tw = null;
    if (onDone) onDone();
    return;
  }
  const per = Math.max(10, Math.min(42, 2400 / chars.length));
  ui.tw = { chars, start: performance.now() + 250, per, shown: 0, done: false, onDone };
}
function finishTypewriter() {
  const tw = ui.tw;
  if (!tw || tw.done) return;
  tw.chars.forEach((c) => c.classList.add('on'));
  tw.shown = tw.chars.length; tw.done = true;
  if (tw.onDone) tw.onDone();
}

let fitQueued = false;
function scheduleFit() {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(() => { fitQueued = false; runFit(); });
}
function runFit() {
  const f = ui.fit;
  if (!f || !f.outer.isConnected || f.outer.offsetParent === null) return;
  const outer = f.outer, inner = f.inner;
  const maxPx = Math.max(f.min, Math.min(f.maxCap, window.innerWidth / f.vwDiv, window.innerHeight / f.vhDiv));
  let lo = f.min, hi = maxPx, best = f.min;
  const fits = () => inner.scrollHeight <= outer.clientHeight + 1 && inner.scrollWidth <= outer.clientWidth + 1;
  inner.style.fontSize = hi + 'px';
  if (fits()) { best = hi; }
  else {
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2;
      inner.style.fontSize = mid + 'px';
      if (fits()) { best = mid; lo = mid; } else hi = mid;
    }
  }
  inner.style.fontSize = Math.floor(best) + 'px';
  outer.classList.toggle('is-overflowing', !fits());
}

// ------------------------------------------------------------------ clock
function clockHtml(timer) {
  const unlimited = !timer || timer.unlimited;
  return `<div class="hb-clock${unlimited ? ' is-unlimited' : ''}">
    <button type="button" class="hb-clock-face" data-act="timerToggle" ${unlimited ? 'disabled' : ''} aria-label="Pause or resume the timer (Space)">
      <svg class="hb-clock-ring" viewBox="0 0 100 100" aria-hidden="true"><circle class="bg" cx="50" cy="50" r="44"/><circle class="fg" cx="50" cy="50" r="44" pathLength="100"/></svg>
      <span class="hb-clock-text">${unlimited ? '∞' : ''}</span>
      <span class="hb-clock-state"></span>
    </button>
    ${unlimited ? '' : `<div class="hb-clock-ctrls">
      <button type="button" class="btn btn-ghost btn-sm" data-act="timerAdd" data-sec="-10" title="Take 10 seconds off (-)">−10s</button>
      <button type="button" class="btn btn-ghost btn-sm hb-clock-toggle" data-act="timerToggle" title="Pause or resume (Space)">Pause</button>
      <button type="button" class="btn btn-ghost btn-sm" data-act="timerAdd" data-sec="10" title="Add 10 seconds (+)">+10s</button>
    </div>`}
  </div>`;
}
function updateClock(el, timer, ticking) {
  if (!el || !timer) return;
  const ring = el.querySelector('.fg');
  const text = el.querySelector('.hb-clock-text');
  const state = el.querySelector('.hb-clock-state');
  const toggle = el.querySelector('.hb-clock-toggle');
  if (timer.unlimited) {
    if (ring) ring.style.strokeDashoffset = '0';
    if (state) state.textContent = 'No limit';
    return;
  }
  const ms = timerRemainingMs(timer);
  const frac = timerFraction(timer);
  if (ring) ring.style.strokeDashoffset = String(100 * (1 - frac));
  const t = formatClock(ms);
  if (text.textContent !== t) text.textContent = t;
  const low = ms !== null && ms <= 5000;
  el.classList.toggle('is-low', low && ms > 0);
  el.classList.toggle('is-zero', ms !== null && ms <= 0);
  el.classList.toggle('is-paused', !timer.running && ms > 0);
  const st = timer.running ? '' : (ms <= 0 ? "Time's up" : (timer.hostPaused ? 'Paused' : 'Stopped'));
  if (state.textContent !== st) state.textContent = st;
  if (toggle) {
    const lbl = timer.running ? 'Pause' : 'Resume';
    if (toggle.textContent !== lbl) toggle.textContent = lbl;
  }
  if (ticking && timer.running && ms !== null && ms <= 5000 && ms > 0) {
    const sec = Math.ceil(ms / 1000);
    if (ui.lastTickSec !== sec) { ui.lastTickSec = sec; sfx.tick(); }
  } else if (!timer.running) ui.lastTickSec = null;
}
function activeTimer() {
  if (!S) return null;
  if (S.phase === 'card' && S.card) return S.card.timer;
  if (S.phase === 'final' && S.final && S.final.stage === 'question') return S.final.timer;
  return null;
}
function toggleTimer() {
  const t = activeTimer();
  if (!t || t.unlimited) return;
  act(t.running ? 'timerPause' : 'timerResume');
}
function addTime(sec) {
  const t = activeTimer();
  if (!t || t.unlimited) return;
  act('timerAdd', { seconds: sec }, { lock: false });
}

// ------------------------------------------------------------------ animation loop
function frame(now) {
  requestAnimationFrame(frame);
  const tw = ui.tw;
  if (tw && !tw.done && now >= tw.start) {
    const n = Math.min(tw.chars.length, Math.floor((now - tw.start) / tw.per) + 1);
    while (tw.shown < n) tw.chars[tw.shown++].classList.add('on');
    if (tw.shown >= tw.chars.length) { tw.done = true; if (tw.onDone) tw.onDone(); }
  }
  if (!S) return;
  const timer = activeTimer();
  if (timer && ui.clockEl) {
    const ticking = S.phase === 'card' ? S.card.stage === 'question' : true;
    updateClock(ui.clockEl, timer, ticking);
  }
  for (const id of Object.keys(ui.scoreAnim)) {
    const a = ui.scoreAnim[id];
    const p = Math.min(1, (now - a.start) / a.dur);
    const e = 1 - Math.pow(1 - p, 3);
    ui.scoreShown[id] = a.from + (a.to - a.from) * e;
    setScoreText(id, ui.scoreShown[id]);
    if (p >= 1) { ui.scoreShown[id] = a.to; delete ui.scoreAnim[id]; }
  }
}

// ------------------------------------------------------------------ media helpers
function mediaNodeFor(media, autoplay) {
  let node = null;
  try { node = mediaElement(media, { autoplay, controls: true }); } catch { node = null; }
  if (!node) return null;
  if (media.kind === 'music') {
    const wrap = document.createElement('div');
    wrap.className = 'hb-music' + (autoplay ? ' is-playing' : '');
    wrap.innerHTML = '<div class="hb-eq" aria-hidden="true">' + '<i></i>'.repeat(9) + '</div>';
    wrap.appendChild(node);
    const audio = node.querySelector('audio');
    if (audio) {
      audio.addEventListener('play', () => wrap.classList.add('is-playing'));
      audio.addEventListener('pause', () => wrap.classList.remove('is-playing'));
      audio.addEventListener('ended', () => wrap.classList.remove('is-playing'));
    }
    const ytBtn = node.querySelector('.media-music-toggle');
    if (ytBtn) ytBtn.addEventListener('click', () => wrap.classList.toggle('is-playing'));
    wrap.stopMedia = () => { try { node.stopMedia(); } catch {} wrap.classList.remove('is-playing'); };
    wrap.replayMedia = () => { wrap.classList.add('is-playing'); return node.replayMedia ? node.replayMedia() : null; };
    wrap.mediaEl = audio || null;
    wrap.ytFrame = node.querySelector('iframe');
    return wrap;
  }
  if (node.tagName === 'VIDEO') node.mediaEl = node;
  if (node.tagName === 'IFRAME') node.ytFrame = node;
  return node;
}
function ytPost(iframe, func) {
  try { iframe.contentWindow.postMessage(JSON.stringify({ event: 'command', func, args: [] }), '*'); } catch {}
}
function pauseForBuzz(node) {
  if (!node) return false;
  const m = node.mediaEl;
  if (m && !m.paused) { try { m.pause(); } catch {} return true; }
  if (node.ytFrame && node.classList.contains('is-playing')) { ytPost(node.ytFrame, 'pauseVideo'); return true; }
  return false;
}
function resumeAfterBuzz(node) {
  if (!node) return;
  const m = node.mediaEl;
  if (m) { const p = m.play && m.play(); if (p && p.catch) p.catch(() => {}); return; }
  if (node.ytFrame) ytPost(node.ytFrame, 'playVideo');
}

// Replay (rewind to the start) for card audio/video, optionally adding the replayed time back to the clock.
const REPLAY_KEY = 'buzzboard.replayGivesTime';
function replayGivesTime() { try { return localStorage.getItem(REPLAY_KEY) !== '0'; } catch { return true; } }
function replayToolsHtml(node) {
  const bar = document.createElement('div');
  bar.className = 'hb-media-tools';
  bar.innerHTML = `<button type="button" class="btn btn-ghost btn-sm" data-replay>Replay from the start</button>
    <label class="checkbox small"><input type="checkbox" data-replay-time ${replayGivesTime() ? 'checked' : ''}> Give the time back</label>`;
  bar.querySelector('[data-replay-time]').addEventListener('change', (e) => {
    try { localStorage.setItem(REPLAY_KEY, e.target.checked ? '1' : '0'); } catch {}
  });
  bar.querySelector('[data-replay]').addEventListener('click', () => {
    const back = node.replayMedia();
    const t = activeTimer();
    const c = S && S.card;
    if (!replayGivesTime() || !t || t.unlimited || !c || !['question', 'answering', 'closed'].includes(c.stage)) return;
    if (back == null) { toast("YouTube clips can't report their time - use +10s if you need more", { ms: 3000 }); return; }
    const sec = Math.min(600, Math.round(back));
    if (sec >= 1) { act('timerAdd', { seconds: sec }, { lock: false }); toast('Added ' + sec + 's back to the clock', { kind: 'success', ms: 2000 }); }
  });
  return bar;
}

// ------------------------------------------------------------------ card view
function teardownCard() {
  const c = ui.card;
  if (!c) return;
  try { if (c.media && c.media.stopMedia) c.media.stopMedia(); } catch {}
  if (ui.fit && ui.fit.owner === 'card') ui.fit = null;
  if (ui.tw && ui.tw.owner === 'card') ui.tw = null;
  ui.clockEl = null;
  ui.card = null;
  ui.manualJudgeOpen = false;
  const layer = $('cardLayer');
  layer.innerHTML = '';
  layer.classList.add('hidden');
}

function renderCard(v, prev) {
  const layer = $('cardLayer');
  const c = v.phase === 'card' ? v.card : null;
  if (!c) { if (ui.card) teardownCard(); layer.classList.add('hidden'); return; }
  const key = c.id + ':' + c.openedAt;
  const fresh = !ui.card || ui.card.key !== key;
  if (fresh) { teardownCard(); buildCard(v, c, prev); }
  updateCard(v, c, prev && prev.card && prev.card.id === c.id && prev.card.openedAt === c.openedAt ? prev.card : null);
}

function buildCard(v, c, prev) {
  const layer = $('cardLayer');
  layer.classList.remove('hidden');
  const live = !!prev && prev.phase === 'board';
  layer.innerHTML = `
    <div class="hb-card-backdrop"></div>
    <div class="hb-cardbox${c.dailyDouble ? ' is-dd' : ''}" role="dialog" aria-label="Question">
      <div class="hb-marquee" aria-hidden="true"></div>
      <div class="hb-card-head">
        <span class="hb-card-cat truncate">${escapeHtml(c.categoryName || '')}</span>
        <span class="hb-card-value" data-slot="value"></span>
        <button type="button" class="btn btn-ghost btn-sm btn-icon hb-card-x" data-act="close" title="Close card (Esc)" aria-label="Close card">${ICON.close}</button>
      </div>
      <div class="hb-card-body">
        <div class="hb-dd-panel hidden" data-slot="dd"></div>
        <div class="hb-q-area hidden" data-slot="qarea">
          <div class="hb-q-outer" data-slot="qouter"><div class="hb-q-text" data-slot="q"></div></div>
          <div class="hb-q-media" data-slot="media"></div>
          <ol class="hb-choices hidden" data-slot="choices"></ol>
        </div>
        <div class="hb-answer hidden" data-slot="answer"></div>
        <div class="hb-stamp hidden" data-slot="stamp"></div>
      </div>
      <div class="hb-judge-row hidden" data-slot="judge"></div>
      <div class="hb-card-foot">
        <div class="hb-foot-left" data-slot="clock"></div>
        <div class="hb-foot-mid" data-slot="mid"></div>
        <div class="hb-foot-right" data-slot="actions"></div>
      </div>
      <div class="hb-peek hidden" data-slot="peek"></div>
    </div>`;
  const box = layer.querySelector('.hb-cardbox');
  const slot = (n) => layer.querySelector(`[data-slot="${n}"]`);
  ui.card = {
    key: c.id + ':' + c.openedAt, id: c.id, live, box, slot, qBuilt: false, media: null, mediaPaused: false,
    sigs: {}, choicesShown: false,
  };
  slot('clock').innerHTML = clockHtml(c.timer);
  ui.clockEl = slot('clock').querySelector('.hb-clock');
  ui.lastTickSec = null;

  // zoom in from the tile that was clicked
  const rect = ui.tileRects[`${c.roundIndex}:${c.categoryIndex}:${c.rowIndex}`];
  if (live && rect && !reducedMotion() && box.animate) {
    const br = box.getBoundingClientRect();
    if (br.width && br.height) {
      const dx = (rect.left + rect.width / 2) - (br.left + br.width / 2);
      const dy = (rect.top + rect.height / 2) - (br.top + br.height / 2);
      const sx = rect.width / br.width, sy = rect.height / br.height;
      box.animate([
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`, opacity: 0.4, borderRadius: '40px' },
        { transform: 'none', opacity: 1 },
      ], { duration: 520, easing: 'cubic-bezier(.2,.9,.25,1.05)' });
    }
  } else if (!reducedMotion()) {
    box.classList.add('anim-pop');
  }
  if (c.dailyDouble && c.stage === 'wager' && live) ddSplash(layer);
}

function ddSplash(layer) {
  const s = document.createElement('div');
  s.className = 'hb-dd-splash';
  s.innerHTML = `<div class="hb-dd-burst">${ICON.star}</div><div class="hb-dd-word">Daily<br>double!</div>`;
  layer.appendChild(s);
  sfx.reveal();
  setTimeout(() => { s.classList.add('is-out'); setTimeout(() => s.remove(), 450); }, 2100);
  s.addEventListener('click', () => s.remove());
}

function buildQuestion(v, c) {
  const k = ui.card;
  if (k.qBuilt) return;
  k.qBuilt = true;
  const qarea = k.slot('qarea');
  qarea.classList.remove('hidden');
  const q = k.slot('q');
  const animate = k.live || (k.ddJustShown === true);
  const hasText = !!richToText(c.question);
  const chars = hasText ? typewriterize(q, c.question) : [];
  if (!hasText) k.slot('qouter').classList.add('is-empty');
  // media
  if (c.media && c.media.url) {
    const autoplay = animate && c.media.kind !== 'image';
    const node = mediaNodeFor(c.media, autoplay);
    if (node) {
      k.media = node;
      k.slot('media').appendChild(node);
      k.slot('media').classList.add('has-media', 'is-' + c.media.kind);
      if (c.media.kind !== 'image' && node.replayMedia) { k.slot('media').appendChild(replayToolsHtml(node)); k.slot('media').classList.add('has-replay'); }
      if (node.tagName === 'IMG') node.addEventListener('load', scheduleFit);
      if (node.tagName === 'VIDEO') node.addEventListener('loadedmetadata', scheduleFit);
    }
  }
  // choices
  const choices = (c.type === 'choice' && Array.isArray(c.choices)) ? c.choices : [];
  const ol = k.slot('choices');
  if (choices.length) {
    ol.innerHTML = choices.map((ch, i) => `<li class="hb-choice" style="--i:${i}" data-choice="${i}"><span class="hb-choice-letter">${'ABCD'[i] || i + 1}</span><span class="hb-choice-text">${escapeHtml(ch)}</span></li>`).join('');
    ol.classList.remove('hidden');
    ol.classList.toggle('is-waiting', animate);
  }
  ui.fit = { owner: 'card', outer: k.slot('qouter'), inner: q, min: 16, maxCap: 104, vwDiv: 17, vhDiv: 8.5 };
  startTypewriter(chars, animate, () => { ol.classList.remove('is-waiting'); });
  if (ui.tw) ui.tw.owner = 'card';
  scheduleFit();
  setTimeout(scheduleFit, 300);
}

function updateCard(v, c, pc) {
  const k = ui.card;
  if (!k) return;
  const box = k.box;
  const slot = k.slot;
  box.dataset.stage = c.stage;
  box.classList.toggle('is-revealed', !!c.revealed);
  box.classList.toggle('is-closed', c.stage === 'closed');
  box.classList.toggle('is-answering', c.stage === 'answering');

  // header value
  const valHtml = c.dailyDouble
    ? `<span class="badge badge-dd">Daily double</span>${c.wager !== null && c.wager !== undefined ? `<span class="points">${formatPoints(c.wager)}</span>` : ''}`
    : `<span class="points">${formatPoints(c.value)}</span>`;
  if (k.sigs.value !== valHtml) { k.sigs.value = valHtml; slot('value').innerHTML = valHtml; }

  // daily double wager panel
  const ddPanel = slot('dd');
  if (c.dailyDouble && c.stage === 'wager') { ddPanel.classList.remove('hidden'); renderDDPanel(v, c); }
  else ddPanel.classList.add('hidden');

  // question
  if (c.stage !== 'wager') {
    if (!k.qBuilt) {
      if (pc && pc.stage === 'wager') k.ddJustShown = true;
      buildQuestion(v, c);
    }
  }

  // pause media while a team answers, resume if they were wrong
  if (k.media) {
    if (c.stage === 'answering' && (!pc || pc.stage !== 'answering')) k.mediaPaused = pauseForBuzz(k.media);
    else if (c.stage === 'question' && pc && pc.stage === 'answering' && k.mediaPaused) { k.mediaPaused = false; resumeAfterBuzz(k.media); }
  }

  // reveal
  const ans = slot('answer');
  if (c.revealed) {
    finishTypewriter();
    const aSig = JSON.stringify([c.answer, c.answerImage, c.correctChoice]);
    if (k.sigs.answer !== aSig) {
      k.sigs.answer = aSig;
      const hasAnswer = !!richToText(c.answer);
      const choiceTxt = (c.type === 'choice' && c.correctChoice !== null && c.choices && c.choices[c.correctChoice] !== undefined)
        ? `<span class="hb-answer-choice">${'ABCD'[c.correctChoice]}</span>` : '';
      ans.innerHTML = `<div class="hb-answer-label">Answer</div>
        <div class="hb-answer-body">${choiceTxt}<span class="hb-answer-text">${hasAnswer ? sanitizeRich(c.answer) : (choiceTxt ? escapeHtml(c.choices[c.correctChoice]) : '<span class="muted">No answer was written for this card</span>')}</span></div>
        ${c.answerImage ? `<img class="hb-answer-img" src="${escapeHtml(c.answerImage)}" alt="">` : ''}`;
      const img = ans.querySelector('img');
      if (img) img.addEventListener('load', scheduleFit);
      ans.classList.remove('hidden');
      restartAnim(ans, 'hb-answer-in');
      slot('choices').querySelectorAll('.hb-choice').forEach((li) => {
        const i = +li.dataset.choice;
        li.classList.toggle('is-correct', i === c.correctChoice);
        li.classList.toggle('is-dim', i !== c.correctChoice);
      });
      scheduleFit();
    }
  } else if (!ans.classList.contains('hidden')) {
    ans.classList.add('hidden'); k.sigs.answer = '';
  }

  // stamp (time's up etc.)
  const stamp = slot('stamp');
  let stampText = '';
  if (c.stage === 'closed') stampText = c.closedReason === 'timeup' ? "Time's up!" : c.closedReason === 'allwrong' ? 'Nobody got it' : 'Not quite!';
  if (k.sigs.stamp !== stampText) {
    k.sigs.stamp = stampText;
    stamp.textContent = stampText;
    stamp.classList.toggle('hidden', !stampText);
    if (stampText) restartAnim(stamp, 'hb-stamp-in');
  }

  // peek drawer
  const peek = slot('peek');
  if (c.peek && !c.revealed) {
    const pSig = JSON.stringify([c.answer, c.answerImage, c.correctChoice]);
    if (k.sigs.peek !== pSig) {
      k.sigs.peek = pSig;
      const choice = c.type === 'choice' && c.choices && c.choices[c.correctChoice] !== undefined ? `<b>${'ABCD'[c.correctChoice]}.</b> ${escapeHtml(c.choices[c.correctChoice])}` : '';
      peek.innerHTML = `<div class="hb-peek-label">Answer (just for you - hide it before you share your screen)</div>
        <div class="hb-peek-body">${richToText(c.answer) ? sanitizeRich(c.answer) : (choice || '<span class="muted">No answer was written for this card</span>')}${choice && richToText(c.answer) ? `<div class="small mt-1">${choice}</div>` : ''}</div>
        ${c.answerImage ? `<img class="hb-peek-img" src="${escapeHtml(c.answerImage)}" alt="">` : ''}`;
    }
    peek.classList.remove('hidden');
  } else peek.classList.add('hidden');

  renderCardMid(v, c);
  renderJudgeRow(v, c);
  renderCardActions(v, c);

  // effects
  if (pc) {
    if (c.results.length > pc.results.length) {
      const r = c.results[c.results.length - 1];
      if (r.correct) confetti(box, { count: 140, duration: 2600 });
      else restartAnim(box, 'anim-shake');
    }
  }
  scheduleFit();
}

function renderDDPanel(v, c) {
  const k = ui.card;
  const panel = k.slot('dd');
  const team = teamById(v, c.ddTeamId);
  const manual = v.mode === 'manual';
  if (!panel.firstElementChild) {
    panel.innerHTML = `
      <div class="hb-dd-kicker">Daily double</div>
      <div class="hb-dd-team" data-dd="team"></div>
      <div class="hb-dd-range" data-dd="range"></div>
      <div class="hb-dd-status" data-dd="status"></div>
      <form class="hb-dd-form" data-form="ddWager" autocomplete="off">
        <input class="input hb-dd-input" type="number" inputmode="numeric" step="1" min="0" name="amount" aria-label="Wager">
        <button type="submit" class="btn btn-secondary">Set wager</button>
      </form>
      <button type="button" class="btn btn-primary btn-lg hb-dd-show" data-act="showQuestion">Show the question ${kbd('Enter')}</button>`;
  }
  const sel = (n) => panel.querySelector(`[data-dd="${n}"]`);
  const teamSig = JSON.stringify([c.ddTeamId, v.teams.map((t) => [t.id, t.name, t.avatarUrl])]);
  if (k.sigs.ddTeam !== teamSig && !(document.activeElement && document.activeElement.classList.contains('hb-dd-select'))) {
    k.sigs.ddTeam = teamSig;
    sel('team').innerHTML = v.teams.length
      ? `${team ? teamAvatarHtml(team, 84) : ''}
         <div class="hb-dd-team-text">
           <div class="hb-dd-team-name">${team ? escapeHtml(team.name) : 'Choose a team'}</div>
           <label class="hb-dd-change"><span class="small muted">Playing this one:</span>
             <select class="select hb-dd-select" data-change="ddTeam" aria-label="Team playing the daily double">
               ${team ? '' : '<option value="" selected>Choose a team</option>'}
               ${v.teams.map((t) => `<option value="${escapeHtml(t.id)}"${t.id === c.ddTeamId ? ' selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}
             </select></label>
         </div>`
      : '<div class="hb-dd-team-text"><div class="hb-dd-team-name">No teams yet</div><div class="small muted">Show the question just for fun - no points this time.</div></div>';
  }
  const hasTeam = !!team;
  sel('range').innerHTML = hasTeam ? `Wager from <b class="points">${formatPoints(c.wagerMin)}</b> to <b class="points">${formatPoints(c.wagerMax)}</b>` : '';
  const wagerSet = c.wager !== null && c.wager !== undefined;
  const status = !hasTeam ? ''
    : wagerSet ? `<span class="hb-locked">${ICON.check} Wager locked in: <b class="points">${formatPoints(c.wager)}</b></span>`
      : (manual || team.kind !== 'phone')
        ? `Ask ${escapeHtml(team.name)} for their wager and type it in.`
        : `<span class="hb-wait">Waiting for ${escapeHtml(team.name)} to wager on their phone<span class="hb-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>`;
  if (k.sigs.ddStatus !== status) { k.sigs.ddStatus = status; sel('status').innerHTML = status; }
  const form = panel.querySelector('.hb-dd-form');
  form.classList.toggle('hidden', !hasTeam);
  const input = form.querySelector('input');
  if (document.activeElement !== input) {
    input.placeholder = hasTeam ? `${c.wagerMin} - ${c.wagerMax}` : '';
    if (hasTeam && (manual || team.kind !== 'phone') && !wagerSet && !k.ddFocused) { k.ddFocused = true; setTimeout(() => input.focus(), 2300); }
  }
  panel.querySelector('.hb-dd-show').disabled = hasTeam && !wagerSet;
}

function renderCardMid(v, c) {
  const k = ui.card;
  const mid = k.slot('mid');
  let html = '', sig;
  const manual = v.mode === 'manual';
  if (c.dailyDouble) {
    const t = teamById(v, c.ddTeamId);
    const judged = c.results.length > 0;
    if (c.stage === 'wager') html = '';
    else if (!judged && t && (c.stage === 'question' || c.stage === 'closed')) {
      html = `<div class="hb-buzzer is-dd">
        ${teamAvatarHtml(t, 64)}
        <div class="hb-buzzer-text"><div class="hb-buzzer-name truncate">${escapeHtml(t.name)}</div><div class="hb-buzzer-sub">wagered <b class="points">${formatPoints(c.wager || 0)}</b></div></div>
        <div class="hb-judge-btns">
          <button type="button" class="btn btn-success btn-lg" data-act="correct">${ICON.check} Correct ${kbd('C')}</button>
          <button type="button" class="btn btn-secondary btn-lg" data-act="wrong">${ICON.cross} Wrong ${kbd('W')}</button>
        </div></div>`;
    } else html = resultLine(v, c);
    sig = 'dd' + html;
  } else if (c.stage === 'answering') {
    const t = teamById(v, c.activeTeamId);
    html = `<div class="hb-buzzer">
      ${t ? teamAvatarHtml(t, 64) : ''}
      <div class="hb-buzzer-text"><div class="hb-buzzer-name truncate">${escapeHtml(t ? t.name : 'A team')}</div><div class="hb-buzzer-sub">buzzed in first!</div></div>
      <div class="hb-judge-btns">
        <button type="button" class="btn btn-success btn-lg" data-act="correct">${ICON.check} Correct ${kbd('C')}</button>
        <button type="button" class="btn btn-secondary btn-lg" data-act="wrong">${ICON.cross} Wrong ${kbd('W')}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="clearBuzz" title="Cancel this buzz without scoring">Cancel buzz</button>
      </div></div>`;
    sig = 'ans' + c.activeTeamId + (t && t.avatarUrl);
  } else if (c.stage === 'question') {
    if (manual) html = `<div class="hb-mid-note">${v.teams.length ? 'Who answered? Tick or cross their team.' : 'No teams yet - add teams from the teams menu.'}</div>`;
    else {
      const locked = c.lockedOut.map((id) => teamById(v, id)).filter(Boolean);
      html = `<div class="hb-mid-note"><span class="hb-buzz-open">${v.teams.length ? 'Buzzers are open!' : 'No teams have joined yet'}</span>
        ${locked.length ? `<span class="hb-tried">Already tried: ${locked.map((t) => teamAvatarHtml(t, 28)).join('')}</span>` : ''}
        ${v.teams.length ? `<button type="button" class="btn btn-ghost btn-sm" data-act="manualToggle">${ui.manualJudgeOpen ? 'Hide team list' : 'Score a team by hand'}</button>` : ''}</div>`;
    }
    sig = html;
  } else if (c.stage === 'closed') {
    const reason = c.closedReason === 'timeup' ? "Time's up! Reveal the answer, or add time to keep going." : 'Nobody got this one. Reveal the answer when you\'re ready.';
    html = `<div class="hb-mid-note">${reason}${!manual && v.teams.length && c.closedReason === 'timeup' ? ` <button type="button" class="btn btn-ghost btn-sm" data-act="manualToggle">${ui.manualJudgeOpen ? 'Hide team list' : 'Score a team by hand'}</button>` : ''}</div>`;
    sig = html;
  } else {
    html = resultLine(v, c);
    sig = html;
  }
  if (k.sigs.mid !== sig) {
    k.sigs.mid = sig;
    mid.innerHTML = html;
    const b = mid.querySelector('.hb-buzzer');
    if (b) restartAnim(b, 'hb-slide-in');
  }
}

function resultLine(v, c) {
  const win = c.results.find((r) => r.correct);
  if (win) {
    const t = teamById(v, win.teamId);
    return `<div class="hb-result is-good">${t ? teamAvatarHtml(t, 48) : ''}<span><b>${escapeHtml(t ? t.name : 'A team')}</b> got it! <span class="points">+${formatPoints(win.delta)}</span></span></div>`;
  }
  if (c.dailyDouble && c.results.length) {
    const r = c.results[0];
    const t = teamById(v, r.teamId);
    return `<div class="hb-result is-bad"><span>${escapeHtml(t ? t.name : 'The team')} loses <span class="points">${formatPoints(Math.abs(r.delta))}</span></span></div>`;
  }
  if (c.revealed) return '<div class="hb-result"><span>Here\'s the answer.</span></div>';
  return '';
}

function renderJudgeRow(v, c) {
  const k = ui.card;
  const row = k.slot('judge');
  const manual = v.mode === 'manual';
  const show = !c.dailyDouble && (c.stage === 'question' || c.stage === 'closed') && v.teams.length > 0
    && (manual || ui.manualJudgeOpen) && c.closedReason !== 'allwrong';
  const sig = show ? JSON.stringify([v.teams.map((t) => [t.id, t.name, t.avatarUrl]), c.lockedOut]) : '';
  if (k.sigs.judge === sig) return;
  k.sigs.judge = sig;
  row.classList.toggle('hidden', !show);
  if (!show) { row.innerHTML = ''; return; }
  row.innerHTML = v.teams.map((t) => {
    const locked = c.lockedOut.includes(t.id);
    return `<div class="chip hb-jchip${locked ? ' chip-wrong' : ''}">
      ${teamAvatarHtml(t, 30)}<span class="truncate hb-jchip-name">${escapeHtml(t.name)}</span>
      ${locked ? '<span class="small">tried</span>' : `
      <button type="button" class="hb-j hb-j-ok" data-act="correct" data-team="${escapeHtml(t.id)}" title="${escapeHtml(t.name)} is correct" aria-label="${escapeHtml(t.name)} is correct">${ICON.check}</button>
      <button type="button" class="hb-j hb-j-no" data-act="wrong" data-team="${escapeHtml(t.id)}" title="${escapeHtml(t.name)} is wrong" aria-label="${escapeHtml(t.name)} is wrong">${ICON.cross}</button>`}
    </div>`;
  }).join('');
}

function renderCardActions(v, c) {
  const k = ui.card;
  const el = k.slot('actions');
  const finished = c.revealed;
  const html = finished
    ? `<button type="button" class="btn btn-primary btn-lg" data-act="close">Back to the board ${kbd('Esc')}</button>`
    : `${c.stage === 'wager' ? '' : `<button type="button" class="btn btn-ghost${c.peek ? ' is-on' : ''}" data-act="peek" aria-pressed="${!!c.peek}" title="Show the answer only on this screen (V)">${c.peek ? 'Hide answer' : 'View answer'}</button>`}
       <button type="button" class="btn ${c.stage === 'closed' ? 'btn-primary' : 'btn-ghost'}" data-act="reveal" title="Show the answer to everyone (R)">Reveal answer</button>`;
  if (k.sigs.actions !== html) { k.sigs.actions = html; el.innerHTML = html; }
}

function judge(correct, teamId) {
  const c = S && S.phase === 'card' ? S.card : null;
  if (!c) return;
  const body = { correct };
  if (teamId) body.teamId = teamId;
  else if (c.dailyDouble) {
    if (!(c.stage === 'question' || c.stage === 'closed') || c.results.length) return;
  } else if (c.stage !== 'answering') return;
  act('judge', body, { lock: true });
}

function closeCard() {
  if (!S || S.phase !== 'card') return;
  act('closeCard', { markUsed: true });
}

// ------------------------------------------------------------------ final round
function teardownFinal() {
  if (!ui.final) return;
  try { if (ui.final.media && ui.final.media.stopMedia) ui.final.media.stopMedia(); } catch {}
  if (ui.fit && ui.fit.owner === 'final') ui.fit = null;
  if (ui.tw && ui.tw.owner === 'final') ui.tw = null;
  if (!ui.card) ui.clockEl = null;
  ui.final = null;
  const layer = $('finalLayer');
  layer.innerHTML = '';
  layer.classList.add('hidden');
}

function renderFinal(v, prev) {
  const layer = $('finalLayer');
  const f = v.phase === 'final' ? v.final : null;
  if (!f) { if (ui.final) teardownFinal(); layer.classList.add('hidden'); return; }
  layer.classList.remove('hidden');
  const pf = prev && prev.phase === 'final' ? prev.final : null;
  if (!ui.final) buildFinalShell(v, f);
  if (ui.final.stage !== f.stage) buildFinalStage(v, f, pf);
  updateFinal(v, f, pf);
}

function buildFinalShell(v, f) {
  const layer = $('finalLayer');
  layer.innerHTML = `
    <div class="hb-final-box">
      <div class="hb-marquee" aria-hidden="true"></div>
      <div class="hb-final-head">
        <span class="hb-final-kicker">Final round</span>
        <h2 class="hb-final-cat" data-fslot="cat"></h2>
      </div>
      <div class="hb-final-main" data-fslot="main"></div>
      <div class="hb-final-teams" data-fslot="teams"></div>
      <div class="hb-card-foot hb-final-foot">
        <div class="hb-foot-left" data-fslot="clock"></div>
        <div class="hb-foot-mid" data-fslot="note"></div>
        <div class="hb-foot-right" data-fslot="actions"></div>
      </div>
      <div class="hb-peek hidden" data-fslot="peek"></div>
    </div>`;
  const slot = (n) => layer.querySelector(`[data-fslot="${n}"]`);
  ui.final = { stage: null, slot, sigs: {}, media: null, shown: new Set(), peek: false };
}

function buildFinalStage(v, f, pf) {
  const F = ui.final;
  const slot = F.slot;
  const gf = v.game.final || {};
  if (F.media && F.media.stopMedia && f.stage !== 'question') { try { F.media.stopMedia(); } catch {} }
  if (ui.fit && ui.fit.owner === 'final') ui.fit = null;
  if (ui.tw && ui.tw.owner === 'final') ui.tw = null;
  F.stage = f.stage;
  F.sigs = {};
  const live = !!pf && pf.stage !== f.stage;
  slot('cat').textContent = f.category || gf.category || 'Final round';
  slot('cat').classList.toggle('is-big', f.stage === 'category');
  if (f.stage === 'category' && live !== false) restartAnim(slot('cat'), 'hb-flip-in');
  const main = slot('main');
  slot('clock').innerHTML = '';
  ui.clockEl = null;
  main.className = 'hb-final-main is-' + f.stage;
  if (f.stage === 'category') {
    main.innerHTML = `<p class="hb-final-lead">Here's the category for the final question.</p>
      <p class="hb-final-sub">${v.mode === 'manual' ? "Next, each team tells you a wager: anything from 0 up to their score." : 'Next, every team wagers on their phone: anything from 0 up to their score.'}</p>`;
  } else if (f.stage === 'wager') {
    main.innerHTML = `<p class="hb-final-lead">Place your wagers!</p>
      <p class="hb-final-sub">${v.mode === 'manual' ? 'Ask each team for their wager and type it in. Teams with 0 points or less wager 0.' : 'Wager on your phone - from 0 up to your score. The host can type one in too.'}</p>`;
  } else if (f.stage === 'question') {
    main.innerHTML = `<div class="hb-q-area"><div class="hb-q-outer"><div class="hb-q-text"></div></div><div class="hb-q-media"></div></div>`;
    const q = main.querySelector('.hb-q-text');
    const hasText = !!richToText(gf.question);
    const chars = hasText ? typewriterize(q, gf.question) : [];
    if (gf.media && gf.media.url) {
      const node = mediaNodeFor(gf.media, live && gf.media.kind !== 'image');
      if (node) {
        F.media = node;
        const m = main.querySelector('.hb-q-media');
        m.appendChild(node);
        m.classList.add('has-media', 'is-' + gf.media.kind);
        if (node.tagName === 'IMG') node.addEventListener('load', scheduleFit);
      }
    }
    ui.fit = { owner: 'final', outer: main.querySelector('.hb-q-outer'), inner: q, min: 16, maxCap: 96, vwDiv: 19, vhDiv: 10 };
    startTypewriter(chars, live);
    if (ui.tw) ui.tw.owner = 'final';
    slot('clock').innerHTML = clockHtml(f.timer);
    ui.clockEl = slot('clock').querySelector('.hb-clock');
    ui.lastTickSec = null;
    scheduleFit();
  } else if (f.stage === 'judging') {
    main.innerHTML = '<div class="hb-final-answer" data-fa></div>';
  } else {
    main.innerHTML = '';
  }
  if (live) restartAnim(main, 'anim-fade');
}

function updateFinal(v, f, pf) {
  const F = ui.final;
  const slot = F.slot;
  const gf = v.game.final || {};
  const manual = v.mode === 'manual';
  const parts = f.participants.map((id) => teamById(v, id)).filter(Boolean);

  // teams area
  const teamsEl = slot('teams');
  if (f.stage === 'category') {
    const sig = 'cat' + JSON.stringify(v.teams.map((t) => [t.id, t.name, t.avatarUrl, t.score]));
    if (F.sigs.teams !== sig) {
      F.sigs.teams = sig;
      teamsEl.innerHTML = v.teams.length
        ? `<div class="hb-fteams">${v.teams.map((t) => `<div class="hb-fteam">${teamAvatarHtml(t, 52)}<span class="hb-fteam-name truncate">${escapeHtml(t.name)}</span><span class="points small">${formatPoints(t.score)}</span></div>`).join('')}</div>`
        : '<p class="muted text-center">No teams are playing - you can still show the question.</p>';
    }
  } else if (f.stage === 'wager' || f.stage === 'question') {
    const structSig = f.stage + JSON.stringify(parts.map((t) => [t.id, t.name, t.avatarUrl, t.kind]));
    if (F.sigs.teamsStruct !== structSig) {
      F.sigs.teamsStruct = structSig;
      teamsEl.innerHTML = parts.length ? `<div class="hb-fteams">${parts.map((t) => `
        <div class="hb-fteam" data-fteam="${escapeHtml(t.id)}">
          ${teamAvatarHtml(t, 52)}
          <span class="hb-fteam-name truncate">${escapeHtml(t.name)}</span>
          <span class="hb-fteam-status" data-fstatus></span>
          ${f.stage === 'wager' ? `<form class="hb-fwager" data-form="finalWager" data-team="${escapeHtml(t.id)}" autocomplete="off">
            <input class="input" type="number" inputmode="numeric" min="0" step="1" name="amount" aria-label="Wager for ${escapeHtml(t.name)}">
            <button type="submit" class="btn btn-sm">Set</button></form>` : ''}
        </div>`).join('')}</div>` : '<p class="muted text-center">No teams are in the final round.</p>';
    }
    for (const t of parts) {
      const tile = teamsEl.querySelector(`[data-fteam="${CSS.escape(t.id)}"]`);
      if (!tile) continue;
      const st = tile.querySelector('[data-fstatus]');
      if (f.stage === 'wager') {
        const done = f.wagerSubmitted.includes(t.id);
        tile.classList.toggle('is-done', done);
        const txt = done ? `${ICON.check} Locked in` : (manual || t.kind !== 'phone' ? 'Needs a wager' : 'Thinking...');
        if (st.innerHTML !== txt) st.innerHTML = txt;
        const input = tile.querySelector('input');
        if (input && document.activeElement !== input) { input.max = String(f.maxWagers[t.id] || 0); input.placeholder = `0 - ${f.maxWagers[t.id] || 0}`; }
      } else {
        const done = f.answerSubmitted.includes(t.id);
        tile.classList.toggle('is-done', done);
        const txt = manual || t.kind !== 'phone' ? 'Writing it down' : (done ? `${ICON.check} Answer in` : 'Writing...');
        if (st.innerHTML !== txt) st.innerHTML = txt;
      }
    }
  } else if (f.stage === 'judging') {
    renderFinalJudging(v, f);
  }

  // judging: correct answer
  if (f.stage === 'judging') {
    const fa = slot('main').querySelector('[data-fa]');
    const sig = JSON.stringify([f.revealed, gf.answer, gf.answerImage, gf.question]);
    if (fa && F.sigs.answer !== sig) {
      F.sigs.answer = sig;
      fa.innerHTML = `<div class="hb-final-q small">${sanitizeRich(gf.question || '')}</div>` + (f.revealed
        ? `<div class="hb-answer hb-answer-in"><div class="hb-answer-label">Answer</div><div class="hb-answer-body"><span class="hb-answer-text">${richToText(gf.answer) ? sanitizeRich(gf.answer) : '<span class="muted">No answer was written</span>'}</span></div>${gf.answerImage ? `<img class="hb-answer-img" src="${escapeHtml(gf.answerImage)}" alt="">` : ''}</div>`
        : `<button type="button" class="btn btn-secondary btn-lg" data-fact="finalReveal">Reveal the answer</button>`);
    }
  }

  // clock
  if (f.stage === 'question' && ui.clockEl) updateClock(ui.clockEl, f.timer, true);

  // note + actions
  let note = '', actions = '';
  if (f.stage === 'category') {
    actions = `<button type="button" class="btn btn-primary btn-lg" data-fact="finalNext">Open wagers ${kbd('Enter')}</button>`;
  } else if (f.stage === 'wager') {
    const missing = parts.filter((t) => !f.wagerSubmitted.includes(t.id)).length;
    note = parts.length ? (missing ? `${plural(parts.length - missing, 'wager', 'wagers')} in, ${missing} to go` : 'Every wager is in!') : '';
    actions = `<button type="button" class="btn btn-primary btn-lg${missing ? '' : ' hb-glow'}" data-fact="finalNext">Show the question ${kbd('Enter')}</button>`;
  } else if (f.stage === 'question') {
    const n = f.answerSubmitted.length;
    note = manual ? 'Teams write their answers down.' : (parts.length ? `${n} of ${parts.length} answers in` : '');
    actions = `<button type="button" class="btn btn-ghost${F.peek ? ' is-on' : ''}" data-fact="peek">${F.peek ? 'Hide answer' : 'View answer'}</button>
      <button type="button" class="btn btn-primary btn-lg" data-fact="finalNext">Stop and judge ${kbd('Enter')}</button>`;
  } else if (f.stage === 'judging') {
    const left = f.judgeOrder.filter((id) => !f.judged[id]).length;
    note = f.judgeOrder.length ? (left ? `Judge each team, lowest score first. ${left} left.` : 'All teams judged!') : '';
    actions = `<button type="button" class="btn btn-primary btn-lg${left ? '' : ' hb-glow'}" data-fact="finalNext">See the results ${kbd('Enter')}</button>`;
  }
  if (F.sigs.note !== note) { F.sigs.note = note; slot('note').innerHTML = note ? `<div class="hb-mid-note">${escapeHtml(note)}</div>` : ''; }
  if (F.sigs.actions !== actions) { F.sigs.actions = actions; slot('actions').innerHTML = actions; }

  // host-only peek during the question
  const peek = slot('peek');
  if (F.peek && f.stage === 'question') {
    peek.innerHTML = `<div class="hb-peek-label">Answer (just for you)</div><div class="hb-peek-body">${richToText(gf.answer) ? sanitizeRich(gf.answer) : '<span class="muted">No answer was written</span>'}</div>`;
    peek.classList.remove('hidden');
  } else peek.classList.add('hidden');

  if (pf) {
    for (const id of Object.keys(f.judged || {})) {
      const a = f.judged[id], b = (pf.judged || {})[id];
      if (!b || a.correct !== b.correct) {
        const card = slot('teams').querySelector(`[data-jteam="${CSS.escape(id)}"]`);
        if (card) { if (a.correct) confetti(card, { count: 70, duration: 1800 }); else restartAnim(card, 'anim-shake'); }
      }
    }
  }
}

function renderFinalJudging(v, f) {
  const F = ui.final;
  const teamsEl = F.slot('teams');
  const order = f.judgeOrder.map((id) => teamById(v, id)).filter(Boolean);
  const current = order.find((t) => !f.judged[t.id]);
  const sig = JSON.stringify([order.map((t) => [t.id, t.name, t.avatarUrl, t.score]), f.judged, f.answers, f.wagers, [...F.shown], current && current.id]);
  if (F.sigs.judging === sig) return;
  F.sigs.judging = sig;
  if (!order.length) { teamsEl.innerHTML = '<p class="muted text-center">No teams to judge.</p>'; return; }
  teamsEl.innerHTML = `<div class="hb-jcards">${order.map((t) => {
    const j = f.judged[t.id];
    const shown = !!j || F.shown.has(t.id);
    const answer = (f.answers || {})[t.id];
    const wager = (f.wagers || {})[t.id];
    const cls = ['hb-jcard'];
    if (current && current.id === t.id) cls.push('is-current');
    if (j) cls.push(j.correct ? 'is-correct' : 'is-wrong');
    return `<div class="${cls.join(' ')}" data-jteam="${escapeHtml(t.id)}">
      <div class="hb-jcard-top">${teamAvatarHtml(t, 48)}<div class="grow"><div class="hb-jcard-name truncate">${escapeHtml(t.name)}</div><div class="points small">${formatPoints(t.score)}</div></div></div>
      <div class="hb-jcard-answer">${shown
        ? (answer ? `"${escapeHtml(answer)}"` : `<span class="muted">${v.mode === 'manual' || t.kind !== 'phone' ? 'Ask for their answer' : 'No answer sent'}</span>`)
        : `<button type="button" class="btn btn-ghost btn-sm" data-fact="showTeam" data-team="${escapeHtml(t.id)}">Show answer</button>`}</div>
      <div class="hb-jcard-wager">${shown ? `Wager <b class="points">${formatPoints(wager || 0)}</b>` : 'Wager hidden'}${j ? ` <span class="hb-jdelta points">${j.delta >= 0 ? '+' : ''}${formatPoints(j.delta)}</span>` : ''}</div>
      <div class="hb-jcard-btns">
        <button type="button" class="btn btn-success btn-sm${j && j.correct ? ' is-on' : ''}" data-fact="finalJudge" data-team="${escapeHtml(t.id)}" data-correct="1">${ICON.check} Correct</button>
        <button type="button" class="btn btn-secondary btn-sm${j && !j.correct ? ' is-on' : ''}" data-fact="finalJudge" data-team="${escapeHtml(t.id)}" data-correct="0">${ICON.cross} Wrong</button>
      </div>
    </div>`;
  }).join('')}</div>`;
}

async function finalNext() {
  const f = S && S.phase === 'final' ? S.final : null;
  if (!f) return;
  if (f.stage === 'wager') {
    const missing = f.participants.filter((id) => !f.wagerSubmitted.includes(id)).map((id) => nameOf(S, id));
    if (missing.length && !(await confirmDialog(`${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} no wager yet. They will wager 0.`, { title: 'Show the question?', okLabel: 'Show the question' }))) return;
  } else if (f.stage === 'question') {
    const t = f.timer;
    const left = timerRemainingMs(t);
    if (!t.unlimited && left > 0 && !(await confirmDialog('Answers close now. Ready to judge?', { title: 'Stop the clock?', okLabel: 'Start judging' }))) return;
  } else if (f.stage === 'judging') {
    const left = f.judgeOrder.filter((id) => !f.judged[id]).length;
    if (left && !(await confirmDialog(`${plural(left, 'team hasn\'t', 'teams haven\'t')} been judged yet. Their scores won't change.`, { title: 'Close the final round?', okLabel: 'See the results', danger: true }))) return;
  }
  act('finalNext');
}

// ------------------------------------------------------------------ results
function renderResults(v, prev) {
  const el = $('results');
  const show = v.phase === 'results';
  el.classList.toggle('hidden', !show);
  if (!show) { ui.resultsSig = ''; return; }
  const sig = JSON.stringify([v.leaderboard, v.teams.map((t) => [t.id, t.name, t.avatarUrl])]);
  if (sig === ui.resultsSig) return;
  ui.resultsSig = sig;
  const lb = (v.leaderboard || []).map((r) => ({ r, t: teamById(v, r.teamId) })).filter((x) => x.t);
  let headline = 'Thanks for playing!';
  const winners = lb.filter((x) => x.r.rank === 1);
  if (winners.length === 1 && lb.length > 1) headline = `${winners[0].t.name} wins!`;
  else if (winners.length > 1) headline = "It's a tie at the top!";
  else if (lb.length === 1) headline = `Well played, ${lb[0].t.name}!`;
  const podium = lb.slice(0, 3);
  const order = podium.length === 3 ? [podium[1], podium[0], podium[2]] : podium.length === 2 ? [podium[1], podium[0]] : podium;
  const place = (x) => `<div class="hb-pod rank-${Math.min(x.r.rank, 3)}" style="--d:${x.r.rank === 1 ? 0.9 : x.r.rank === 2 ? 0.5 : 0.2}s">
      <div class="hb-pod-who">${x.r.rank === 1 ? `<span class="hb-crown" aria-hidden="true">${ICON.star}</span>` : ''}${teamAvatarHtml(x.t, x.r.rank === 1 ? 110 : 84)}
        <div class="hb-pod-name truncate">${escapeHtml(x.t.name)}</div>
        <div class="hb-pod-score points">${formatPoints(x.r.score)}</div></div>
      <div class="hb-pod-block"><span class="points">${x.r.rank}</span></div>
    </div>`;
  const rest = lb.slice(3);
  el.innerHTML = `
    <div class="hb-results-inner">
      <div class="hb-results-kicker">Final scores</div>
      <h1 class="hb-results-title">${escapeHtml(headline)}</h1>
      ${lb.length ? `<div class="hb-podium">${order.map(place).join('')}</div>` : '<p class="muted text-center">No teams played this time.</p>'}
      ${rest.length ? `<ol class="hb-rest">${rest.map((x, i) => `<li style="--i:${i}"><span class="hb-rest-rank points">${x.r.rank}</span>${teamAvatarHtml(x.t, 36)}<span class="grow truncate">${escapeHtml(x.t.name)}</span><span class="points">${formatPoints(x.r.score)}</span></li>`).join('')}</ol>` : ''}
      <div class="row-wrap center mt-3">
        <button type="button" class="btn btn-primary btn-lg" data-res="again">Play again</button>
        <a class="btn btn-ghost btn-lg" href="/creator/${encodeURIComponent(gameId)}">Back to editor</a>
      </div>
    </div>`;
}

async function playAgain(btn) {
  if (!S || creating) return;
  creating = true;
  if (btn) btn.disabled = true;
  const mode = S.mode || (session && session.mode) || 'phones';
  try {
    const r = await api('/api/sessions', { method: 'POST', body: { gameId, mode } });
    const sess = { code: r.code, hostKey: r.hostKey, mode };
    if (session && session.code !== r.code) clearBackup(session.code);
    saveHostSession(gameId, sess);
    startBackup(r);
    connect(sess);
  } catch (e) {
    toast(e.message || "Couldn't start a new game", { kind: 'error' });
    if (btn) btn.disabled = false; // results are not re-rendered (same signature), so re-enable here
  } finally {
    creating = false;
  }
}

// ------------------------------------------------------------------ join overlay (latecomers)
function renderJoinOverlay(v) {
  const el = $('joinOverlay');
  const show = ui.joinOpen && v.phase !== 'lobby';
  el.classList.toggle('hidden', !show);
  if (!show) { el.dataset.sig = ''; return; }
  const sig = joinUrl() + v.mode;
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  el.innerHTML = v.mode === 'manual'
    ? `<div class="card hb-join hb-join-pop"><div class="hb-join-side"><h2>This game doesn't use phones</h2><p class="muted">Add teams from the teams menu instead.</p><button type="button" class="btn btn-primary" data-join="close">Close</button></div></div>`
    : `<div class="card hb-join hb-join-pop">
        <button type="button" class="btn btn-ghost btn-sm btn-icon hb-join-x" data-join="close" aria-label="Close">${ICON.close}</button>
        <div class="hb-qr">${qrHtml(joinUrl())}</div>
        <div class="hb-join-side">
          <div class="hb-join-label">Join at</div>
          <div class="hb-join-url">${escapeHtml(joinDisplay())}</div>
          <div class="hb-join-label mt-3">Game code</div>
          ${codeTilesHtml(v.code)}
          ${addressPickerHtml()}
          ${unreachableHtml()}
        </div>
      </div>`;
}

// ------------------------------------------------------------------ menus + team management
function menuItems() {
  if (!S) return [];
  const items = [];
  if (S.mode === 'phones' && S.phase !== 'lobby') items.push(['join', 'Show join code']);
  items.push(['teams', 'Teams and scores']);
  if (S.teams.length) items.push(['picker', 'Change who picks']);
  if (S.phase === 'board' || S.phase === 'card') items.push(['restartRound', 'Restart this round']);
  if (S.phase === 'board' && S.game.hasFinal) items.push(['final', 'Start the final round']);
  if (S.phase !== 'results') items.push(['end', 'End game']);
  items.push(['-']);
  items.push(['newGame', 'Start over with a new code']);
  items.push(['editor', 'Back to editor']);
  return items;
}
function openMenu() {
  const m = $('moreMenu');
  m.innerHTML = menuItems().map(([id, label]) => id === '-' ? '<div class="hb-menu-sep"></div>' : `<button type="button" role="menuitem" class="hb-menu-item${id === 'end' ? ' is-danger' : ''}" data-menu="${id}">${escapeHtml(label)}</button>`).join('');
  m.classList.remove('hidden');
  $('moreBtn').setAttribute('aria-expanded', 'true');
  const first = m.querySelector('button');
  if (first) first.focus();
}
function closeMenu() {
  $('moreMenu').classList.add('hidden');
  $('moreBtn').setAttribute('aria-expanded', 'false');
}
async function menuAction(id) {
  closeMenu();
  if (!S) return;
  if (id === 'join') { ui.joinOpen = true; renderJoinOverlay(S); }
  else if (id === 'teams') openTeamsModal();
  else if (id === 'picker') choosePicker();
  else if (id === 'restartRound') restartRound();
  else if (id === 'final') startFinal();
  else if (id === 'end') {
    if (await confirmDialog('The game ends now and everyone sees the final scores.', { title: 'End the game?', okLabel: 'End game', danger: true })) act('endGame');
  } else if (id === 'newGame') {
    if (await confirmDialog('This starts a fresh game with a new code. Teams will need to join again.', { title: 'Start over?', okLabel: 'Start over', danger: true })) {
      forgetSession(session && session.code);
      if (sub) sub.close();
      sub = null; S = null; session = null;
      teardownCard(); teardownFinal();
      showModeChooser();
    }
  } else if (id === 'editor') location.href = '/creator/' + encodeURIComponent(gameId);
}

async function choosePicker() {
  if (!S || !S.teams.length) return;
  const v = await openModal({
    title: 'Who picks the next tile?',
    body: 'Choose a team.',
    actions: S.teams.map((t) => ({ label: t.name + (t.id === S.pickerId ? ' (picking now)' : ''), value: t.id, kind: t.id === S.pickerId ? 'primary' : 'ghost' })),
  });
  if (v) act('setPicker', { teamId: v });
}

async function restartRound() {
  if (!S) return;
  const { ri, round } = currentRound(S);
  if (!round) return;
  const used = [];
  for (const c of round.categories) for (const k of c.cards) if (k.used) used.push(k.id);
  if (!used.length) { toast('Every tile in this round is already available'); return; }
  if (!(await confirmDialog(`All ${plural(used.length, 'played tile', 'played tiles')} in "${round.name}" go back on the board. Scores stay the same.`, { title: 'Restart this round?', okLabel: 'Restart round' }))) return;
  for (const id of used) await act('unuseCard', { cardId: id }, { quiet: true, lock: false });
  toast(`${round.name || 'Round ' + (ri + 1)} is ready to play again`, { kind: 'success' });
}

function startFinal() {
  if (!S || S.phase !== 'board') return;
  if (!allPlayableUsed(S)) {
    confirmDialog('Some tiles are still on the board. Go to the final round anyway?', { title: 'Start the final round?', okLabel: 'Start final round' })
      .then((ok) => { if (ok) act('startFinal'); });
  } else act('startFinal');
}

async function promptText({ title, label, value = '', placeholder = '', okLabel = 'Save', type = 'text', maxLength = 24 }) {
  const wrap = document.createElement('form');
  wrap.className = 'field';
  wrap.innerHTML = `<label class="field-label"></label><input class="input">`;
  wrap.querySelector('label').textContent = label;
  const input = wrap.querySelector('input');
  input.type = type; input.value = value; input.placeholder = placeholder;
  if (type === 'text') input.maxLength = maxLength;
  wrap.addEventListener('submit', (e) => { e.preventDefault(); const b = wrap.closest('.modal') && wrap.closest('.modal').querySelector('.btn-primary'); if (b) b.click(); });
  setTimeout(() => { input.focus(); input.select(); }, 30);
  const r = await openModal({ title, body: wrap, actions: [{ label: 'Cancel', value: null, kind: 'ghost' }, { label: okLabel, value: 'ok', kind: 'primary' }] });
  return r === 'ok' ? input.value : null;
}

async function addTeamByHand() {
  const name = await promptText({ title: 'Add a team', label: 'Team name', placeholder: 'e.g. The Quizzards', okLabel: 'Add team' });
  if (name && name.trim()) {
    const r = await act('addTeam', { name: name.trim() }, { lock: false });
    if (r) toast(`Added ${name.trim()}`, { kind: 'success' });
  }
}

function openTeamsModal(focusTeamId) {
  if (!S) return;
  const body = document.createElement('div');
  body.className = 'hb-tm';
  body.innerHTML = `<div class="hb-tm-rows"></div>
    <form class="hb-tm-add" data-tm="add" autocomplete="off">
      <input class="input" name="name" maxlength="24" placeholder="New team name" aria-label="New team name">
      <button type="submit" class="btn btn-primary">Add team</button>
    </form>
    <p class="small muted mt-2">Changes save right away.</p>`;
  ui.teamsModal = { body, focusTeamId };
  body.addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target;
    if (f.dataset.tm === 'add') {
      const input = f.querySelector('input');
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      input.value = '';
      input.focus();
      act('addTeam', { name }, { lock: false }).then((r) => { if (!r && !input.value) input.value = name; });
    }
  });
  body.addEventListener('change', (e) => {
    const row = e.target.closest('[data-tmrow]');
    if (!row || !S) return;
    const id = row.dataset.tmrow;
    const t = teamById(S, id);
    if (!t) return;
    if (e.target.name === 'name') {
      const n = e.target.value.trim();
      if (n && n !== t.name) act('renameTeam', { teamId: id, name: n }, { lock: false });
      else e.target.value = t.name;
    } else if (e.target.name === 'score') {
      const n = Number(e.target.value);
      if (Number.isInteger(n) && n !== t.score) act('setScore', { teamId: id, score: n }, { lock: false });
      else e.target.value = String(t.score);
    }
  });
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('[data-tmrow] input')) { e.preventDefault(); e.target.blur(); }
  });
  body.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tmact]');
    if (!b || !S) return;
    const row = b.closest('[data-tmrow]');
    const id = row && row.dataset.tmrow;
    const t = teamById(S, id);
    if (!t) return;
    const step = (currentRound(S).round || {}).pointStep || 100;
    const a = b.dataset.tmact;
    if (a === 'minus') act('adjustScore', { teamId: id, delta: -step }, { lock: false });
    else if (a === 'plus') act('adjustScore', { teamId: id, delta: step }, { lock: false });
    else if (a === 'pick') act('setPicker', { teamId: id });
    else if (a === 'remove') {
      if (b.dataset.armed === '1') act('removeTeam', { teamId: id });
      else { b.dataset.armed = '1'; b.textContent = 'Remove?'; b.classList.add('btn-secondary'); setTimeout(() => { if (b.isConnected) { b.dataset.armed = ''; b.textContent = 'Remove'; b.classList.remove('btn-secondary'); } }, 3000); }
    }
  });
  refreshTeamsModal(S);
  openModal({ title: 'Teams and scores', body, actions: [{ label: 'Done', value: true, kind: 'primary' }] })
    .then(() => { ui.teamsModal = null; });
  const box = body.closest('.modal');
  if (box) box.classList.add('hb-tm-modal');
  if (focusTeamId) {
    setTimeout(() => {
      const inp = body.querySelector(`[data-tmrow="${CSS.escape(focusTeamId)}"] input[name="score"]`);
      if (inp) { inp.focus(); inp.select(); }
    }, 40);
  }
}

function refreshTeamsModal(v) {
  const tm = ui.teamsModal;
  if (!tm || !tm.body.isConnected && tm.rendered) return;
  tm.rendered = true;
  const rowsEl = tm.body.querySelector('.hb-tm-rows');
  const ranks = rankMap(v);
  if (!v.teams.length) { rowsEl.innerHTML = '<p class="muted">No teams yet. Add one below' + (v.mode === 'phones' ? ', or let players join on their phones.' : '.') + '</p>'; return; }
  const empty = rowsEl.querySelector('p');
  if (empty) empty.remove();
  const ids = v.teams.map((t) => t.id);
  rowsEl.querySelectorAll('[data-tmrow]').forEach((r) => { if (!ids.includes(r.dataset.tmrow)) r.remove(); });
  v.teams.forEach((t, i) => {
    let row = rowsEl.querySelector(`[data-tmrow="${CSS.escape(t.id)}"]`);
    if (!row) {
      row = document.createElement('div');
      row.className = 'hb-tm-row';
      row.dataset.tmrow = t.id;
      row.innerHTML = `<span data-tm-av></span>
        <input class="input hb-tm-name" name="name" maxlength="24" aria-label="Team name">
        <div class="hb-tm-score">
          <button type="button" class="btn btn-sm btn-icon" data-tmact="minus" aria-label="Take points away">−</button>
          <input class="input hb-tm-num" name="score" type="number" step="1" inputmode="numeric" aria-label="Score">
          <button type="button" class="btn btn-sm btn-icon" data-tmact="plus" aria-label="Add points">+</button>
        </div>
        <button type="button" class="btn btn-sm hb-tm-pick" data-tmact="pick">Picks</button>
        <button type="button" class="btn btn-sm btn-danger" data-tmact="remove">Remove</button>`;
      rowsEl.appendChild(row);
    }
    if (rowsEl.children[i] !== row) rowsEl.insertBefore(row, rowsEl.children[i] || null);
    const av = row.querySelector('[data-tm-av]');
    const avSig = (t.avatarUrl || '') + t.name + (t.kind === 'phone' && !t.connected ? 'off' : '');
    if (av.dataset.sig !== avSig) { av.dataset.sig = avSig; av.innerHTML = teamAvatarHtml(t, 36); av.title = t.kind === 'phone' ? (t.connected ? 'Phone connected' : 'Phone disconnected') : 'Added by the host'; av.classList.toggle('is-offline', t.kind === 'phone' && !t.connected); }
    const nameIn = row.querySelector('[name="name"]');
    if (document.activeElement !== nameIn) nameIn.value = t.name;
    const scoreIn = row.querySelector('[name="score"]');
    if (document.activeElement !== scoreIn) scoreIn.value = String(t.score);
    const pick = row.querySelector('[data-tmact="pick"]');
    const isPick = t.id === v.pickerId;
    pick.classList.toggle('btn-primary', isPick);
    pick.textContent = isPick ? 'Picks next' : 'Let them pick';
    pick.title = ranks[t.id] ? 'Rank #' + ranks[t.id] : '';
  });
}

// ------------------------------------------------------------------ layout helpers
function measureBars() {
  const app = $('app');
  const top = $('topbar').offsetHeight || 0;
  const sc = $('scores');
  const bottom = sc.classList.contains('hidden') ? 0 : sc.offsetHeight || 0;
  app.style.setProperty('--top-h', top + 'px');
  app.style.setProperty('--bottom-h', bottom + 'px');
}

// ------------------------------------------------------------------ events
function wireStatic() {
  // setup screen buttons
  $('setupBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-setup]');
    if (b && !b.disabled && setupActions[b.dataset.setup]) setupActions[b.dataset.setup]();
  });

  $('muteBtn').addEventListener('click', () => {
    const m = !sfx.muted;
    sfx.setMuted(m);
    if (S) renderTop(S);
    if (session && S) act('setMuted', { muted: m }, { quiet: true, lock: false });
    else $('muteBtn').innerHTML = m ? ICON.muted : ICON.sound;
  });
  sfx.onMuteChange(() => { $('muteBtn').innerHTML = sfx.muted ? ICON.muted : ICON.sound; });
  $('fullBtn').addEventListener('click', () => toggleFullscreen());
  $('playersBtn').addEventListener('click', () => openTeamsModal());
  $('moreBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if ($('moreMenu').classList.contains('hidden')) openMenu(); else closeMenu();
  });
  $('moreMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-menu]');
    if (b) menuAction(b.dataset.menu);
  });
  document.addEventListener('click', (e) => {
    if (!$('moreMenu').classList.contains('hidden') && !e.target.closest('.hb-more-wrap')) closeMenu();
  });

  // top bar: round tabs + board actions
  $('roundTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-round]');
    if (b && S && +b.dataset.round !== S.roundIndex) act('setRound', { roundIndex: +b.dataset.round }, { lock: false });
  });
  $('boardActions').addEventListener('click', (e) => {
    const b = e.target.closest('[data-top]');
    if (!b || !S) return;
    if (b.dataset.top === 'nextRound') act('setRound', { roundIndex: currentRound(S).ri + 1 });
    else if (b.dataset.top === 'final') startFinal();
    else if (b.dataset.top === 'finish') act('endGame');
  });

  // board
  $('board').addEventListener('click', (e) => {
    if (!S) return;
    const u = e.target.closest('[data-undo]');
    if (u) {
      e.stopPropagation();
      act('unuseCard', { cardId: u.dataset.undo }, { lock: false }).then((r) => { if (r) toast('That tile is back on the board'); });
      return;
    }
    const t = e.target.closest('button.hb-live');
    if (!t || S.phase !== 'board') return;
    const key = `${t.dataset.ri}:${t.dataset.ci}:${t.dataset.rw}`;
    ui.tileRects = { [key]: t.getBoundingClientRect() };
    t.classList.add('is-picked');
    act('openCard', { roundIndex: +t.dataset.ri, categoryIndex: +t.dataset.ci, rowIndex: +t.dataset.rw });
  });

  // scores strip
  $('scores').addEventListener('click', (e) => {
    const b = e.target.closest('[data-team]');
    if (b) openTeamsModal(b.dataset.team);
  });

  // lobby
  $('lobby').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-lobby]');
    if (!b || !S) return;
    const a = b.dataset.lobby;
    if (a === 'start') act('start');
    else if (a === 'addByHand') addTeamByHand();
    else if (a === 'remove') {
      const t = teamById(S, b.dataset.team);
      if (t && await confirmDialog(`${t.name} will be removed from the game.`, { title: 'Remove this team?', okLabel: 'Remove', danger: true })) act('removeTeam', { teamId: t.id });
    }
  });
  document.addEventListener('submit', (e) => {
    const f = e.target.closest('[data-form]');
    if (!f) return;
    e.preventDefault();
    const kind = f.dataset.form;
    const input = f.querySelector('input');
    if (kind === 'addTeam') {
      const name = input.value.trim();
      if (!name) { input.focus(); return; }
      input.value = '';
      input.focus();
      act('addTeam', { name }, { lock: false }).then((r) => { if (!r && !input.value) input.value = name; });
    } else if (kind === 'ddWager') {
      const n = Number(input.value);
      if (input.value.trim() === '' || !Number.isInteger(n) || n < 0) { toast('Type a whole number', { kind: 'error' }); input.focus(); return; }
      const c = S && S.card;
      if (c && c.wagerMax !== null && (n < c.wagerMin || n > c.wagerMax)) toast(`That's outside ${c.wagerMin} - ${c.wagerMax}, but you're the host`, { ms: 2600 });
      act('setWager', { amount: n }).then((r) => { if (r) { input.value = ''; input.blur(); } });
    } else if (kind === 'finalWager') {
      const n = Number(input.value);
      if (input.value.trim() === '' || !Number.isInteger(n) || n < 0) { toast('Type a whole number', { kind: 'error' }); input.focus(); return; }
      act('setWager', { teamId: f.dataset.team, amount: n }).then((r) => { if (r) { input.value = ''; input.blur(); } });
    }
  });
  document.addEventListener('change', (e) => {
    const s = e.target.closest('[data-change]');
    if (!s) return;
    if (s.dataset.change === 'joinBase') {
      try { localStorage.setItem(JOIN_BASE_KEY, s.value); } catch {}
      ui.qrSig = '';
      $('joinOverlay').dataset.sig = '';
      if (S) { renderLobby(S, S); renderJoinOverlay(S); }
    } else if (s.dataset.change === 'ddTeam' && s.value) {
      act('setDailyDoubleTeam', { teamId: s.value }).then(() => s.blur());
    }
  });

  // intro
  $('intro').addEventListener('click', (e) => {
    const b = e.target.closest('[data-intro]');
    if (!b) return;
    if (b.dataset.intro === 'skip') act('skipIntro');
    else introNext();
  });

  // card
  $('cardLayer').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || b.disabled) {
      if (e.target.closest('.hb-q-outer')) finishTypewriter();
      return;
    }
    const a = b.dataset.act;
    if (a === 'close') closeCard();
    else if (a === 'peek') act('peek');
    else if (a === 'reveal') act('reveal');
    else if (a === 'correct') judge(true, b.dataset.team);
    else if (a === 'wrong') judge(false, b.dataset.team);
    else if (a === 'clearBuzz') act('clearBuzz');
    else if (a === 'timerToggle') toggleTimer();
    else if (a === 'timerAdd') addTime(+b.dataset.sec);
    else if (a === 'showQuestion') act('showQuestion');
    else if (a === 'manualToggle') { ui.manualJudgeOpen = !ui.manualJudgeOpen; if (S) renderCard(S, S); }
  });

  // final
  $('finalLayer').addEventListener('click', (e) => {
    const b = e.target.closest('[data-fact], [data-act]');
    if (!b || b.disabled) { if (e.target.closest('.hb-q-outer')) finishTypewriter(); return; }
    if (b.dataset.act === 'timerToggle') return toggleTimer();
    if (b.dataset.act === 'timerAdd') return addTime(+b.dataset.sec);
    const a = b.dataset.fact;
    if (a === 'finalNext') finalNext();
    else if (a === 'finalReveal') act('finalReveal');
    else if (a === 'finalJudge') act('finalJudge', { teamId: b.dataset.team, correct: b.dataset.correct === '1' });
    else if (a === 'showTeam' && ui.final) { ui.final.shown.add(b.dataset.team); renderFinal(S, S); sfx.tick(); }
    else if (a === 'peek' && ui.final) { ui.final.peek = !ui.final.peek; ui.final.sigs.actions = ''; renderFinal(S, S); }
  });

  // results
  $('results').addEventListener('click', (e) => {
    const b = e.target.closest('[data-res]');
    if (b && b.dataset.res === 'again' && !b.disabled) playAgain(b);
  });

  // join overlay
  $('joinOverlay').addEventListener('click', (e) => {
    if (e.target.closest('[data-join="close"]') || e.target === $('joinOverlay')) { ui.joinOpen = false; if (S) renderJoinOverlay(S); }
  });

  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', () => { scheduleFit(); measureBars(); });
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(() => measureBars());
    ro.observe($('topbar'));
    ro.observe($('scores'));
  }
  document.addEventListener('fullscreenchange', () => setTimeout(() => { scheduleFit(); measureBars(); }, 60));
}

function onKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (modalOpen()) return;
  const key = e.key;
  // setup screen shortcuts
  if (!$('setup').classList.contains('hidden')) {
    if (isTyping(e)) return;
    if (key === '1' && setupActions.phones) { e.preventDefault(); setupActions.phones(); }
    else if (key === '2' && setupActions.manual) { e.preventDefault(); setupActions.manual(); }
    return;
  }
  if (!S) return;
  if (!$('moreMenu').classList.contains('hidden')) {
    if (key === 'Escape') { e.preventDefault(); closeMenu(); $('moreBtn').focus(); }
    return;
  }
  if (ui.joinOpen && key === 'Escape') { e.preventDefault(); ui.joinOpen = false; renderJoinOverlay(S); return; }
  if (isTyping(e)) {
    if (key === 'Escape') e.target.blur();
    return;
  }
  const k = key.length === 1 ? key.toLowerCase() : key;
  if (k === 'm') { e.preventDefault(); $('muteBtn').click(); return; }
  if (k === 'f') { e.preventDefault(); toggleFullscreen(); return; }
  const onButton = e.target && e.target.tagName === 'BUTTON';

  if (S.phase === 'intro') {
    if (key === 'ArrowRight' || key === 'Enter' || key === ' ' || key === 'PageDown') { e.preventDefault(); introNext(); }
    else if (key === 'Escape' || k === 's') { e.preventDefault(); act('skipIntro'); }
    return;
  }
  if (S.phase === 'board') {
    if (key === 'ArrowLeft') { e.preventDefault(); moveTileFocus(-1, 0); }
    else if (key === 'ArrowRight') { e.preventDefault(); moveTileFocus(1, 0); }
    else if (key === 'ArrowUp') { e.preventDefault(); moveTileFocus(0, -1); }
    else if (key === 'ArrowDown') { e.preventDefault(); moveTileFocus(0, 1); }
    else if (key === '[' || key === ']') {
      const { ri, rounds } = currentRound(S);
      const n = ri + (key === ']' ? 1 : -1);
      if (n >= 0 && n < rounds.length) act('setRound', { roundIndex: n }, { lock: false });
    }
    return;
  }
  if (S.phase === 'card' && S.card) {
    const c = S.card;
    if (key === 'Escape') { e.preventDefault(); closeCard(); }
    else if (k === 'c') { e.preventDefault(); judge(true); }
    else if (k === 'w') { e.preventDefault(); judge(false); }
    else if (k === 'r') { e.preventDefault(); if (!c.revealed) act('reveal'); }
    else if (k === 'v') { e.preventDefault(); if (c.stage !== 'wager' && !c.revealed) act('peek'); }
    else if (key === ' ' && !onButton) { e.preventDefault(); if (ui.tw && !ui.tw.done) finishTypewriter(); else toggleTimer(); }
    else if (key === '+' || key === '=') { e.preventDefault(); addTime(10); }
    else if (key === '-' || key === '_') { e.preventDefault(); addTime(-10); }
    else if (key === 'Enter' && !onButton) {
      e.preventDefault();
      if (c.stage === 'wager') act('showQuestion');
      else if (c.revealed) closeCard();
    }
    return;
  }
  if (S.phase === 'final' && S.final) {
    if (key === 'Enter' && !onButton) { e.preventDefault(); finalNext(); }
    else if (key === ' ' && !onButton) { e.preventDefault(); if (ui.tw && !ui.tw.done) finishTypewriter(); else toggleTimer(); }
    else if (key === '+' || key === '=') { e.preventDefault(); addTime(10); }
    else if (key === '-' || key === '_') { e.preventDefault(); addTime(-10); }
  }
}

boot().catch((e) => {
  console.error(e);
  setupError('Something went wrong', e && e.message ? e.message : 'Please refresh the page.');
});

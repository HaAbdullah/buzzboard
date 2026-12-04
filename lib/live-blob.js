'use strict';
// Live sessions for blob mode (Vercel functions + Blob, no database for live state).
// Same interface as lib/live-local.js, plus restore() / ping() / snapshot(), and every session call
// takes the client's epoch so a superseded instance can step down.
//
// HOST-AUTHORITY protocol (PROTOCOL.md section 5, "Blob mode"):
//   - A session lives in ONE instance's memory. The host's browser keeps a signed snapshot of it (sent with
//     every host "state" event) and is the durable backup.
//   - The instance that currently holds an open HOST stream for a session is "attached": it is the only one
//     that applies mutations and serves phone streams / GET /api/sessions/:code. Every other instance answers
//     503 { error: "Reconnecting…", retry: true } (event streams: one "retry" event, then the stream ends).
//   - A host stream that reaches an instance without the session (or with an older copy) gets one
//     "need-snapshot" event; the host POSTs /restore with its snapshot and reconnects.
//   - rev counts mutations; epoch counts host attachments. Clients send the highest epoch they have seen;
//     an attached instance that sees a higher epoch knows another instance took over and steps down.
//     The host page pings every 3 s (routed anywhere), so a stale instance hears about it within seconds,
//     and sends a burst of pings at once whenever its epoch goes up (it attached somewhere new).
//   - Authority is a lease: an attached instance that has not had proof from the host for leaseMs answers
//     "retry" to every change until the host proves itself again. Proof = a ping carrying this attachment's
//     id (aid), a host action carrying the host key and this aid, or a new attach. Halfway through the lease
//     it already asks its host streams for proof ("prove" event; the host page answers with a burst of
//     pings), so a host whose timers are throttled (background tab) keeps the lease. While the lease is out
//     the phone streams stay open (a host laptop that sleeps must not send every phone away); new phone
//     streams get "retry" with { away: true } so they keep polling every 1-2 s. The open phone streams get
//     "away" { away: true } (and { away: false } once the host is back); their pages then ask GET
//     /api/sessions/:code every ~5 s and move when another instance answers with a higher epoch (a split brain
//     where the host's pings never reach this instance). Only after awayLimitMs more
//     does the instance give up the game (every stream gets "bye"). A host stream that died without the
//     server noticing can then never keep a second authority applying changes for long (split brain after
//     an unclean disconnect).
//   - A host action whose aid names another attachment than ours is answered "retry": the host screen has
//     moved on to another attachment, so this one is stale (even at the same epoch).
//   - When the last host stream leaves, the instance stops applying changes at once and sends its phones
//     away after hostGoneGraceMs (1.5 s) unless the host comes back here first (planned 240 s stream end,
//     reload). Step-down (higher proven epoch, a newer snapshot elsewhere) sends everyone away at once.
//   - Host states carry `base` = the (epoch, rev) this attachment was built from. If the host page holds an
//     acknowledged snapshot of that same epoch with a higher rev (a change applied on the old instance while
//     the screen re-attached here), it sends it back with POST /restore { rebase: { aid } } and this
//     attachment adopts it (rev + 1), so an acknowledged change is never rolled back.
//   - An instance remembers the newest (epoch, rev) the host has proven to hold a snapshot of (pings, host
//     streams; a /restore sets it to the snapshot sent, the host's newest) and never attaches a host stream
//     while its own copy is older than that: it asks for the snapshot instead. So a stream URL reused by the
//     browser after a network error (old rev/sepoch) cannot make an old copy the authority (a rollback).
//   - Due timers are applied on demand (before every change, stream attach, status check and ping), not only
//     by the 250 ms loop, so an expired question never accepts a buzz even if the loop did not run.
//
// Snapshot (signed, HMAC-SHA256 with a key derived from BLOB_READ_WRITE_TOKEN):
//   { v: 1, code, rev, epoch, at, gameHash, state, sig }
//   state    = the full internal session except `game` and team photos: hostKey, team tokens, used tiles,
//              card/final state; running timers are stored as { running: true, remainingMs, endsAt: null }
//              and re-based to the adopting instance's clock: endsAt = now + remainingMs - (now - at),
//              so time that passed while no instance had the game still counts (instances' clocks are
//              assumed to agree within a second; the elapsed part is capped at 6 h and never negative).
//   at       = server time when the snapshot was made.
//   gameHash = sha256 of the canonical JSON of the session's game. The game travels separately (once per
//              attach, "game" event) because it never changes during a session and can be large.
//   Team photos travel separately too ("avatar" events): { teamId, v, dataUrl, sig }.
//
// Epoch tags: an epoch only fences (makes an attached instance step down) when it is proven. Views carry
// `esig` = HMAC(code, game id, epoch) next to `epoch`, and clients send it back with the epoch. Requests
// that carry the host key (host stream, /ping, /restore) are trusted without it. So someone who only knows
// the 4-digit code (or joined as a team) cannot knock the live instance over with a made-up epoch.
// Game id: `gid` = HMAC(hostKey), given to phones on /join. A phone request whose gid does not match the
// game an instance holds under that code (two games with the same code on different instances) gets
// "retry", never "your team is gone".

const crypto = require('crypto');
const S = require('./session');
const { safeEqual, SESSION_IDLE_MS } = require('./live-local');
const { STREAM_HEADERS, sseOpen, sseWrite, sseComment, sseFatal, sseBye, sseEnd } = require('./sse');

const CODE_RE = /^[0-9]{4}$/;
const RETRY = Object.freeze({ retry: true });

// Canonical JSON: sorted object keys, no whitespace. Input must be plain JSON data.
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
}
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const toInt = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0; };
// lexicographic (epoch, rev) comparison
const cmpER = (e1, r1, e2, r2) => (e1 !== e2 ? (e1 > e2 ? 1 : -1) : r1 === r2 ? 0 : r1 > r2 ? 1 : -1);

// away: this instance holds the game, the host is just not proven here right now (the page keeps polling
// every 1-2 s instead of backing off, so it is back as soon as the host is).
function sseRetry(res, away = false) {
  if (!res.headersSent) res.writeHead(200, STREAM_HEADERS);
  try { res.write('event: retry\ndata: ' + (away ? '{"away":true}' : '{}') + '\n\n'); res.end(); } catch {}
}
function sseNeedSnapshot(res, entry) {
  if (!res.headersSent) res.writeHead(200, STREAM_HEADERS);
  try {
    res.write('event: need-snapshot\ndata: ' + JSON.stringify({ haveRev: entry ? entry.rev : null, haveEpoch: entry ? entry.epoch : null }) + '\n\n');
    res.end();
  } catch {}
}

function createBlobLive({ now, joinInfo, secret, options = {} }) {
  if (!secret) throw new Error('blob live sessions need a signing secret');
  const o = Object.assign({
    tickMs: 250,
    heartbeatMs: 15000,
    streamLifetimeMs: 240000,   // planned "bye" before Vercel's 300 s limit
    unattachedGraceMs: 5000,    // phone streams of a session without host stream are closed after this
    hostGoneGraceMs: 1500,      // ...but after this when the last host stream just left (it usually comes back here)
    pingDemoteAfterMs: 5000,    // equal-epoch ghost detection waits this long after an attach
    leaseMs: 30000,             // attached without proof from the host for this long (10 pings): stop applying changes
    proveEveryMs: 2000,         // from half the lease on, ask the host streams for proof this often
    awayLimitMs: 120000,        // lease out this much longer: give the game up here (every stream gets "bye")
    forgetAfterMs: SESSION_IDLE_MS,
    foreignReplaceMs: 10 * 60 * 1000, // a restore may replace a DIFFERENT game with the same code only after it was this long without a host
  }, options);
  const snapKey = crypto.createHmac('sha256', String(secret)).update('bb-snapshot-v1').digest();
  const sign = (obj) => crypto.createHmac('sha256', snapKey).update(canon(obj)).digest('base64url');
  const sigOk = (obj, sig) => {
    if (typeof sig !== 'string') return false;
    const want = Buffer.from(sign(obj)), got = Buffer.from(sig);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  };
  const mac = (s) => crypto.createHmac('sha256', snapKey).update(s).digest('base64url');
  const gidOf = (hostKey) => mac('bb-gid-v1:' + hostKey).slice(0, 16);
  const epochTag = (code, gid, epoch) => mac('bb-epoch-v1:' + code + ':' + gid + ':' + epoch).slice(0, 22);
  function epochTagOk(entry, epoch, tag) {
    if (typeof tag !== 'string' || tag.length !== 22) return false;
    const want = Buffer.from(epochTag(entry.s.code, entry.gid, epoch)), got = Buffer.from(tag);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }

  // code -> entry { s, rev, epoch, attached, aid, attachedAt, unattachedAt, byeAt (phones are sent away then;
  //                  0 = unattachedAt + unattachedGraceMs), lastUse, gameHash, clients:Set,
  //                  provenAt (last proof the host is with us), proveSentAt, known: { epoch, rev } (newest
  //                  snapshot the host proved to hold), base: { epoch, rev } (what this attachment was built from) }
  const sessions = new Map();
  const entryFor = (code) => (CODE_RE.test(code || '') ? sessions.get(code) || null : null);
  const entryOfSession = (s) => { const e = s && sessions.get(s.code); return e && e.s === s ? e : null; };

  // ------------------------------------------------------------ snapshots
  function exportState(s, t) {
    const st = JSON.parse(JSON.stringify(s));
    delete st.game;
    for (const tm of st.teams) tm.avatar = tm.avatar ? 'stored' : null;
    for (const holder of [st.card, st.final]) {
      const tm = holder && holder.timer;
      if (tm && tm.running) { tm.remainingMs = Math.max(0, tm.endsAt - t); tm.endsAt = null; }
    }
    return st;
  }
  function importState(st, game, avatars, t, at) {
    const s = JSON.parse(JSON.stringify(st));
    s.game = JSON.parse(JSON.stringify(game));
    const elapsed = Math.min(o.forgetAfterMs, Math.max(0, t - (Number(at) || t)));
    for (const holder of [s.card, s.final]) {
      const tm = holder && holder.timer;
      if (tm && tm.running) {
        tm.remainingMs = Math.max(0, (Number(tm.remainingMs) || 0) - elapsed);
        tm.endsAt = t + tm.remainingMs; // expired while away -> the next tick closes it as "time's up"
      }
    }
    for (const tm of s.teams) {
      if (tm.avatar === 'stored') tm.avatar = avatars.get(tm.id) || null;
      if (tm.kind === 'phone') tm.connected = false; // no phone streams here yet
    }
    s.version = (s.version || 0) + 1; // every screen accepts the restored state as new
    s.lastActivity = t;
    return s;
  }
  function makeSnapshot(entry, t) {
    const body = { v: 1, code: entry.s.code, rev: entry.rev, epoch: entry.epoch, esig: epochTag(entry.s.code, entry.gid, entry.epoch), at: t, gameHash: entry.gameHash, state: exportState(entry.s, t) };
    return Object.assign(body, { sig: sign(body) });
  }
  function avatarMsg(s, tm) {
    const body = { code: s.code, teamId: tm.id, v: tm.avatarVersion || 0, dataUrl: tm.avatar };
    return { teamId: tm.id, v: body.v, dataUrl: tm.avatar, sig: sign(body) };
  }

  // ------------------------------------------------------------ views
  function hostView(s, t) {
    const v = S.viewFor(s, 'host', null, t);
    const i = joinInfo();
    v.joinUrl = s.joinUrl || (i.preferredUrl + '/join?code=' + s.code);
    v.lanUrls = [];
    const e = entryOfSession(s);
    if (e) {
      v.rev = e.rev; v.epoch = e.epoch; v.esig = epochTag(s.code, e.gid, e.epoch); v.attachId = e.aid;
      v.base = e.base;
      v.snapshot = makeSnapshot(e, t);
    }
    return v;
  }
  function playerView(s, playerId, t) {
    const v = S.viewFor(s, 'player', playerId, t);
    const e = entryOfSession(s);
    if (e) { v.rev = e.rev; v.epoch = e.epoch; v.esig = epochTag(s.code, e.gid, e.epoch); }
    return v;
  }

  // ------------------------------------------------------------ streams
  function removeClient(entry, cl) {
    if (!entry.clients.delete(cl)) return false;
    clearTimeout(cl.timer);
    return true;
  }
  function hostClients(entry) { return [...entry.clients].filter((c) => c.role === 'host'); }
  // Send the phone streams here away at once, so they look for the instance that has the game.
  function byePlayers(entry) {
    for (const cl of [...entry.clients]) if (cl.role === 'player') { removeClient(entry, cl); sseBye(cl.res); }
  }
  // The newest (epoch, rev) the host has shown it holds a snapshot of (host key checked by the caller).
  function noteKnown(entry, epoch, rev) {
    if (!entry || !Number.isFinite(epoch) || !Number.isFinite(rev)) return;
    if (cmpER(epoch, rev, entry.known.epoch, entry.known.rev) > 0) entry.known = { epoch, rev };
  }
  const leaseOk = (entry) => !(o.leaseMs > 0) || now() - entry.provenAt <= o.leaseMs;
  // The authority: attached, and the host has proven it is still with us recently enough.
  const serving = (entry) => entry.attached && leaseOk(entry);
  // Ask the host stream(s) here to prove themselves (the host page answers with a burst of pings). Asked from
  // half the lease on, so a host that is there (only slow to ping: background tab) renews it in time.
  function askProof(entry) {
    const t = now();
    if (!(o.leaseMs > 0) || t - entry.provenAt < o.leaseMs / 2 || t - entry.proveSentAt < o.proveEveryMs) return;
    entry.proveSentAt = t;
    for (const cl of hostClients(entry)) sseWrite(cl.res, 'prove', { aid: entry.aid, epoch: entry.epoch });
  }
  // The host proved it is with this attachment: renew the lease (and tell the phones, if they were told it was out).
  function proven(entry) {
    entry.provenAt = now();
    if (entry.awaySent) { entry.awaySent = false; awayEvent(entry, false); }
  }
  // Phone streams here learn that the lease is out ("away" { away: true }): their pages then ask
  // GET /api/sessions/:code every ~5 s, and an answer with a higher epoch (another instance serves the game) moves
  // them there. { away: false } when the host is back.
  function awayEvent(entry, away) {
    for (const cl of entry.clients) if (cl.role === 'player') sseWrite(cl.res, 'away', { away });
  }
  // Apply a due timer expiry now (the loop may not have run yet, or at all).
  function due(entry) {
    if (entry && entry.attached && S.tick(entry.s, now())) changed(entry);
  }

  function pushAvatars(entry, cl) {
    for (const tm of entry.s.teams) {
      if (!tm.avatar || typeof tm.avatar !== 'string' || !tm.avatar.startsWith('data:')) continue;
      const k = tm.id + ':' + (tm.avatarVersion || 0);
      if (cl.sentAv.has(k)) continue;
      cl.sentAv.add(k);
      sseWrite(cl.res, 'avatar', avatarMsg(entry.s, tm));
    }
  }

  function broadcast(entry) {
    const t = now();
    let hv = null;
    for (const cl of [...entry.clients]) {
      if (cl.role === 'host') {
        pushAvatars(entry, cl);
        if (!hv) hv = hostView(entry.s, t);
        sseWrite(cl.res, 'state', hv);
      } else if (!entry.s.teams.some((x) => x.id === cl.playerId)) {
        removeClient(entry, cl);
        sseFatal(cl.res, 410, 'Your team was removed by the host', 'removed');
      } else {
        sseWrite(cl.res, 'state', playerView(entry.s, cl.playerId, t));
      }
    }
  }

  // A state change: count it and tell everyone connected here.
  function changed(entry) {
    entry.rev++;
    entry.lastUse = now();
    broadcast(entry);
  }

  function setUnattached(entry) {
    if (entry.attached) { entry.attached = false; entry.unattachedAt = now(); }
  }
  // The last host stream here ended: stop being the authority at once. The phones are sent away after
  // hostGoneGraceMs unless the host is back here by then (a planned stream end or a reload usually reconnects
  // within a second, often to this same instance; sending every phone away would only cost reconnects).
  function hostLeft(entry) {
    if (sessions.get(entry.s.code) !== entry || hostClients(entry).length) return;
    setUnattached(entry);
    entry.byeAt = now() + o.hostGoneGraceMs;
  }

  // Another instance took over (or this copy is stale): stop being the authority, send every stream here
  // away with "bye" so the browsers find the new one.
  function demote(entry) {
    entry.attached = false;
    entry.unattachedAt = now();
    for (const cl of [...entry.clients]) { removeClient(entry, cl); sseBye(cl.res); }
  }

  // A request carrying a higher epoch than ours means someone else is attached now. Only a proven epoch
  // counts: one with a valid tag, or one sent together with the host key (trusted = true).
  function fence(entry, epoch, tag, trusted = false) {
    if (!entry || !(epoch > entry.epoch)) return false;
    if (!trusted && !epochTagOk(entry, epoch, tag)) return false;
    if (entry.attached || entry.clients.size) demote(entry);
    return true;
  }
  // A phone that names another game (gid) than the one held here under this code.
  const otherGame = (entry, gid) => typeof gid === 'string' && gid !== '' && gid !== entry.gid;

  function newEntry(s, rev, epoch, gameHash) {
    const t = now();
    return { s, rev, epoch, gameHash, gid: gidOf(s.hostKey), attached: false, aid: null, attachedAt: 0, unattachedAt: t, byeAt: 0, lastUse: t, clients: new Set(),
      provenAt: t, proveSentAt: 0, awaySent: false, known: { epoch, rev }, base: { epoch, rev } };
  }

  // ------------------------------------------------------------ interface
  async function create(build) {
    let code = null;
    for (let i = 0; i < 1000 && !code; i++) {
      const c = String(crypto.randomInt(1000, 10000));
      if (!sessions.has(c)) code = c;
    }
    if (!code) throw Object.assign(new Error('Too many live games'), { status: 503 });
    const s = build(code);
    sessions.set(code, newEntry(s, 1, 0, sha256(canon(JSON.parse(JSON.stringify(s.game))))));
    return s;
  }

  // { snapshot, game } for a session held here (POST /api/sessions answer).
  function snapshot(code) {
    const e = entryFor(code);
    return e ? { snapshot: makeSnapshot(e, now()), game: e.s.game } : null;
  }

  async function get(code, ctx = {}) {
    const e = entryFor(code);
    if (!e || otherGame(e, ctx.gid) || fence(e, toInt(ctx.epoch), ctx.esig) || !e.attached) return RETRY;
    askProof(e);
    if (!leaseOk(e)) return RETRY;
    due(e);
    return e.s;
  }

  // { epoch, esig } of the game held here (GET /api/sessions/:code answer, blob mode), or null.
  function liveTag(code) { const e = entryFor(code); return e ? { epoch: e.epoch, esig: epochTag(e.s.code, e.gid, e.epoch) } : null; }

  // The game id phones keep with their credentials (POST /join answer).
  function gameId(code) { const e = entryFor(code); return e ? e.gid : null; }

  // ctx: { epoch, esig, gid } from any client; host actions add { key, aid } (aid = the attachment whose state
  // the host screen shows).
  async function mutate(code, fn, ctx = {}) {
    const e = entryFor(code);
    if (!e || otherGame(e, ctx.gid) || fence(e, toInt(ctx.epoch), ctx.esig) || !e.attached) return RETRY;
    if (typeof ctx.aid === 'string' && ctx.aid && typeof ctx.key === 'string' && safeEqual(ctx.key, e.s.hostKey)) {
      // The host screen streams from another attachment: this one is stale (or the screen is about to see a
      // newer one). Never apply a host change here then.
      if (ctx.aid !== e.aid) return RETRY;
      proven(e); // the host is with this attachment: that renews the lease like a ping
    }
    askProof(e);
    if (!leaseOk(e)) return RETRY;
    due(e); // a timer that ran out is applied before the action is judged (a late buzz gets 409)
    const r = fn ? fn(e.s, now()) : { ok: false };
    if (r.ok && !r.noop) changed(e);
    return { s: e.s, r };
  }

  // Team photos are immutable per avatarVersion (the URL carries ?v=), so any copy may serve them.
  async function avatar(code, teamId) {
    const e = entryFor(code);
    const a = e ? S.getAvatar(e.s, teamId) : null;
    if (a) return a;
    return e && serving(e) ? null : RETRY;
  }

  async function openEvents(req, res, code, q) {
    const role = q.get('role');
    if (!CODE_RE.test(code || '')) return sseFatal(res, 404, 'This game has ended or the code is wrong', 'not-found');
    if (role !== 'host' && role !== 'player') return sseFatal(res, 400, 'role must be host or player', 'bad-request');
    const entry = entryFor(code);
    const E = toInt(q.get('epoch'));
    const keyOk = !!entry && role === 'host' && safeEqual(q.get('key') || '', entry.s.hostKey);
    if (entry && role === 'player' && otherGame(entry, q.get('gid'))) return sseRetry(res);
    fence(entry, E, q.get('esig'), keyOk);

    if (role === 'host') {
      const N = toInt(q.get('rev'));
      const SE = q.get('sepoch') === null ? E : toInt(q.get('sepoch'));
      const hasSnap = q.get('rev') !== null;
      if (keyOk && hasSnap) noteKnown(entry, SE, N);
      // Attach only when our copy is at least as new as the host's snapshot, and not older than a snapshot the
      // host already proved to hold (the URL may be stale); otherwise ask for the snapshot. (A host screen
      // without any backup may still attach to any copy: better an older game than none.)
      if (!keyOk || cmpER(SE, N, entry.epoch, entry.rev) > 0
          || (hasSnap && cmpER(entry.epoch, entry.rev, entry.known.epoch, entry.known.rev) < 0)) return sseNeedSnapshot(res, keyOk ? entry : null);
      sseOpen(req, res, 1000);
      entry.base = { epoch: entry.epoch, rev: entry.rev };
      entry.epoch = Math.max(entry.epoch, E) + 1;
      entry.attached = true;
      entry.aid = crypto.randomBytes(6).toString('base64url');
      entry.attachedAt = now();
      proven(entry);
      entry.unattachedAt = 0;
      entry.byeAt = 0;
      entry.lastUse = now();
      due(entry);
      const client = { res, role, playerId: null, timer: null, sentAv: new Set() };
      entry.clients.add(client);
      if (q.get('ghash') !== entry.gameHash) sseWrite(res, 'game', { hash: entry.gameHash, game: entry.s.game });
      broadcast(entry); // the new epoch goes to every screen (and avatars + state to this host)
      return wire(req, res, entry, client);
    }

    // player
    if (!entry) return sseRetry(res);
    if (!entry.attached) return sseRetry(res, true);
    askProof(entry);
    if (!leaseOk(entry)) return sseRetry(res, true);
    due(entry);
    const playerId = q.get('playerId');
    if (!S.authPlayer(entry.s, playerId, q.get('token'))) return sseFatal(res, 403, 'Your team is no longer in this game', 'unknown-player');
    sseOpen(req, res, 1000);
    const client = { res, role, playerId, timer: null, sentAv: null };
    entry.clients.add(client);
    entry.lastUse = now();
    if (S.setConnected(entry.s, playerId, true)) changed(entry);
    else sseWrite(res, 'state', playerView(entry.s, playerId, now()));
    return wire(req, res, entry, client);
  }

  function wire(req, res, entry, client) {
    let bye = false;
    const cleanup = () => {
      if (!removeClient(entry, client)) return;
      if (client.role === 'host') { hostLeft(entry); return; }
      // Presence is state too: only the attached instance may change it.
      if (!bye && entry.attached) {
        const still = [...entry.clients].some((c) => c.playerId === client.playerId);
        if (!still && S.setConnected(entry.s, client.playerId, false)) changed(entry);
      }
    };
    if (o.streamLifetimeMs > 0) {
      client.timer = setTimeout(() => {
        bye = true;
        removeClient(entry, client);
        sseBye(res);
        if (client.role === 'host') hostLeft(entry);
      }, o.streamLifetimeMs);
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  // POST /restore { key, epoch, snapshot, game, avatars } -> { ok, rev, epoch, adopted } | { status, error } | RETRY
  async function restore(code, body) {
    const bad = (status, error) => ({ status, error });
    const snap = body && body.snapshot;
    if (!CODE_RE.test(code || '')) return bad(404, 'This game has ended or the code is wrong');
    if (!snap || typeof snap !== 'object' || !snap.state || typeof snap.state !== 'object') return bad(400, 'Missing snapshot');
    const { sig, ...signed } = snap;
    if (signed.v !== 1 || !sigOk(signed, sig)) return bad(403, 'That snapshot is not valid');
    if (signed.code !== code) return bad(400, 'That snapshot is for another game');
    if (!safeEqual(String(body.key || ''), String(signed.state.hostKey || ''))) return bad(403, 'Host key is not valid');
    // A backup older than the server's forget time is a game that has ended (same rule as an idle game).
    if (now() - (Number(signed.at) || 0) > o.forgetAfterMs) return bad(410, 'This game has ended');
    const sRev = toInt(signed.rev), sEpoch = toInt(signed.epoch);
    const E = toInt(body.epoch);

    const avatars = new Map();
    for (const a of Array.isArray(body.avatars) ? body.avatars : []) {
      if (!a || typeof a.teamId !== 'string' || typeof a.dataUrl !== 'string') continue;
      if (sigOk({ code, teamId: a.teamId, v: toInt(a.v), dataUrl: a.dataUrl }, a.sig)) avatars.set(a.teamId, a.dataUrl);
    }

    let entry = entryFor(code);
    if (body.rebase && typeof body.rebase === 'object') {
      // Rebase: this attachment was built from (base.epoch, base.rev) but the host screen holds an
      // acknowledged snapshot of that same epoch with a higher rev (a change applied on the old instance
      // while the screen re-attached here). Adopt it into the live attachment, so it is not rolled back.
      // Anywhere else (another instance, an older attachment): "retry", the browser asks again elsewhere.
      const aid = String(body.rebase.aid || '');
      if (!entry || !entry.attached || !aid || entry.aid !== aid || entry.s.hostKey !== signed.state.hostKey) return RETRY;
      proven(entry); // host key + our aid: the host is with this attachment
      const answer = () => ({ ok: true, adopted: false, rev: entry.rev, epoch: entry.epoch, esig: epochTag(code, entry.gid, entry.epoch) });
      if (sEpoch !== entry.base.epoch || sRev <= entry.base.rev) return answer();
      if (signed.gameHash !== entry.gameHash) return bad(400, 'That snapshot is for another board');
      for (const tm of entry.s.teams) if (tm.avatar && !avatars.has(tm.id)) avatars.set(tm.id, tm.avatar);
      const s = importState(signed.state, entry.s.game, avatars, now(), signed.at);
      for (const tm of s.teams) if (tm.kind === 'phone') tm.connected = [...entry.clients].some((c) => c.role === 'player' && c.playerId === tm.id);
      entry.s = s;
      entry.base = { epoch: sEpoch, rev: sRev };
      changed(entry); // rev + 1: every screen here takes it as newer
      return Object.assign(answer(), { adopted: true, rebased: true });
    }
    if (entry && entry.s.hostKey !== signed.state.hostKey) {
      // Same 4 digits, different game (codes are only unique per instance). Never replace a game that is live.
      const t = now();
      // Only one that has had no host for a long time (abandoned) may be replaced.
      if (entry.attached || entry.clients.size || t - entry.unattachedAt < o.foreignReplaceMs) return RETRY;
      sessions.delete(code);
      entry = null;
    }
    fence(entry, E, null, true); // the host key was checked above
    if (entry) entry.known = { epoch: sEpoch, rev: sRev }; // the host's newest copy, right now

    const adopt = !entry || cmpER(sEpoch, sRev, entry.epoch, entry.rev) > 0;
    if (!adopt) {
      // Our copy is at least as new. Fill in photos we are missing, nothing else.
      for (const tm of entry.s.teams) if (!tm.avatar && avatars.has(tm.id)) tm.avatar = avatars.get(tm.id);
      return { ok: true, adopted: false, rev: entry.rev, epoch: entry.epoch, esig: epochTag(code, entry.gid, entry.epoch) };
    }
    let game = body.game;
    if (game && typeof game === 'object' && sha256(canon(game)) === signed.gameHash) { /* ok */ }
    else if (entry && entry.gameHash === signed.gameHash) game = entry.s.game;
    else return bad(400, 'The game board is missing from the snapshot');
    if (entry && (entry.attached || entry.clients.size)) demote(entry); // the host knows newer state than we do
    const t = now();
    const s = importState(signed.state, game, avatars, t, signed.at);
    const fresh = newEntry(s, sRev, sEpoch, signed.gameHash);
    sessions.set(code, fresh);
    return { ok: true, adopted: true, rev: sRev, epoch: sEpoch, esig: epochTag(code, fresh.gid, sEpoch) };
  }

  // POST /ping { key, epoch, esig, sepoch, rev, aid } from the host page every 3 s, and in bursts after its
  // epoch went up (any instance may get it).
  async function ping(code, body) {
    const e = entryFor(code);
    if (!e) return { ok: true, known: false };
    if (!safeEqual(String(body.key || ''), e.s.hostKey)) return { status: 403, error: 'Host key is not valid' };
    const E = toInt(body.epoch);
    if (body.sepoch !== undefined && body.sepoch !== null && body.rev !== undefined && body.rev !== null) noteKnown(e, toInt(body.sepoch), toInt(body.rev));
    if (fence(e, E, null, true)) return { ok: true, known: true, attached: false, demoted: true };
    // The host is still with this attachment: renew the lease.
    if (e.attached && E === e.epoch && typeof body.aid === 'string' && body.aid && body.aid === e.aid) proven(e);
    due(e);
    // Same epoch but a different attachment: two instances attached from the same epoch and the host's
    // live stream is with the other one, so ours is a dead stream nobody noticed yet.
    if (e.attached && E === e.epoch && typeof body.aid === 'string' && body.aid && body.aid !== e.aid
        && now() - e.attachedAt > o.pingDemoteAfterMs) {
      demote(e);
      return { ok: true, known: true, attached: false, demoted: true };
    }
    return { ok: true, known: true, attached: serving(e), epoch: e.epoch, rev: e.rev };
  }

  // ------------------------------------------------------------ loops
  let tickTimer = null, beatTimer = null;
  function tickAll() {
    const t = now();
    for (const [code, e] of sessions) {
      if (t - e.lastUse > o.forgetAfterMs && t - (e.s.lastActivity || 0) > o.forgetAfterMs) {
        for (const cl of e.clients) { clearTimeout(cl.timer); sseFatal(cl.res, 410, 'This game expired', 'expired'); }
        sessions.delete(code);
        continue;
      }
      if (e.attached) {
        if (S.tick(e.s, t)) changed(e);
        // Half the lease without proof: ask for it. Lease out: changes wait ("retry"), the phone streams stay
        // (the host may only be asleep). Out for awayLimitMs more: give the game up here.
        askProof(e);
        if (!leaseOk(e) && !e.awaySent) { e.awaySent = true; awayEvent(e, true); }
        if (o.leaseMs > 0 && o.awayLimitMs > 0 && t - e.provenAt - o.leaseMs >= o.awayLimitMs) demote(e);
      } else if (e.unattachedAt && t >= (e.byeAt || e.unattachedAt + o.unattachedGraceMs)) {
        // No host stream for a while: send the phones away to find the instance that has it.
        byePlayers(e);
      }
    }
  }
  function heartbeat() {
    for (const e of sessions.values()) for (const cl of e.clients) sseComment(cl.res, 'ping');
  }
  function start() {
    // unref: the loops never keep a process alive on their own (the HTTP server or the platform does).
    if (!tickTimer) { tickTimer = setInterval(tickAll, o.tickMs); if (tickTimer.unref) tickTimer.unref(); }
    if (!beatTimer) { beatTimer = setInterval(heartbeat, o.heartbeatMs); if (beatTimer.unref) beatTimer.unref(); }
  }
  function stop() {
    clearInterval(tickTimer); clearInterval(beatTimer);
    tickTimer = beatTimer = null;
    for (const e of sessions.values()) for (const cl of e.clients) { clearTimeout(cl.timer); sseEnd(cl.res); }
    sessions.clear();
  }

  return {
    kind: 'blob', sessions, create, get, liveTag, gameId, mutate, avatar, openEvents, hostView, playerView,
    restore, ping, snapshot, tickAll, start, stop, RETRY, running: () => !!tickTimer,
    _sign: sign, // tests: forge checks
  };
}

module.exports = { createBlobLive, canon, RETRY };

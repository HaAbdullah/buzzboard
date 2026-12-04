'use strict';
// Live sessions for hosted mode (serverless, several instances, state in Redis).
// Same interface as lib/live-local.js.
//
// Realtime: one "hub" per session code per process, only while this process holds at least one
// event stream for that code. ONE loop per hub (not per connection) runs every ~400 ms:
//   - GET sessv; when it changed, GET sess and push every local stream its own view
//   - when nothing changed for idleAfterMs and no question is open, poll every idleLoopMs instead
//     (back to loopMs at once on any change seen or made here)
//   - refresh the presence keys of local phone streams (at most every 20 s each), in the same pipeline
//   - read presence of all phone teams with one MGET (at most every 5 s)
//   - run timer expiry (tick) through the locked mutation helper when it is due
//   - heartbeat comments every 15 s (no Redis)
// Mutations made by this process update the hub and push at once. Sessions with no open streams in
// this process cost zero Redis commands here.

const S = require('./session');
const { safeEqual } = require('./live-local');
const { sseOpen, sseWrite, sseComment, sseFatal, sseBye, sseEnd } = require('./sse');

const CODE_RE = /^[0-9]{4}$/;

function createHostedLive({ store, now, joinInfo, options = {} }) {
  const o = Object.assign({
    loopMs: 400,              // version poll per hub
    idleLoopMs: 1000,         // slower poll while idle (lobby / board, nothing changing)
    idleAfterMs: 30000,       // ... after this long without a change
    seenTtlS: 40,             // presence key lifetime
    seenRefreshMs: 20000,     // per connection
    seenReadMs: 5000,         // MGET of presence per hub
    heartbeatMs: 15000,       // SSE comment, in-process only
    streamLifetimeMs: 240000, // planned end of each stream ("bye") before the platform's limit
  }, options);
  const redis = store.redis;
  const key = store.key;
  const hubs = new Map(); // code -> hub

  // ------------------------------------------------------------ presence overlay
  function phoneTeams(s) { return s.teams.filter((t) => t.kind === 'phone'); }
  function localPlayer(hub, id) { for (const c of hub.clients) if (c.playerId === id) return true; return false; }
  function isConnected(hub, id) { return localPlayer(hub, id) || hub.seen.get(id) === true; }
  function applyOverlay(hub, s) {
    for (const t of phoneTeams(s)) t.connected = isConnected(hub, t.id);
  }
  function overlaySig(hub) {
    if (!hub.session) return '';
    return phoneTeams(hub.session).map((t) => (isConnected(hub, t.id) ? '1' : '0')).join('');
  }
  async function overlayFromRedis(s) {
    const teams = phoneTeams(s);
    if (!teams.length) return;
    const vals = await redis.cmd('MGET', ...teams.map((t) => key('seen', s.code, t.id)));
    teams.forEach((t, i) => { t.connected = vals[i] !== null; });
  }

  // ------------------------------------------------------------ views
  function decorateHost(v, s) {
    const i = joinInfo();
    v.joinUrl = s.joinUrl || (i.preferredUrl + '/join?code=' + s.code);
    v.lanUrls = [];
    return v;
  }
  async function hostView(s, t) {
    const hub = hubs.get(s.code);
    if (hub) applyOverlay(hub, s);
    else { try { await overlayFromRedis(s); } catch { /* presence is cosmetic */ } }
    return decorateHost(S.viewFor(s, 'host', null, t), s);
  }
  function playerView(s, playerId, t) {
    const hub = hubs.get(s.code);
    if (hub) applyOverlay(hub, s);
    return S.viewFor(s, 'player', playerId, t);
  }

  function push(hub) {
    const s = hub.session;
    if (!s) return;
    const t = now();
    applyOverlay(hub, s);
    hub.sig = overlaySig(hub);
    let hv = null;
    for (const cl of [...hub.clients]) {
      if (cl.role === 'host') {
        if (!hv) hv = decorateHost(S.viewFor(s, 'host', null, t), s);
        sseWrite(cl.res, 'state', hv);
      } else if (!s.teams.some((x) => x.id === cl.playerId)) {
        dropClient(hub, cl, { silent: true });
        sseFatal(cl.res, 410, 'Your team was removed by the host', 'removed');
      } else {
        sseWrite(cl.res, 'state', S.viewFor(s, 'player', cl.playerId, t));
      }
    }
  }

  // Accept a session snapshot if it is not older than what the hub already has.
  function accept(hub, s, version) {
    if (version !== null && version !== undefined && (hub.version === null || version > hub.version)) hub.version = version;
    if (!hub.session || (s.version || 0) >= (hub.session.version || 0)) { hub.session = s; return true; }
    return false;
  }

  // ------------------------------------------------------------ hub lifecycle
  function getHub(code, s, version) {
    let hub = hubs.get(code);
    if (!hub) {
      hub = { code, session: s, version: version === undefined ? null : version, clients: new Set(), seen: new Map(),
        seenReadAt: 0, beatAt: now(), changedAt: now(), timer: null, running: false, stopped: false, sig: '' };
      hubs.set(code, hub);
      hub.sig = overlaySig(hub);
      schedule(hub, o.loopMs);
    } else if (s) {
      accept(hub, s, version);
    }
    return hub;
  }

  function stopHub(hub) {
    hub.stopped = true;
    clearTimeout(hub.timer);
    if (hubs.get(hub.code) === hub) hubs.delete(hub.code);
  }

  function dropClient(hub, cl, { silent = false } = {}) {
    if (!hub.clients.delete(cl)) return false;
    clearTimeout(cl.timer);
    if (cl.playerId && !cl.bye && !silent && !localPlayer(hub, cl.playerId)) {
      // Real disconnect: clear presence now (a planned "bye" keeps it; the phone reconnects at once).
      hub.seen.delete(cl.playerId);
      redis.cmd('DEL', key('seen', hub.code, cl.playerId)).catch(() => {});
      if (hub.session && overlaySig(hub) !== hub.sig) push(hub);
    }
    if (hub.clients.size === 0) stopHub(hub);
    return true;
  }

  function needsTick(s, t) {
    if (!s) return false;
    const c = s.card;
    if (c && s.phase === 'card' && c.timer && c.timer.running && t >= c.timer.endsAt) return true;
    const f = s.final;
    return !!(f && s.phase === 'final' && f.timer && f.timer.running && t >= f.timer.endsAt);
  }
  // A question (or the final round) is open: buzzes and answers are expected, so never slow down.
  function busyPhase(s) { return !!s && (s.phase === 'card' || s.phase === 'final'); }
  function nextDelay(hub) {
    const s = hub.session;
    const t = now();
    let d = o.loopMs;
    if (o.idleLoopMs > d && !busyPhase(s) && t - hub.changedAt >= o.idleAfterMs) d = o.idleLoopMs;
    const ends = [];
    if (s && s.card && s.phase === 'card' && s.card.timer && s.card.timer.running) ends.push(s.card.timer.endsAt);
    if (s && s.final && s.phase === 'final' && s.final.timer && s.final.timer.running) ends.push(s.final.timer.endsAt);
    for (const e of ends) if (e - t >= 0 && e - t < d) d = Math.max(5, e - t + 5);
    return d;
  }
  function schedule(hub, ms) {
    if (hub.stopped) return;
    clearTimeout(hub.timer);
    hub.nextAt = now() + ms;
    hub.timer = setTimeout(() => turn(hub), ms);
    if (hub.timer.unref && o.unref) hub.timer.unref();
  }

  function expire(hub) {
    for (const cl of [...hub.clients]) { clearTimeout(cl.timer); sseFatal(cl.res, 410, 'This game expired', 'expired'); }
    hub.clients.clear();
    stopHub(hub);
  }

  async function turn(hub) {
    if (hub.stopped || hub.running) return;
    hub.running = true;
    try {
      const t = now();
      const cmds = [['GET', key('sessv', hub.code)]];
      // presence refresh for local phone streams that are due (one SET per team)
      const due = new Set();
      for (const cl of hub.clients) {
        if (cl.playerId && t - cl.seenAt >= o.seenRefreshMs) { due.add(cl.playerId); cl.seenAt = t; }
      }
      for (const id of due) cmds.push(['SET', key('seen', hub.code, id), '1', 'EX', o.seenTtlS]);
      const teams = hub.session ? phoneTeams(hub.session) : [];
      const readSeen = teams.length > 0 && t - hub.seenReadAt >= o.seenReadMs;
      if (readSeen) { cmds.push(['MGET', ...teams.map((x) => key('seen', hub.code, x.id))]); hub.seenReadAt = t; }
      const res = await redis.pipeline(cmds);
      if (hub.stopped) return;
      const v = res[0];
      if (v === null) {
        // Version key gone: the session expired (or never existed).
        const s = await store.loadSession(hub.code);
        if (!s) return expire(hub);
      }
      let changed = false;
      const ver = Number(v) || 0;
      if (v !== null && ver !== hub.version) {
        const s = await store.loadSession(hub.code);
        if (hub.stopped) return;
        if (!s) return expire(hub);
        if (accept(hub, s, ver)) changed = true;
        hub.changedAt = now();
      }
      if (readSeen) {
        const vals = res[res.length - 1] || [];
        hub.seen = new Map();
        teams.forEach((x, i) => { if (vals[i] !== null) hub.seen.set(x.id, true); });
      }
      if (needsTick(hub.session, now())) {
        await mutate(hub.code, null); // pushes by itself when something changed
      } else if (changed || overlaySig(hub) !== hub.sig) {
        push(hub);
      }
      if (now() - hub.beatAt >= o.heartbeatMs) {
        hub.beatAt = now();
        for (const cl of hub.clients) sseComment(cl.res, 'ping');
      }
    } catch (e) {
      if (!hub.errorLogged) { hub.errorLogged = true; console.error('[buzzboard] live loop', e && e.message); }
    } finally {
      hub.running = false;
      if (!hub.stopped && hub.clients.size > 0) schedule(hub, nextDelay(hub));
      else if (!hub.stopped) stopHub(hub);
    }
  }

  // ------------------------------------------------------------ interface
  async function create(build) {
    const { s } = await store.createSession(build);
    return s;
  }

  async function get(code) {
    if (!CODE_RE.test(code || '')) return null;
    return store.loadSession(code);
  }

  async function mutate(code, fn) {
    if (!CODE_RE.test(code || '')) return null;
    const out = await store.mutateSession(code, (s) => {
      const t = now();
      const ticked = S.tick(s, t);
      const r = fn ? fn(s, t) : { ok: false };
      return { r, changed: ticked || (!!r.ok && !r.noop) };
    });
    if (!out) return null;
    if (out.changed) {
      const hub = hubs.get(code);
      if (hub) {
        hub.changedAt = now();
        if (accept(hub, out.s, out.version)) push(hub);
        // leave the idle pace at once (only ever brings the next poll forward)
        const d = nextDelay(hub);
        if (!hub.running && hub.nextAt - now() > d) schedule(hub, d);
      }
    }
    return { s: out.s, r: out.r };
  }

  async function avatar(code, teamId) {
    if (!CODE_RE.test(code || '')) return null;
    return store.getAvatar(code, teamId);
  }

  async function openEvents(req, res, code, q) {
    const role = q.get('role');
    if (!CODE_RE.test(code || '')) return sseFatal(res, 404, 'This game has ended or the code is wrong', 'not-found');
    if (role !== 'host' && role !== 'player') return sseFatal(res, 400, 'role must be host or player', 'bad-request');
    // Headers and the first comment go out before any Redis round trip; problems found below are sent
    // as an in-stream "fatal" event.
    sseOpen(req, res, 1000);
    let hub = hubs.get(code);
    let s = hub && hub.session;
    let version;
    if (!s) {
      const got = await store.loadSessionWithVersion(code);
      if (!got) return sseFatal(res, 404, 'This game has ended or the code is wrong', 'not-found');
      s = got.s; version = got.version;
    }
    let playerId = null;
    if (role === 'host') {
      if (!safeEqual(q.get('key') || '', s.hostKey)) return sseFatal(res, 403, 'Host key is not valid', 'bad-key');
    } else {
      playerId = q.get('playerId');
      if (!S.authPlayer(s, playerId, q.get('token'))) return sseFatal(res, 403, 'Your team is no longer in this game', 'unknown-player');
    }
    if (playerId) {
      try { await redis.cmd('SET', key('seen', code, playerId), '1', 'EX', o.seenTtlS); } catch { /* presence is cosmetic */ }
    }
    if (res.destroyed || res.writableEnded) return;
    hub = getHub(code, s, version);
    const before = overlaySig(hub);
    const client = { res, role, playerId, seenAt: now(), bye: false, timer: null };
    hub.clients.add(client);
    if (playerId) hub.seen.set(playerId, true);
    if (playerId && overlaySig(hub) !== before) push(hub);
    else {
      applyOverlay(hub, hub.session);
      const t = now();
      sseWrite(res, 'state', role === 'host' ? decorateHost(S.viewFor(hub.session, 'host', null, t), hub.session) : S.viewFor(hub.session, 'player', playerId, t));
    }
    if (o.streamLifetimeMs > 0) {
      client.timer = setTimeout(() => {
        client.bye = true;
        const h = hubs.get(code);
        if (h) dropClient(h, client);
        sseBye(res);
      }, o.streamLifetimeMs);
    }
    const cleanup = () => { const h = hubs.get(code); if (h) dropClient(h, client); };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  function start() {}
  function stop() {
    for (const hub of [...hubs.values()]) {
      for (const cl of hub.clients) { clearTimeout(cl.timer); sseEnd(cl.res); }
      hub.clients.clear();
      stopHub(hub);
    }
  }

  return { kind: 'hosted', hubs, create, get, mutate, avatar, openEvents, hostView, playerView, start, stop };
}

module.exports = { createHostedLive };

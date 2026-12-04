'use strict';
// Live sessions for local mode (`node server.js`): everything in this process's memory.
// Same interface as lib/live-hosted.js:
//   create(build) / get(code) / mutate(code, fn) / openEvents(req, res, code, q) / avatar(code, teamId)
//   hostView(s, now) / playerView(s, playerId, now) / start() / stop()

const crypto = require('crypto');
const S = require('./session');
const { sseOpen, sseWrite, sseComment, sseFatal, sseBye, sseEnd } = require('./sse');

const SESSION_IDLE_MS = 6 * 60 * 60 * 1000;
const TICK_MS = 250;
const HEARTBEAT_MS = 15000;
const CODE_RE = /^[0-9]{4}$/;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function createLocalLive({ now, joinInfo, streamLifetimeMs = 0 }) {
  const sessions = new Map(); // code -> { s, clients:Set<{res, role, playerId, timer}> }

  function entryFor(code) { return CODE_RE.test(code || '') ? sessions.get(code) || null : null; }

  function hostView(s, t) {
    const v = S.viewFor(s, 'host', null, t);
    const i = joinInfo();
    v.joinUrl = i.preferredUrl + '/join?code=' + s.code;
    v.lanUrls = i.lanUrls;
    return v;
  }
  function playerView(s, playerId, t) { return S.viewFor(s, 'player', playerId, t); }

  function removeClient(entry, client) {
    if (!entry.clients.delete(client)) return false;
    clearTimeout(client.timer);
    return true;
  }

  function broadcast(entry) {
    const t = now();
    let hv = null;
    for (const cl of [...entry.clients]) {
      if (cl.role === 'host') {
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

  async function create(build) {
    let code = null;
    for (let i = 0; i < 1000 && !code; i++) {
      const c = String(crypto.randomInt(1000, 10000));
      if (!sessions.has(c)) code = c;
    }
    if (!code) throw Object.assign(new Error('Too many live games'), { status: 503 });
    const s = build(code);
    sessions.set(code, { s, clients: new Set() });
    return s;
  }

  async function get(code) {
    const e = entryFor(code);
    return e ? e.s : null;
  }

  // fn(s, now) -> result {ok, ...}. Broadcasts when it changed something. Timer expiry stays with the
  // 250 ms tickAll loop, exactly as before hosted mode existed (hosted mode ticks inside each mutation
  // because it has no always-on loop).
  async function mutate(code, fn) {
    const entry = entryFor(code);
    if (!entry) return null;
    const r = fn ? fn(entry.s, now()) : { ok: false };
    if (r.ok && !r.noop) broadcast(entry);
    return { s: entry.s, r };
  }

  async function avatar(code, teamId) {
    const e = entryFor(code);
    return e ? S.getAvatar(e.s, teamId) : null;
  }

  async function openEvents(req, res, code, q) {
    const entry = entryFor(code);
    const role = q.get('role');
    let playerId = null;
    if (!entry) return sseFatal(res, 404, 'This game has ended or the code is wrong', 'not-found');
    const s = entry.s;
    if (role === 'host') {
      if (!safeEqual(q.get('key') || '', s.hostKey)) return sseFatal(res, 403, 'Host key is not valid', 'bad-key');
    } else if (role === 'player') {
      playerId = q.get('playerId');
      if (!S.authPlayer(s, playerId, q.get('token'))) return sseFatal(res, 403, 'Your team is no longer in this game', 'unknown-player');
    } else {
      return sseFatal(res, 400, 'role must be host or player', 'bad-request');
    }
    sseOpen(req, res, 2000);
    const client = { res, role, playerId, timer: null };
    entry.clients.add(client);
    s.lastActivity = now();
    const changed = playerId ? S.setConnected(s, playerId, true) : false;
    if (changed) broadcast(entry);
    else if (role === 'host') sseWrite(res, 'state', hostView(s, now()));
    else sseWrite(res, 'state', playerView(s, playerId, now()));
    let bye = false;
    const cleanup = () => {
      if (!removeClient(entry, client)) return;
      if (playerId && !bye) {
        const still = [...entry.clients].some((c) => c.playerId === playerId);
        if (!still && S.setConnected(s, playerId, false)) broadcast(entry);
      }
    };
    if (streamLifetimeMs > 0) {
      client.timer = setTimeout(() => { bye = true; removeClient(entry, client); sseBye(res); }, streamLifetimeMs);
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  let tickTimer = null, beatTimer = null;
  function tickAll() {
    const t = now();
    for (const [code, entry] of sessions) {
      if (t - entry.s.lastActivity > SESSION_IDLE_MS) {
        for (const cl of entry.clients) sseFatal(cl.res, 410, 'This game expired', 'expired');
        sessions.delete(code);
        continue;
      }
      if (S.tick(entry.s, t)) broadcast(entry);
    }
  }
  function heartbeat() {
    for (const entry of sessions.values()) for (const cl of entry.clients) sseComment(cl.res, 'ping');
  }
  function start() {
    if (!tickTimer) tickTimer = setInterval(tickAll, TICK_MS);
    if (!beatTimer) beatTimer = setInterval(heartbeat, HEARTBEAT_MS);
  }
  function stop() {
    clearInterval(tickTimer); clearInterval(beatTimer);
    tickTimer = beatTimer = null;
    for (const entry of sessions.values()) for (const cl of entry.clients) { clearTimeout(cl.timer); sseEnd(cl.res); }
    sessions.clear();
  }

  return { kind: 'local', sessions, create, get, mutate, avatar, openEvents, hostView, playerView, tickAll, start, stop };
}

module.exports = { createLocalLive, safeEqual, SESSION_IDLE_MS };

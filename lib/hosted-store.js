'use strict';
// Hosted storage: games, uploads, live sessions, avatars, presence and the host passcode in
// Upstash Redis (REST). Used when Redis credentials are present (see README "Hosting on Vercel").
//
// Keys (p = BUZZBOARD_PREFIX, default "bb"):
//   p:game:<id>             game JSON              p:games            set of game ids
//   p:seeded                set once the bundled data/games/*.json were imported (after the import succeeded)
//   p:seeding               short-lived claim (EX 60) held by the instance doing the import
//   p:upload:<name>         {"type":..., "data": base64}   (no expiry: games point at them)
//   p:sess:<code>           live session JSON      p:sessv:<code>     version counter (both 6 h TTL, refreshed on write)
//   p:lock:<code>           mutation lock (PX 4000)
//   p:avatar:<code>:<team>  team photo data URL (6 h TTL)
//   p:seen:<code>:<team>    "a phone stream is open" (EX 40)
//   p:auth                  host passcode record   p:rl:<ip>          login attempt counter (10 min)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const storeLib = require('./store');

const SESSION_TTL_S = 6 * 60 * 60;
const LOCK_PX = 4000;
const LOCK_WAIT_MS = 3000;
// Inside the lock, every Redis call must finish this long before the lock could expire; otherwise the
// mutation is abandoned (503) instead of overwriting a newer write made after the lock ran out.
const LOCK_MARGIN_MS = 1000;
const CRIT_TIMEOUT_MS = 1500; // per request inside the critical section
const LOCK_TRY_TIMEOUT_MS = 1500;
const SEED_CLAIM_S = 60;
const UPLOAD_CACHE_BYTES = 48 * 1024 * 1024;

const { StoreError, isValidId, parseStoredGame, gameSummary, sortSummaries, prepareCreate, prepareSave, prepareDuplicate, newGameId } = storeLib;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createHostedStore({ redis, prefix = 'bb', seedDir, lockWaitMs = LOCK_WAIT_MS, seedWaitMs = 3000 }) {
  const key = (...parts) => prefix + ':' + parts.join(':');

  // ---------------------------------------------------------------- games
  let seededOk = false;
  let seeding = null;
  let seedWarned = false;

  function readSeedGames() {
    const out = [];
    if (!seedDir) return out;
    let names = [];
    try { names = fs.readdirSync(seedDir); } catch { return out; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isValidId(id)) continue;
      try { out.push(parseStoredGame(fs.readFileSync(path.join(seedDir, name), 'utf8'), id)); } catch { /* skip damaged files */ }
    }
    return out;
  }

  // Seeding: claim a short-lived "seeding" key (SET NX EX), import, and only then set "seeded".
  // A failed or interrupted import leaves "seeded" unset, so the next request tries again (the game
  // SETs are NX, so a repeated import never overwrites anything). An empty seed folder never sets it.
  async function seedOnce() {
    if ((await redis.cmd('GET', key('seeded'))) !== null) return true;
    const games = readSeedGames();
    if (!games.length) {
      if (!seedWarned) { seedWarned = true; console.error('[buzzboard] no bundled games found in ' + seedDir + ' - nothing to import'); }
      return true; // nothing to do in this process; "seeded" stays unset
    }
    const token = crypto.randomBytes(8).toString('hex');
    const claimed = await redis.cmd('SET', key('seeding'), token, 'NX', 'EX', SEED_CLAIM_S);
    if (claimed !== 'OK') {
      // Another instance is importing right now: wait a little for it to finish.
      const until = Date.now() + seedWaitMs;
      while (Date.now() < until) {
        await sleep(150);
        if ((await redis.cmd('GET', key('seeded'))) !== null) return true;
      }
      return false; // not done yet: try again on the next call
    }
    try {
      const cmds = [];
      for (const g of games) {
        cmds.push(['SET', key('game', g.id), JSON.stringify(g), 'NX']);
        cmds.push(['SADD', key('games'), g.id]);
      }
      await redis.pipeline(cmds);
      await redis.cmd('SET', key('seeded'), new Date().toISOString());
      return true;
    } finally {
      redis.cmd('DEL', key('seeding')).catch(() => {});
    }
  }

  async function ensureSeeded() {
    if (seededOk) return;
    if (!seeding) {
      seeding = seedOnce().then((done) => { if (done) seededOk = true; }).finally(() => { seeding = null; });
    }
    return seeding;
  }

  async function listGames() {
    await ensureSeeded();
    const ids = (await redis.cmd('SMEMBERS', key('games'))) || [];
    const valid = ids.filter(isValidId);
    if (!valid.length) return [];
    const raws = await redis.cmd('MGET', ...valid.map((id) => key('game', id)));
    const out = [];
    const gone = [];
    valid.forEach((id, i) => {
      if (raws[i] === null) { gone.push(id); return; }
      try { out.push(gameSummary(parseStoredGame(raws[i], id))); } catch { /* skip damaged */ }
    });
    if (gone.length) redis.cmd('SREM', key('games'), ...gone).catch(() => {});
    return sortSummaries(out);
  }

  async function getGame(id) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    await ensureSeeded();
    const raw = await redis.cmd('GET', key('game', id));
    if (raw === null) throw new StoreError(404, 'Game not found');
    return parseStoredGame(raw, id);
  }

  async function insertNew(g) {
    for (let i = 0; i < 6; i++) {
      const ok = await redis.cmd('SET', key('game', g.id), JSON.stringify(g), 'NX');
      if (ok === 'OK') {
        await redis.cmd('SADD', key('games'), g.id);
        return g;
      }
      g.id = newGameId(g.title);
    }
    throw new StoreError(503, 'Could not save the game. Try again.');
  }

  async function createGame(partial) {
    await ensureSeeded();
    return insertNew(prepareCreate(partial));
  }

  async function updateGame(id, game) {
    const old = await getGame(id); // 400 / 404
    const g = prepareSave(Object.assign({}, game, { id, createdAt: old.createdAt }), { id });
    // XX: never resurrect a game deleted in the meantime.
    const ok = await redis.cmd('SET', key('game', id), JSON.stringify(g), 'XX');
    if (ok !== 'OK') throw new StoreError(404, 'Game not found');
    return g;
  }

  async function removeGame(id) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    await ensureSeeded();
    const [n] = await redis.pipeline([['DEL', key('game', id)], ['SREM', key('games'), id]]);
    if (!n) throw new StoreError(404, 'Game not found');
    return true;
  }

  async function duplicateGame(id) {
    const src = await getGame(id);
    return insertNew(prepareDuplicate(src));
  }

  // ---------------------------------------------------------------- uploads
  const uploadCache = new Map(); // name -> { type, buf }  (LRU by insertion order)
  let uploadCacheBytes = 0;
  function cacheUpload(name, v) {
    if (v.buf.length > UPLOAD_CACHE_BYTES / 4) return;
    if (uploadCache.has(name)) return;
    uploadCache.set(name, v);
    uploadCacheBytes += v.buf.length;
    for (const [k, old] of uploadCache) {
      if (uploadCacheBytes <= UPLOAD_CACHE_BYTES) break;
      uploadCache.delete(k);
      uploadCacheBytes -= old.buf.length;
    }
  }

  async function saveUpload(name, type, buf) {
    await redis.cmd('SET', key('upload', name), JSON.stringify({ type, data: buf.toString('base64') }));
    cacheUpload(name, { type, buf });
  }

  async function getUpload(name) {
    const hit = uploadCache.get(name);
    if (hit) { uploadCache.delete(name); uploadCache.set(name, hit); return hit; }
    const raw = await redis.cmd('GET', key('upload', name));
    if (raw === null) return null;
    let v;
    try { const o = JSON.parse(raw); v = { type: String(o.type || ''), buf: Buffer.from(String(o.data || ''), 'base64') }; } catch { return null; }
    cacheUpload(name, v);
    return v;
  }

  // ---------------------------------------------------------------- sessions
  function parseSession(raw) {
    if (raw === null || raw === undefined) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  // Team photos live in their own keys so the session JSON stays small.
  function extractAvatars(s, cmds) {
    for (const t of s.teams) {
      if (typeof t.avatar === 'string' && t.avatar.startsWith('data:')) {
        cmds.push(['SET', key('avatar', s.code, t.id), t.avatar, 'EX', SESSION_TTL_S]);
        t.avatar = 'stored';
      }
    }
  }

  // build(code) -> session. Codes are claimed atomically with SET NX.
  async function createSession(build) {
    for (let i = 0; i < 60; i++) {
      const code = String(crypto.randomInt(1000, 10000));
      const s = build(code);
      const extra = [];
      extractAvatars(s, extra);
      const ok = await redis.cmd('SET', key('sess', code), JSON.stringify(s), 'NX', 'EX', SESSION_TTL_S);
      if (ok === 'OK') {
        await redis.pipeline([['SET', key('sessv', code), '1', 'EX', SESSION_TTL_S], ...extra]);
        return { s, version: 1 };
      }
    }
    throw new StoreError(503, 'Too many live games right now. Try again.');
  }

  async function loadSession(code) {
    return parseSession(await redis.cmd('GET', key('sess', code)));
  }

  async function loadSessionWithVersion(code) {
    // Version first: writers SET the session before they INCR the version, so the session read after it
    // is at least as new as that version (pipelines are not atomic). A newer session with an older version
    // only causes one extra reload on the next loop turn; the reverse order could hide a change for good.
    const [v, raw] = await redis.pipeline([['GET', key('sessv', code)], ['GET', key('sess', code)]]);
    const s = parseSession(raw);
    return s ? { s, version: Number(v) || 0 } : null;
  }

  // Take the per-session lock. Returns the time the winning SET was sent: the lock cannot expire
  // before that time + LOCK_PX. Waiters back off 20, 40, 80, 100, 100... ms (with jitter).
  async function acquireLock(lockKey, token) {
    const deadline = Date.now() + lockWaitMs;
    const once = redis.with({ retry: false, timeoutMs: LOCK_TRY_TIMEOUT_MS });
    let uncertainSince = 0; // a SET whose answer was lost may have taken the lock for us
    let delay = 20;
    for (;;) {
      const sentAt = Date.now();
      let ok = null;
      try {
        ok = await once.cmd('SET', lockKey, token, 'NX', 'PX', LOCK_PX);
      } catch {
        if (!uncertainSince) uncertainSince = sentAt;
      }
      if (ok === 'OK') return sentAt;
      if (ok === null && uncertainSince) {
        try {
          if ((await once.cmd('GET', lockKey)) === token) return uncertainSince;
          uncertainSince = 0; // the lost SET did not take it (or the lock has expired since)
        } catch { /* still uncertain */ }
      }
      if (Date.now() > deadline) throw new StoreError(503, 'The game is busy right now. Try again.');
      await sleep(delay * (0.75 + Math.random() * 0.5));
      delay = Math.min(100, delay * 2);
    }
  }

  // Run fn(s) under the per-session lock. fn returns { r, changed }; a changed session is written back
  // (SET + INCR version + TTLs in one pipeline). Returns null when the session does not exist.
  // Every Redis call inside the lock carries a deadline LOCK_MARGIN_MS before the lock can expire, so a
  // slow request is aborted (503, nothing written) instead of landing after another writer took over.
  async function mutateSession(code, fn) {
    const lockKey = key('lock', code);
    const token = crypto.randomBytes(12).toString('base64');
    const lockedAt = await acquireLock(lockKey, token);
    const crit = redis.with({ timeoutMs: CRIT_TIMEOUT_MS, deadline: lockedAt + LOCK_PX - LOCK_MARGIN_MS });
    const busy = () => new StoreError(503, 'The game is busy right now. Try again.');
    try {
      let s;
      try { s = parseSession(await crit.cmd('GET', key('sess', code))); } catch (e) { if (e.redis) throw busy(); throw e; }
      if (!s) return null;
      const { r, changed } = fn(s);
      if (!changed) return { s, r, changed: false, version: null };
      const cmds = [];
      extractAvatars(s, cmds);
      if (Date.now() > lockedAt + LOCK_PX - LOCK_MARGIN_MS) throw busy();
      let res;
      try {
        res = await crit.pipeline([
          ['SET', key('sess', code), JSON.stringify(s), 'EX', SESSION_TTL_S],
          ['INCR', key('sessv', code)],
          ['EXPIRE', key('sessv', code), SESSION_TTL_S],
          ...cmds,
        ]);
      } catch (e) { if (e.redis) throw busy(); throw e; }
      return { s, r, changed: true, version: Number(res[1]) || 0 };
    } finally {
      try {
        const rel = redis.with({ timeoutMs: CRIT_TIMEOUT_MS });
        if ((await rel.cmd('GET', lockKey)) === token) await rel.cmd('DEL', lockKey);
      } catch { /* the lock expires by itself */ }
    }
  }

  async function getAvatar(code, teamId) {
    return redis.cmd('GET', key('avatar', code, teamId));
  }

  // ---------------------------------------------------------------- auth
  async function getAuth() {
    const raw = await redis.cmd('GET', key('auth'));
    if (raw === null) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async function claimAuth(rec) {
    return (await redis.cmd('SET', key('auth'), JSON.stringify(rec), 'NX')) === 'OK';
  }
  async function setAuth(rec) {
    await redis.cmd('SET', key('auth'), JSON.stringify(rec));
  }
  // Counts one attempt for this client; returns the attempts in the current 10 minute window.
  // The window is created with its TTL in the same pipeline (SET NX EX, then INCR keeps the TTL),
  // so a counter can never be left without an expiry.
  async function rateHit(ip, windowS = 600) {
    const k = key('rl', String(ip || 'unknown').replace(/[^0-9A-Za-z.:]/g, '').slice(0, 64) || 'unknown');
    const [, n] = await redis.pipeline([['SET', k, '0', 'EX', windowS, 'NX'], ['INCR', k]]);
    return Number(n);
  }

  return {
    key, redis,
    games: { list: listGames, get: getGame, create: createGame, update: updateGame, remove: removeGame, duplicate: duplicateGame, ensureSeeded },
    saveUpload, getUpload,
    createSession, loadSession, loadSessionWithVersion, mutateSession, getAvatar,
    getAuth, claimAuth, setAuth, rateHit,
    SESSION_TTL_S,
  };
}

module.exports = { createHostedStore, SESSION_TTL_S };

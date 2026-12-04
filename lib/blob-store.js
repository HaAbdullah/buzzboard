'use strict';
// Blob mode storage: games, uploads and the host passcode in a PRIVATE Vercel Blob store.
// Used when BLOB_READ_WRITE_TOKEN is set and no Redis credentials are (see README "Hosting on Vercel").
//
// Layout (all under "bb/"):
//   bb/data.json             { v, seeded: true, games: { [id]: game }, auth: null | { salt, hash, createdAt } }
//   bb/uploads/<name>        uploaded images / audio / video (the name is random and never reused)
//
// Blob writes are precious (Hobby: 2,000 "advanced" operations a month), so:
//   - every read of games/auth reads data.json fresh (1 simple operation) - nothing is trusted from memory
//     when writing;
//   - every write is read-modify-write of data.json (1 read + 1 put), conditional on the ETag that was read
//     (ifMatch), retried once on a conflict;
//   - the bundled data/games/*.json are imported on first use, without a write: when data.json does not
//     exist yet, reads see the seed games and the first real write stores them together with the change;
//   - the passcode record lives in the same file, so every read (and write) of data.json also refreshes the
//     auth cache in lib/auth.js (onAuthSeen): signed-in editing costs no extra reads for the cookie check.
// Live games never touch Blob (lib/live-blob.js keeps them in memory).

const fs = require('fs');
const path = require('path');
const storeLib = require('./store');

const DATA_PATH = 'bb/data.json';
const UPLOAD_PREFIX = 'bb/uploads/';
const UPLOAD_CACHE_BYTES = 32 * 1024 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;

const { StoreError, isValidId, normalizeGame, gameSummary, sortSummaries, prepareCreate, prepareSave, prepareDuplicate, newGameId } = storeLib;

function readSeedGames(seedDir) {
  const out = [];
  if (!seedDir) return out;
  let names = [];
  try { names = fs.readdirSync(seedDir); } catch { return out; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!isValidId(id)) continue;
    try { out.push(storeLib.parseStoredGame(fs.readFileSync(path.join(seedDir, name), 'utf8'), id)); } catch { /* skip damaged files */ }
  }
  return out;
}

function repairGame(raw, id) {
  const g = normalizeGame(raw, { id });
  g.id = id; // the key wins
  return g;
}

function createBlobStore({ adapter, seedDir, now = () => Date.now() }) {
  const authWatchers = [];
  const seenAuth = (rec) => { for (const fn of authWatchers) { try { fn(rec); } catch {} } };
  // lib/auth.js subscribes: fn(authRecord | null) after every data.json read or write.
  function onAuthSeen(fn) { if (typeof fn === 'function') authWatchers.push(fn); }

  // ---------------------------------------------------------------- data.json
  function seedData() {
    const games = {};
    for (const g of readSeedGames(seedDir)) games[g.id] = g;
    return { v: 1, seeded: true, games, auth: null, seedIds: Object.keys(games) };
  }

  function shape(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new StoreError(500, 'The saved data is damaged');
    if (!d.games || typeof d.games !== 'object' || Array.isArray(d.games)) d.games = {};
    if (d.auth !== null && (typeof d.auth !== 'object' || !d.auth || typeof d.auth.salt !== 'string' || typeof d.auth.hash !== 'string')) d.auth = null;
    d.v = 1; d.seeded = true;
    // Boards bundled with a later deploy are imported once: seedIds remembers every bundled id already seen,
    // so a bundled board the host deleted does not come back. Stored with the next real write (no extra put).
    const seen = new Set(Array.isArray(d.seedIds) ? d.seedIds.filter((x) => typeof x === 'string') : []);
    for (const g of readSeedGames(seedDir)) {
      if (!seen.has(g.id) && !d.games[g.id]) d.games[g.id] = g;
      seen.add(g.id);
    }
    d.seedIds = [...seen];
    return d;
  }

  // guard(data) (optional) may throw before anything is returned or written (server.js: the passcode check
  // against the record just read, when the cached one was old).
  async function read(guard) {
    const r = await adapter.getTextEtag(DATA_PATH);
    if (!r) { const data = seedData(); seenAuth(data.auth); if (guard) guard(data); return { data, etag: null }; }
    let d;
    try { d = JSON.parse(String(r.text).replace(/^﻿/, '')); } catch { throw new StoreError(500, 'The saved data is damaged'); }
    const data = shape(d);
    seenAuth(data.auth);
    if (guard) guard(data);
    return { data, etag: r.etag };
  }

  // fn(data) changes data in place and returns the result; throwing (e.g. StoreError 404) writes nothing.
  async function modify(fn, guard) {
    for (let attempt = 0; ; attempt++) {
      const { data, etag } = await read(guard);
      const result = fn(data);
      try {
        await adapter.putText(DATA_PATH, JSON.stringify(data), etag ? { ifMatch: etag } : { mustNotExist: true });
        seenAuth(data.auth);
        return result;
      } catch (e) {
        if (!(e && e.conflict)) throw e;
        if (attempt >= 1) throw new StoreError(503, 'Someone else saved at the same moment. Try again.');
        // somebody wrote in between: read again and re-apply the change once
      }
    }
  }

  // ---------------------------------------------------------------- games
  async function listGames({ guard } = {}) {
    const { data } = await read(guard);
    const out = [];
    for (const id of Object.keys(data.games)) {
      if (!isValidId(id)) continue;
      try { out.push(gameSummary(repairGame(data.games[id], id))); } catch { /* skip damaged */ }
    }
    return sortSummaries(out);
  }

  async function getGame(id, { guard } = {}) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    const { data } = await read(guard);
    const raw = data.games[id];
    if (!raw) throw new StoreError(404, 'Game not found');
    return repairGame(raw, id);
  }

  function insertNew(data, g) {
    while (data.games[g.id]) g.id = newGameId(g.title);
    data.games[g.id] = g;
    return g;
  }

  async function createGame(partial, { guard } = {}) {
    const g = prepareCreate(partial);
    return modify((d) => insertNew(d, JSON.parse(JSON.stringify(g))), guard);
  }

  async function updateGame(id, game, { guard } = {}) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    return modify((d) => {
      const old = d.games[id];
      if (!old) throw new StoreError(404, 'Game not found');
      const g = prepareSave(Object.assign({}, game, { id, createdAt: repairGame(old, id).createdAt }), { id });
      d.games[id] = g;
      return g;
    }, guard);
  }

  async function removeGame(id, { guard } = {}) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    return modify((d) => {
      if (!d.games[id]) throw new StoreError(404, 'Game not found');
      delete d.games[id];
      return true;
    }, guard);
  }

  async function duplicateGame(id, { guard } = {}) {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    return modify((d) => {
      const src = d.games[id];
      if (!src) throw new StoreError(404, 'Game not found');
      return insertNew(d, prepareDuplicate(repairGame(src, id)));
    }, guard);
  }

  // ---------------------------------------------------------------- uploads
  const uploadCache = new Map(); // name -> { type, buf }   (LRU by insertion order)
  let uploadCacheBytes = 0;
  function cacheUpload(name, v) {
    if (v.buf.length > UPLOAD_CACHE_BYTES / 4 || uploadCache.has(name)) return;
    uploadCache.set(name, v);
    uploadCacheBytes += v.buf.length;
    for (const [k, old] of uploadCache) {
      if (uploadCacheBytes <= UPLOAD_CACHE_BYTES) break;
      uploadCache.delete(k);
      uploadCacheBytes -= old.buf.length;
    }
  }

  // Names known to be missing (each Blob read counts against the monthly budget). Small, per instance.
  const misses = new Map(); // name -> time
  const MISS_TTL_MS = 5 * 60 * 1000, MISS_MAX = 500;

  async function saveUpload(name, type, buf) {
    await adapter.putBytes(UPLOAD_PREFIX + name, buf, type);
    misses.delete(name);
    cacheUpload(name, { type, buf });
  }

  async function getUpload(name) {
    const hit = uploadCache.get(name);
    if (hit) { uploadCache.delete(name); uploadCache.set(name, hit); return hit; }
    const missAt = misses.get(name);
    if (missAt !== undefined && now() - missAt < MISS_TTL_MS) return null;
    const r = await adapter.getBytes(UPLOAD_PREFIX + name);
    if (!r) {
      misses.delete(name);
      misses.set(name, now());
      if (misses.size > MISS_MAX) misses.delete(misses.keys().next().value);
      return null;
    }
    misses.delete(name);
    const v = { type: String(r.contentType || ''), buf: r.buf };
    cacheUpload(name, v);
    return v;
  }

  // ---------------------------------------------------------------- auth (lib/auth.js)
  async function getAuth() {
    const { data } = await read();
    return data.auth;
  }
  // First claim wins: re-read inside modify (conditional write) and refuse if a passcode is set by then.
  async function claimAuth(rec) {
    return modify((d) => {
      if (d.auth) return false;
      d.auth = rec;
      return true;
    }).catch(async (e) => {
      if (e.status === 503 && (await getAuth())) return false; // lost to a writer that set one
      throw e;
    });
  }
  async function setAuth(rec) {
    await modify((d) => { d.auth = rec; return true; });
  }
  // Sign-in rate limit: in memory, per instance (10 per 10 minutes per IP is enforced by lib/auth.js).
  const hits = new Map(); // ip -> { n, until }
  async function rateHit(ip) {
    const k = String(ip || 'unknown').slice(0, 64);
    const t = now();
    let h = hits.get(k);
    if (!h || h.until <= t) { h = { n: 0, until: t + RATE_WINDOW_MS }; hits.set(k, h); }
    h.n++;
    if (hits.size > 5000) for (const [key, v] of hits) if (v.until <= t) hits.delete(key);
    return h.n;
  }

  return {
    adapter, read, modify,
    games: { list: listGames, get: getGame, create: createGame, update: updateGame, remove: removeGame, duplicate: duplicateGame },
    saveUpload, getUpload,
    getAuth, claimAuth, setAuth, rateHit, onAuthSeen,
  };
}

module.exports = { createBlobStore, readSeedGames, DATA_PATH, UPLOAD_PREFIX };

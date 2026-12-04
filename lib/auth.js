'use strict';
// Host passcode for the hosted site (local mode has no passcode).
// Redis mode: record <p>:auth = { v, salt, hash, secret } - scrypt(passcode, salt) and a random cookie secret.
// Blob mode: record in bb/data.json "auth" = { v, salt, hash, createdAt }; the cookie key is
//   HMAC-SHA256(BLOB_READ_WRITE_TOKEN, "bb-cookie-v1:" + salt) (passed in as signingKey).
// Cookie "bb_host" = base64url(expiry) + "." + base64url(HMAC-SHA256(key, base64url(expiry))).

const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const COOKIE = 'bb_host';
const COOKIE_DAYS = 30;
const PASS_MIN = 8;
const PASS_MAX = 64;
const RATE_MAX = 10;
const RECORD_CACHE_MS = 10000;

class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// The client address used for the login rate limit. X-Forwarded-For is only believed behind a proxy
// that sets it (Vercel overwrites it; elsewhere set TRUST_PROXY=1): otherwise anyone could send a new
// value with every guess and never be limited.
function clientIp(req, trustProxy = false) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function trustProxyFromEnv(env = process.env) {
  return !!env.VERCEL || /^(1|true|yes)$/i.test(String(env.TRUST_PROXY || ''));
}

function equalBuf(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Options for blob mode (defaults = the Redis behaviour):
//   signingKey(rec) -> Buffer | null   cookie HMAC key (default: the random rec.secret)
//   recordSecret                        store a random cookie secret in the record (default true)
//   recordCacheMs                       how long the record is trusted from memory (default 10 s)
function createAuth({ store, now = () => Date.now(), trustProxy = trustProxyFromEnv(), signingKey = null, recordSecret = true, recordCacheMs = RECORD_CACHE_MS }) {
  let cache = null; // { rec, at }
  // Blob mode: the record is part of data.json, which the store reads anyway (games list, editor saves):
  // each of those reads refreshes this cache, so cookie checks rarely need a read of their own.
  if (typeof store.onAuthSeen === 'function') store.onAuthSeen((rec) => { cache = { rec: rec || null, at: now() }; });
  const keyFor = signingKey || ((rec) => (rec && rec.secret ? Buffer.from(rec.secret, 'base64') : null));

  async function record(fresh = false) {
    if (!fresh && cache && now() - cache.at < recordCacheMs) return cache.rec;
    const rec = await store.getAuth();
    cache = { rec, at: now() };
    return rec;
  }

  async function hashPass(pass, saltB64) {
    return scrypt(pass, Buffer.from(saltB64, 'base64'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  }

  async function makeRecord(pass) {
    const salt = crypto.randomBytes(16).toString('base64');
    const hash = (await hashPass(pass, salt)).toString('base64');
    if (!recordSecret) return { v: 1, salt, hash, createdAt: new Date(now()).toISOString() };
    return { v: 1, salt, hash, secret: crypto.randomBytes(32).toString('base64') };
  }

  async function passMatches(rec, pass) {
    if (typeof pass !== 'string' || !rec) return false;
    const got = await hashPass(pass, rec.salt);
    return equalBuf(got, Buffer.from(rec.hash, 'base64'));
  }

  function sign(rec, expPart) {
    return b64u(crypto.createHmac('sha256', keyFor(rec)).update(expPart).digest());
  }

  function cookieFor(rec) {
    const exp = now() + COOKIE_DAYS * 86400 * 1000;
    const expPart = b64u(String(exp));
    const value = expPart + '.' + sign(rec, expPart);
    return COOKIE + '=' + value + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + COOKIE_DAYS * 86400;
  }
  function clearCookie() {
    return COOKIE + '=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
  }

  // The cookie's parts, or null when it is missing, malformed or expired.
  function cookieParts(req) {
    const value = parseCookies(req.headers.cookie)[COOKIE];
    if (!value) return null;
    const dot = value.indexOf('.');
    if (dot < 1) return null;
    const expPart = value.slice(0, dot);
    const mac = value.slice(dot + 1);
    const exp = Number(Buffer.from(expPart, 'base64url').toString('utf8'));
    if (!Number.isFinite(exp) || exp < now()) return null;
    return { expPart, mac };
  }
  function signedBy(rec, parts) {
    if (!parts || !rec || !keyFor(rec)) return false;
    return equalBuf(Buffer.from(sign(rec, parts.expPart)), Buffer.from(parts.mac));
  }

  async function check(req) {
    const parts = cookieParts(req);
    if (!parts) return false;
    return signedBy(await record(), parts);
  }
  // Same check against a record the caller just read (blob mode: data.json, read for the request anyway).
  function checkWith(req, rec) { return signedBy(rec, cookieParts(req)); }
  // Blob mode, for requests that read data.json anyway: decide from the cached record even when it is older
  // than recordCacheMs, without a read of its own. { ok, confirm }: confirm = true means the record was old,
  // so the caller must checkWith() the fresh record it reads before it returns or writes anything.
  async function checkLazy(req) {
    const parts = cookieParts(req);
    if (!parts) return { ok: false, confirm: false };
    if (cache) {
      const fresh = now() - cache.at < recordCacheMs;
      if (signedBy(cache.rec, parts)) return { ok: true, confirm: !fresh };
      if (fresh) return { ok: false, confirm: false };
    }
    return { ok: signedBy(await record(true), parts), confirm: false };
  }

  async function status(req) {
    const rec = await record();
    return { hosted: true, claimed: !!rec, authed: rec ? await check(req) : false };
  }

  async function limit(req) {
    const n = await store.rateHit(clientIp(req, trustProxy));
    if (n > RATE_MAX) throw new AuthError(429, 'Too many tries. Wait 10 minutes, then try again.');
  }

  function validPass(p) {
    if (typeof p !== 'string' || [...p].length < PASS_MIN) throw new AuthError(400, 'Use at least ' + PASS_MIN + ' characters');
    if ([...p].length > PASS_MAX) throw new AuthError(400, 'Use at most ' + PASS_MAX + ' characters');
    return p;
  }

  // First run: the first passcode set wins (SET NX). Returns a Set-Cookie value.
  async function setup(req, body) {
    await limit(req);
    const pass = validPass(body.passcode);
    if (await record(true)) throw new AuthError(409, 'A host passcode is already set. Sign in instead.');
    const rec = await makeRecord(pass);
    if (!(await store.claimAuth(rec))) { cache = null; throw new AuthError(409, 'A host passcode is already set. Sign in instead.'); }
    cache = { rec, at: now() };
    return cookieFor(rec);
  }

  async function login(req, body) {
    await limit(req);
    const rec = await record(true);
    if (!rec) throw new AuthError(409, 'No host passcode is set yet');
    if (!(await passMatches(rec, body.passcode))) throw new AuthError(403, "That passcode isn't right");
    return cookieFor(rec);
  }

  // Changing the passcode also rotates the cookie secret: every other signed-in browser is signed out.
  async function change(req, body) {
    await limit(req);
    const rec = await record(true);
    if (!rec) throw new AuthError(409, 'No host passcode is set yet');
    if (!(await passMatches(rec, body.current))) throw new AuthError(403, "The current passcode isn't right");
    const next = validPass(body.next);
    const fresh = await makeRecord(next);
    await store.setAuth(fresh);
    cache = { rec: fresh, at: now() };
    return cookieFor(fresh);
  }

  return { check, checkWith, checkLazy, status, setup, login, change, clearCookie, COOKIE };
}

module.exports = { createAuth, parseCookies, clientIp, trustProxyFromEnv, AuthError };

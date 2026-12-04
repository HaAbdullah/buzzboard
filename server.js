'use strict';
// Buzzboard server - zero dependencies in local mode. Node >= 18.
//   node server.js            (PORT env var, default 3000; BUZZBOARD_DATA env var, default ./data)
// Three modes, same code:
//   local  - games/uploads on disk, live games in memory (default)
//   blob   - hosted on Vercel: games/uploads/passcode in a private Vercel Blob store, live games in the
//            memory of the function instance that holds the host's stream (host-authority protocol,
//            lib/live-blob.js). Active when BLOB_READ_WRITE_TOKEN is set and no Redis credentials are.
//            Needs the @vercel/blob package (loaded only in this mode).
//   redis  - hosted: everything in Upstash Redis over REST; active when UPSTASH_REDIS_REST_URL + _TOKEN
//            (or KV_REST_API_URL + KV_REST_API_TOKEN) are set. Wins over blob mode.
// "hosted" below means blob or redis. See PROTOCOL.md for the API contract and README.md for hosting.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const storeLib = require('./lib/store');
const S = require('./lib/session');
const { createRedis, credentialsFromEnv } = require('./lib/redis');
const { createHostedStore } = require('./lib/hosted-store');
const { createLocalLive, safeEqual } = require('./lib/live-local');
const { createHostedLive } = require('./lib/live-hosted');
const { createAuth } = require('./lib/auth');
const { createBlobStore } = require('./lib/blob-store');
const { createBlobLive } = require('./lib/live-blob');
const { createVercelBlobAdapter, createMemoryBlobAdapter } = require('./lib/blob-adapter');

const PUBLIC_DIR = path.join(__dirname, 'public');
const SEED_DIR = path.join(__dirname, 'data', 'games');
const GAME_BODY_LIMIT = 2 * 1024 * 1024;
const SMALL_BODY_LIMIT = 256 * 1024;
const UPLOAD_LIMIT = 25 * 1024 * 1024;
const HOSTED_UPLOAD_LIMIT = 4 * 1024 * 1024; // Vercel refuses request bodies over 4.5 MB
const RESTORE_BODY_LIMIT = 4400 * 1024;      // blob mode: snapshot + game + team photos, under Vercel's 4.5 MB
// Editor autosave pacing (GET /api/info). Blob mode saves less often: every save is a Blob write.
// Blob mode: wait 20 s after the last edit (at most 2 min after the first unsaved one), and never sooner than
// 60 s after the last save (saveMinGapMs), so 30 minutes of editing are at most ~30 automatic saves (the
// editor still saves at once on Save now, Ctrl+S, Play, Preview, Print, Back and when the page is left).
const SAVE_PACING = {
  default: { saveDebounceMs: 700, saveMaxWaitMs: 0, saveMinGapMs: 0 },
  blob: { saveDebounceMs: 20000, saveMaxWaitMs: 120000, saveMinGapMs: 60000 },
};
const FAKE_BLOB_TOKEN = 'fake-blob-token-for-local-testing-only';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
};

// Upload allow-list: Content-Type -> extension. SVG is deliberately not allowed.
const UPLOAD_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.weba',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

const PAGE_ROUTES = [
  [/^\/$/, 'index.html'],
  [/^\/creator\/[^/]+\/?$/, 'creator.html'],
  [/^\/host\/[^/]+\/?$/, 'host.html'],
  [/^\/join\/?$/, 'join.html'],
  [/^\/join\/[0-9]{4}\/?$/, 'join.html'],
  [/^\/play\/[^/]+\/?$/, 'play.html'],
  [/^\/print\/[^/]+\/?$/, 'print.html'],
  [/^\/login\/?$/, 'login.html'],
];

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function lanAddresses() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      const fam = typeof a.family === 'string' ? a.family : (a.family === 4 ? 'IPv4' : 'IPv6');
      if (fam !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      out.push(a.address);
    }
  }
  const score = (ip) => ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  return out.sort((a, b) => score(a) - score(b));
}

const firstHeader = (v) => String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();

// Public origin as the browser sees it (hosted mode, behind Vercel's proxy).
function publicOrigin(req) {
  let proto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
  if (proto !== 'http' && proto !== 'https') proto = req.socket && req.socket.encrypted ? 'https' : 'http';
  let host = firstHeader(req.headers['x-forwarded-host']) || firstHeader(req.headers.host);
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/.test(host)) host = 'localhost';
  return proto + '://' + host;
}

// Byte range for a body of `size` bytes: { start, end, status } or null when unsatisfiable.
function parseRange(range, size) {
  let start = 0, end = size - 1, status = 200;
  if (range && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    if (m[1] === '') { start = Math.max(0, size - Number(m[2])); }
    else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
    if (start > end || start >= size) return null;
    status = 206;
  }
  return { start, end, status };
}

const isApiPath = (p) => (p.startsWith('/api/') && !/^\/api\/index(\.js)?\/?$/.test(p)) || p.startsWith('/uploads/');

// The path the browser asked for. On Vercel every /api/* and /uploads/* request is rewritten to
// /api/index; depending on the platform version req.url may show either path, so fall back to the
// original-URL headers and finally to the "__path" query parameter set by vercel.json.
function resolveRequestUrl(req, hosted) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (!hosted || isApiPath(url.pathname)) return url;
  for (const h of ['x-vercel-original-url', 'x-forwarded-uri', 'x-matched-path']) {
    const v = firstHeader(req.headers[h]);
    if (!v) continue;
    let u;
    try { u = new URL(v, 'http://localhost'); } catch { continue; }
    if (!isApiPath(u.pathname)) continue;
    if (!u.search) for (const [k, val] of url.searchParams) if (k !== '__path') u.searchParams.append(k, val);
    return u;
  }
  const p = url.searchParams.get('__path');
  if (p) {
    let u;
    try { u = new URL(p.startsWith('/') ? p : '/' + p, 'http://localhost'); } catch { return url; }
    if (isApiPath(u.pathname)) {
      for (const [k, val] of url.searchParams) if (k !== '__path') u.searchParams.append(k, val);
      return u;
    }
  }
  return url;
}

// Blob mode settings from the environment: { token } for the real store, { token, adapter } for the
// test-only in-memory fake (BUZZBOARD_FAKE_BLOB=1, ignored on Vercel so it can never be on in production).
function blobFromEnv(env = process.env) {
  if (env.BLOB_READ_WRITE_TOKEN) return { token: env.BLOB_READ_WRITE_TOKEN };
  if (env.BUZZBOARD_FAKE_BLOB === '1' && !env.VERCEL) return { token: FAKE_BLOB_TOKEN, fake: true };
  return null;
}

/**
 * createApp(opts) -> { handler(req, res), server, start(), stop(), info(), hosted, mode, ... }
 * opts:
 *   port, dataDir, now                 local + hosted
 *   redis: { url, token } | null       force redis mode (object) or not (null); default: from env
 *   blob: { token, adapter? } | null   force blob mode (object; adapter = a lib/blob-adapter.js style
 *                                      object, e.g. the in-memory fake) or not (null). Default: from env
 *                                      (BLOB_READ_WRITE_TOKEN) unless redis is set; redis: null without
 *                                      blob keeps the documented "force local" meaning.
 *   prefix                             Redis key prefix (default BUZZBOARD_PREFIX or "bb")
 *   seedDir                            bundled games imported on first hosted use (default data/games)
 *   live: { loopMs, streamLifetimeMs, seenRefreshMs, seenReadMs, seenTtlS, heartbeatMs }  hosted timing
 *   streamLifetimeMs                   local mode: end streams with "bye" after this long (default off)
 *   trustProxy                         hosted: believe X-Forwarded-For for the login rate limit
 *                                      (default: on when VERCEL or TRUST_PROXY=1 is set)
 */
function createApp(opts = {}) {
  const creds = opts.redis !== undefined ? opts.redis : credentialsFromEnv();
  const redisMode = !!(creds && creds.url && creds.token);
  let blobCfg = null;
  if (!redisMode) {
    if (opts.blob !== undefined) blobCfg = opts.blob;
    else if (opts.redis === undefined) blobCfg = blobFromEnv();
  }
  const blobMode = !!(blobCfg && blobCfg.token);
  const mode = redisMode ? 'redis' : blobMode ? 'blob' : 'local';
  const hosted = mode !== 'local';
  let port = opts.port !== undefined ? opts.port : Number(process.env.PORT || 3000);
  const now = opts.now || (() => Date.now());
  const uploadLimit = hosted ? HOSTED_UPLOAD_LIMIT : UPLOAD_LIMIT;

  // ---------- storage + live sessions ----------
  let games, saveUpload, getUpload = null, live, auth = null, hostedStore = null, blobStore = null, store = null, uploadsDir = null;
  if (blobMode) {
    const adapter = blobCfg.adapter || (blobCfg.fake ? createMemoryBlobAdapter() : createVercelBlobAdapter({ token: blobCfg.token }));
    if (blobCfg.fake && !blobCfg.adapter) console.warn('[buzzboard] BUZZBOARD_FAKE_BLOB=1: blob mode with an in-memory fake store (testing only, nothing is kept)');
    blobStore = createBlobStore({ adapter, seedDir: opts.seedDir || SEED_DIR, now });
    games = blobStore.games;
    saveUpload = (name, type, buf) => blobStore.saveUpload(name, type, buf);
    getUpload = (name) => blobStore.getUpload(name);
    auth = createAuth(Object.assign({
      store: blobStore, now, recordSecret: false, recordCacheMs: 60000,
      // Changing the passcode makes a new salt, so every old cookie stops working.
      signingKey: (rec) => (rec && rec.salt ? crypto.createHmac('sha256', String(blobCfg.token)).update('bb-cookie-v1:' + rec.salt).digest() : null),
    }, opts.trustProxy !== undefined ? { trustProxy: !!opts.trustProxy } : {}));
  } else if (redisMode) {
    const redis = createRedis({ url: creds.url, token: creds.token, fetchImpl: opts.fetch });
    hostedStore = createHostedStore({ redis, prefix: opts.prefix || process.env.BUZZBOARD_PREFIX || 'bb', seedDir: opts.seedDir || SEED_DIR, lockWaitMs: opts.lockWaitMs, seedWaitMs: opts.seedWaitMs });
    games = hostedStore.games;
    saveUpload = (name, type, buf) => hostedStore.saveUpload(name, type, buf);
    getUpload = (name) => hostedStore.getUpload(name);
    auth = createAuth(Object.assign({ store: hostedStore, now }, opts.trustProxy !== undefined ? { trustProxy: !!opts.trustProxy } : {}));
  } else {
    const dataDir = opts.dataDir || process.env.BUZZBOARD_DATA || path.join(__dirname, 'data');
    store = storeLib.createStore(dataDir);
    uploadsDir = store.uploadsDir;
    games = {
      list: async () => store.list(),
      get: async (id) => store.get(id),
      create: async (p) => store.create(p),
      update: async (id, g) => store.update(id, g),
      remove: async (id) => store.remove(id),
      duplicate: async (id) => store.duplicate(id),
    };
    saveUpload = (name, type, buf) => fs.promises.writeFile(path.join(uploadsDir, name), buf);
  }
  const joinInfo = () => info();
  // BUZZBOARD_POLL_MS (hosted): how often each instance checks Redis for changes while streams are open.
  const pollMs = Number(process.env.BUZZBOARD_POLL_MS);
  const liveOptions = Object.assign({}, pollMs >= 200 && pollMs <= 5000 ? { loopMs: pollMs } : {}, opts.live || {});
  if (redisMode) live = createHostedLive({ store: hostedStore, now, joinInfo, options: liveOptions });
  else if (blobMode) live = createBlobLive({ now, joinInfo, secret: blobCfg.token, options: opts.live || {} });
  else live = createLocalLive({ now, joinInfo, streamLifetimeMs: opts.streamLifetimeMs || 0 });
  const RETRY_BODY = { error: 'Reconnecting…', retry: true };
  const isRetry = (x) => !!(x && x.retry === true);

  // ---------- helpers ----------
  function send(res, status, body, headers = {}) {
    if (res.headersSent) { try { res.end(); } catch {} return; }
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }, headers));
    res.end(data);
  }
  const fail = (res, status, error, extra) => send(res, status, Object.assign({ error }, extra || {}));

  // Vercel (with its Node helpers on) may have parsed the body already: use req.body when it is set.
  // Its body getter throws on malformed JSON: that is the client's mistake (400), not a server error.
  function preParsedBody(req) {
    let b;
    try { b = req.body; } catch { throw new HttpError(400, 'Request body must be a JSON object'); }
    if (b === undefined) return undefined;
    if (b === null) return Buffer.alloc(0);
    if (Buffer.isBuffer(b)) return b;
    if (b instanceof Uint8Array) return Buffer.from(b);
    if (typeof b === 'string') return Buffer.from(b, 'utf8');
    if (typeof b === 'object') return Buffer.from(JSON.stringify(b), 'utf8');
    return Buffer.from(String(b), 'utf8');
  }

  function readBody(req, limit) {
    const pre = preParsedBody(req);
    if (pre !== undefined) {
      return pre.length > limit ? Promise.reject(new HttpError(413, 'That is too big')) : Promise.resolve(pre);
    }
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (declared && declared > limit) {
        reject(new HttpError(413, 'That is too big'));
        req.resume();
        return;
      }
      const chunks = [];
      let size = 0, done = false;
      req.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > limit) {
          done = true;
          reject(new HttpError(413, 'That is too big'));
          req.resume();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
      req.on('error', (e) => { if (!done) { done = true; reject(e); } });
    });
  }

  async function readJson(req, limit = SMALL_BODY_LIMIT) {
    const buf = await readBody(req, limit);
    if (buf.length === 0) return {};
    try {
      const v = JSON.parse(buf.toString('utf8'));
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      return v;
    } catch {
      throw new HttpError(400, 'Request body must be a JSON object');
    }
  }

  // Discard an unread body. Never touches req.body (with Vercel's helpers that getter parses the body).
  function drain(req) { try { if (!req.readableEnded) req.resume(); } catch {} }

  function info(req) {
    const pacing = SAVE_PACING[mode] || SAVE_PACING.default;
    if (hosted) {
      const origin = req ? publicOrigin(req) : '';
      return Object.assign({ name: 'Buzzboard', hosted: true, mode, maxUploadBytes: uploadLimit, port: null, lanUrls: [], preferredUrl: origin }, pacing);
    }
    const ips = lanAddresses();
    const lanUrls = ips.map((ip) => 'http://' + ip + ':' + port);
    return Object.assign({ name: 'Buzzboard', hosted: false, mode, maxUploadBytes: uploadLimit, port, lanUrls, preferredUrl: lanUrls[0] || 'http://localhost:' + port }, pacing);
  }

  // ---------- static ----------
  function serveFile(req, res, file, extraHeaders = {}) {
    fs.stat(file, (e, st) => {
      if (e || !st.isFile()) return notFoundPage(req, res);
      const ext = path.extname(file).toLowerCase();
      const type = MIME[ext] || 'application/octet-stream';
      const headers = Object.assign({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' }, extraHeaders);
      if (['.html', '.js', '.mjs', '.css', '.json'].includes(ext)) headers['Cache-Control'] = 'no-cache';
      else if (!headers['Cache-Control']) headers['Cache-Control'] = 'public, max-age=3600';
      const r = parseRange(req.headers.range, st.size);
      if (!r) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + st.size });
        return res.end();
      }
      const { start, end, status } = r;
      if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
      headers['Content-Length'] = st.size === 0 ? 0 : end - start + 1;
      res.writeHead(status, headers);
      if (req.method === 'HEAD' || st.size === 0) return res.end();
      fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
    });
  }

  // Same as serveFile, for a buffer held in memory (hosted uploads).
  function serveBuffer(req, res, buf, type, extraHeaders = {}) {
    const headers = Object.assign({ 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes' }, extraHeaders);
    const r = parseRange(req.headers.range, buf.length);
    if (!r) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length });
      return res.end();
    }
    const { start, end, status } = r;
    if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + buf.length;
    const body = buf.length === 0 ? buf : buf.subarray(start, end + 1);
    headers['Content-Length'] = body.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function notFoundPage(req, res) {
    const body = 'Not found';
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // Resolve a URL path inside root, or null if it escapes / is malformed.
  function resolveInside(root, urlPath) {
    let decoded;
    try { decoded = decodeURIComponent(urlPath); } catch { return null; }
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes(':')) return null;
    if (decoded.split('/').some((seg) => seg === '..')) return null;
    const full = path.resolve(root, '.' + path.posix.normalize('/' + decoded));
    const rootResolved = path.resolve(root);
    if (full !== rootResolved && !full.startsWith(rootResolved + path.sep)) return null;
    return full;
  }

  const UPLOAD_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;
  const uploadKey = blobMode ? crypto.createHmac('sha256', String(blobCfg.token)).update('bb-upload-v1').digest() : null;
  const uploadTag = (stem) => crypto.createHmac('sha256', uploadKey).update(stem).digest('hex').slice(0, 12);
  const TAGGED_UPLOAD_RE = /^([a-z0-9]{1,16}-[0-9a-f]{16})-([0-9a-f]{12})\.[a-z0-9]{2,5}$/;
  function uploadNameOk(name) {
    const m = TAGGED_UPLOAD_RE.exec(name);
    if (!m) return false;
    const want = Buffer.from(uploadTag(m[1])), got = Buffer.from(m[2]);
    return want.length === got.length && crypto.timingSafeEqual(want, got);
  }
  function uploadMissing(req, res) {
    // Let the edge remember a miss for a minute, so repeats never reach the function (or Blob).
    if (!res.headersSent) res.setHeader('CDN-Cache-Control', 'public, max-age=60');
    return notFoundPage(req, res);
  }

  async function serveUpload(req, res, pathname) {
    const name = pathname.slice('/uploads/'.length);
    if (!UPLOAD_NAME_RE.test(name) || name.includes('..')) return notFoundPage(req, res);
    if (!hosted) {
      return serveFile(req, res, path.join(uploadsDir, name), {
        'Cache-Control': 'public, max-age=86400',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
    }
    if (blobMode && !uploadNameOk(name)) return uploadMissing(req, res);
    const up = await getUpload(name);
    if (!up) return blobMode ? uploadMissing(req, res) : notFoundPage(req, res);
    const type = MIME[path.extname(name).toLowerCase()] || up.type || 'application/octet-stream';
    const headers = {
      'Cache-Control': 'public, max-age=31536000, immutable', // names are random and never reused
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    // Blob mode: let Vercel's edge cache keep it, so each file is read from Blob (and through the function) rarely.
    if (blobMode) headers['CDN-Cache-Control'] = 'public, max-age=31536000, immutable';
    return serveBuffer(req, res, up.buf, type, headers);
  }

  function serveStatic(req, res, pathname) {
    for (const [re, file] of PAGE_ROUTES) {
      if (re.test(pathname)) return serveFile(req, res, path.join(PUBLIC_DIR, file));
    }
    if (pathname.startsWith('/uploads/')) return serveUpload(req, res, pathname);
    const file = resolveInside(PUBLIC_DIR, pathname);
    if (!file) return notFoundPage(req, res);
    return serveFile(req, res, file);
  }

  // ---------- API ----------
  function dec(x) { try { return decodeURIComponent(x); } catch { return ''; } }

  // Hosted mode: game editing, uploads and starting games need the host passcode cookie.
  function needsHost(p, m) {
    return p === '/api/games' || p.startsWith('/api/games/') || (p === '/api/uploads' && m === 'POST') || (p === '/api/sessions' && m === 'POST');
  }

  async function authApi(req, res, p, m) {
    if (p === '/api/auth') {
      if (m !== 'GET') return fail(res, 405, 'Method not allowed');
      if (!hosted) return send(res, 200, { hosted: false, claimed: false, authed: true });
      return send(res, 200, await auth.status(req));
    }
    if (m !== 'POST') return fail(res, 405, 'Method not allowed');
    if (!hosted) { drain(req); return fail(res, 404, 'Host passcodes are only used on the hosted site'); }
    const body = await readJson(req);
    let cookie;
    if (p === '/api/auth/setup') cookie = await auth.setup(req, body);
    else if (p === '/api/auth/login') cookie = await auth.login(req, body);
    else if (p === '/api/auth/change') cookie = await auth.change(req, body);
    else if (p === '/api/auth/logout') cookie = auth.clearCookie();
    else return fail(res, 404, 'Not found');
    return send(res, 200, { ok: true, authed: p !== '/api/auth/logout' }, { 'Set-Cookie': cookie });
  }

  async function api(req, res, url) {
    const p = url.pathname;
    const m = req.method;
    let mm;

    if (p === '/api/info') {
      if (m !== 'GET') return fail(res, 405, 'Method not allowed');
      return send(res, 200, info(req));
    }
    if (p === '/api/auth' || p.startsWith('/api/auth/')) return authApi(req, res, p, m);

    // Blob mode: calls that read data.json anyway check the cookie against the cached passcode record even
    // when it is old, and confirm it against the record they read (guard) before answering or writing:
    // no extra Blob read per editor save.
    let opt = {};
    if (hosted && needsHost(p, m)) {
      const lazy = blobMode && (p === '/api/games' || p.startsWith('/api/games/') || p === '/api/sessions');
      const a = lazy ? await auth.checkLazy(req) : { ok: await auth.check(req), confirm: false };
      if (!a.ok) {
        drain(req);
        return fail(res, 401, 'Sign in with the host passcode first', { auth: true });
      }
      if (a.confirm) {
        opt = { guard: (data) => {
          if (!auth.checkWith(req, data.auth)) throw Object.assign(new HttpError(401, 'Sign in with the host passcode first'), { extra: { auth: true } });
        } };
      }
    }

    if (p === '/api/games') {
      if (m === 'GET') return send(res, 200, await games.list(opt));
      if (m === 'POST') {
        const body = await readJson(req, GAME_BODY_LIMIT);
        return send(res, 201, await games.create(body, opt));
      }
      return fail(res, 405, 'Method not allowed');
    }
    if ((mm = /^\/api\/games\/([^/]+)\/duplicate$/.exec(p))) {
      if (m !== 'POST') return fail(res, 405, 'Method not allowed');
      return send(res, 201, await games.duplicate(dec(mm[1]), opt));
    }
    if ((mm = /^\/api\/games\/([^/]+)$/.exec(p))) {
      const id = dec(mm[1]);
      if (!storeLib.isValidId(id)) return fail(res, 400, 'Invalid game id');
      if (m === 'GET') return send(res, 200, await games.get(id, opt));
      if (m === 'PUT') {
        const body = await readJson(req, GAME_BODY_LIMIT);
        return send(res, 200, await games.update(id, body, opt));
      }
      if (m === 'DELETE') { await games.remove(id, opt); return send(res, 200, { ok: true }); }
      return fail(res, 405, 'Method not allowed');
    }

    if (p === '/api/uploads') {
      if (m !== 'POST') return fail(res, 405, 'Method not allowed');
      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      const ext = UPLOAD_TYPES[ct];
      if (!ext) { drain(req); return fail(res, 415, 'That file type is not supported. Use an image, audio file, or MP4/WebM video.'); }
      const buf = await readBody(req, uploadLimit).catch((e) => {
        if (e.status === 413) throw new HttpError(413, hosted ? 'Files can be up to 4 MB on the hosted site' : 'Files can be up to 25 MB');
        throw e;
      });
      if (buf.length === 0) return fail(res, 400, 'The file is empty');
      const stem = Date.now().toString(36) + '-' + crypto.randomBytes(8).toString('hex');
      // Blob mode: the name carries a short HMAC tag, so GET /uploads/<made-up name> is refused before it
      // costs a Blob read (the monthly read budget is small).
      const name = stem + (blobMode ? '-' + uploadTag(stem) : '') + ext;
      await saveUpload(name, MIME[ext] || ct, buf);
      return send(res, 201, { url: '/uploads/' + name });
    }

    if (p === '/api/sessions') {
      if (m !== 'POST') return fail(res, 405, 'Method not allowed');
      const body = await readJson(req);
      if (!storeLib.isValidId(body.gameId)) return fail(res, 400, 'Invalid game id');
      if (!S.MODES.includes(body.mode)) return fail(res, 400, 'mode must be "phones" or "manual"');
      const game = await games.get(body.gameId, opt);
      const hostKey = crypto.randomBytes(16).toString('hex');
      const origin = hosted ? publicOrigin(req) : null;
      const s = await live.create((code) => {
        const sess = S.createSession(game, body.mode, now(), { code, hostKey });
        if (origin) sess.joinUrl = origin + '/join?code=' + code;
        return sess;
      });
      const out = { code: s.code, hostKey };
      // Blob mode: the host page keeps the signed snapshot (and the board) as the backup of this game.
      if (live.snapshot) Object.assign(out, live.snapshot(s.code));
      return send(res, 201, out);
    }

    if ((mm = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(p))) {
      const code = dec(mm[1]);
      const sub = mm[2] || '';

      const epochQ = url.searchParams.get('epoch');
      if (sub === '') {
        if (m !== 'GET') return fail(res, 405, 'Method not allowed');
        const s = await live.get(code, { epoch: epochQ, esig: url.searchParams.get('esig'), gid: url.searchParams.get('gid') });
        if (isRetry(s)) return send(res, 503, RETRY_BODY);
        if (!s) return send(res, 200, { exists: false });
        const out = { exists: true, code: s.code, title: s.game.title, theme: s.game.theme, phase: s.phase, mode: s.mode, teamCount: s.teams.length };
        // Blob mode: the epoch of the copy that answered (a phone whose stream is on an instance whose lease is out
        // asks this to find out whether another instance serves the game now).
        if (live.liveTag) Object.assign(out, live.liveTag(code));
        // Optional credential check for the join page's "Continue as <name>" offer.
        const qp = url.searchParams.get('playerId');
        if (qp !== null) {
          const ok = S.authPlayer(s, qp, url.searchParams.get('token'));
          out.player = ok ? { valid: true, name: s.teams.find((t) => t.id === qp).name } : { valid: false };
        }
        return send(res, 200, out);
      }
      if (sub === '/events') {
        if (m !== 'GET') return fail(res, 405, 'Method not allowed');
        return live.openEvents(req, res, code, url.searchParams);
      }
      let am;
      if ((am = /^\/avatars\/([A-Za-z0-9_-]{1,32})$/.exec(sub))) {
        if (m !== 'GET') return fail(res, 405, 'Method not allowed');
        const data = await live.avatar(code, am[1]);
        if (isRetry(data)) return send(res, 503, RETRY_BODY);
        const dm = data && /^data:(image\/[a-z]+);base64,(.*)$/.exec(data);
        if (!dm) return fail(res, 404, 'No photo');
        const buf = Buffer.from(dm[2], 'base64');
        res.writeHead(200, { 'Content-Type': dm[1], 'Content-Length': buf.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
        return res.end(buf);
      }
      const gone = () => fail(res, 404, 'This game has ended or the code is wrong');
      const blobOnly = sub === '/restore' || sub === '/ping';
      if (sub === '/join' || sub === '/player' || sub === '/host' || (blobOnly && blobMode)) {
        if (m !== 'POST') return fail(res, 405, 'Method not allowed');
      } else {
        return fail(res, 404, 'Not found');
      }
      if (!/^[0-9]{4}$/.test(code)) { drain(req); return gone(); }
      const body = await readJson(req, sub === '/restore' ? RESTORE_BODY_LIMIT : SMALL_BODY_LIMIT);
      const ctx = { epoch: body.epoch, esig: body.esig, gid: body.gid };
      // Blob mode: a host action names the attachment the host screen shows (aid) and carries the host key.
      if (sub === '/host') Object.assign(ctx, { key: body.key, aid: body.aid });

      if (blobOnly) {
        const r = sub === '/restore' ? await live.restore(code, body) : await live.ping(code, body);
        if (isRetry(r)) return send(res, 503, RETRY_BODY);
        if (r.status) return fail(res, r.status, r.error);
        return send(res, 200, r);
      }

      if (sub === '/join') {
        const token = crypto.randomBytes(16).toString('hex');
        const out = await live.mutate(code, (s, t) => S.joinPlayer(s, { name: body.name, avatar: body.avatar, token }, t), ctx);
        if (isRetry(out)) return send(res, 503, RETRY_BODY);
        if (!out) return gone();
        if (!out.r.ok) return fail(res, out.r.status, out.r.error);
        const joined = { playerId: out.r.team.id, token, name: out.r.team.name };
        if (live.gameId) joined.gid = live.gameId(code); // blob mode: phones send it back (see lib/live-blob.js)
        return send(res, 201, joined);
      }
      if (sub === '/player') {
        const out = await live.mutate(code, (s, t) => {
          if (!S.authPlayer(s, body.playerId, body.token)) return { ok: false, status: 403, error: 'Your team is no longer in this game' };
          return S.applyPlayerAction(s, body.playerId, body, t);
        }, ctx);
        if (isRetry(out)) return send(res, 503, RETRY_BODY);
        if (!out) return gone();
        if (!out.r.ok) return fail(res, out.r.status, out.r.error);
        return send(res, 200, Object.assign({}, out.r, { state: await live.playerView(out.s, body.playerId, now()) }));
      }
      // sub === '/host'
      const out = await live.mutate(code, (s, t) => {
        if (!safeEqual(body.key || '', s.hostKey)) return { ok: false, status: 403, error: 'Host key is not valid' };
        return S.applyHostAction(s, body, t);
      }, ctx);
      if (isRetry(out)) return send(res, 503, RETRY_BODY);
      if (!out) return gone();
      if (!out.r.ok) return fail(res, out.r.status, out.r.error);
      return send(res, 200, Object.assign({}, out.r, { state: await live.hostView(out.s, now()) }));
    }

    return fail(res, 404, 'Not found');
  }

  async function handler(req, res) {
    let url;
    try { url = resolveRequestUrl(req, hosted); } catch { return fail(res, 400, 'Bad request'); }
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
      return await serveStatic(req, res, url.pathname);
    } catch (e) {
      const raw = e && (Number.isInteger(e.status) ? e.status : e.statusCode);
      const status = Number.isInteger(raw) && raw >= 400 && raw < 600 ? raw : 500;
      if (status === 500) console.error('[buzzboard]', e);
      else if (e.storage && e.cause) console.error('[buzzboard] storage unavailable (' + e.storage + '):', e.cause.message || e.cause); // the SDK's own words, for the logs
      if (res.headersSent) { try { res.end(); } catch {} return; }
      // e.storage (blob mode): the store is over its monthly limit / rate limited (lib/blob-adapter.js).
      const extra = e.extra || (e.storage ? { storage: e.storage } : undefined);
      return fail(res, status, status === 500 ? 'Something went wrong on the server' : e.message, extra);
    }
  }

  const server = http.createServer(handler);
  server.keepAliveTimeout = 65000;

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        port = server.address().port;
        live.start();
        resolve(port);
      });
    });
  }
  function stop() {
    live.stop();
    return new Promise((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }

  return {
    handler, server, start, stop, info, hosted, mode, live, games, store, hostedStore, blobStore,
    sessions: live.sessions, tickAll: live.tickAll,
  };
}

module.exports = { createApp, UPLOAD_TYPES, lanAddresses, resolveRequestUrl, publicOrigin, blobFromEnv, HOSTED_UPLOAD_LIMIT, UPLOAD_LIMIT };

if (require.main === module) {
  const app = createApp();
  app.start().then((port) => {
    const i = app.info();
    console.log('');
    console.log('  Buzzboard is running' + (app.mode === 'redis' ? ' (hosted mode: data in Redis).' : app.mode === 'blob' ? ' (blob mode: data in Vercel Blob, live games in memory).' : '.'));
    console.log('  On this computer:   http://localhost:' + port);
    if (app.hosted) {
      console.log('  Phones join at the public address of this site + /join');
    } else if (i.lanUrls.length) {
      console.log('  Phones join at:     ' + i.preferredUrl + '/join');
      for (const u of i.lanUrls.slice(1)) console.log('  (other addresses:   ' + u + '/join)');
    } else {
      console.log('  No network found - connect to Wi-Fi or a hotspot so phones can join.');
    }
    console.log('  Press Ctrl+C to stop.');
    console.log('');
  }).catch((e) => {
    if (e.code === 'EADDRINUSE') console.error('Port ' + (process.env.PORT || 3000) + ' is already in use. Close the other Buzzboard window or set PORT to another number.');
    else console.error(e);
    process.exit(1);
  });
}

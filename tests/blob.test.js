'use strict';
// Blob mode (Vercel Blob + in-memory live games, host-authority protocol).
// Serverless reality is simulated with several separate app instances that share nothing but an in-memory
// fake Blob store, a "router" that sends every request to a random instance (seeded PRNG), and small test
// clients that follow the same retry / epoch / restore rules as the browser code (public/js/common.js,
// host.js, play.js). No network beyond 127.0.0.1.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');
const { createMemoryBlobAdapter } = require('../lib/blob-adapter');
const { createBlobStore } = require('../lib/blob-store');
const storeLib = require('../lib/store');

const TOKEN = 'vercel_blob_rw_test_token';
const PASS = 'correct horse battery';
const FWD = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'buzz.example.test' };
const SEED = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-blob-seed-'));
const SECRET_ANSWER = 'Zanzibar-SECRET';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const seedGame = storeLib.normalizeGame({
  id: 'seed-quiz', title: 'Seed quiz',
  rounds: [{
    categories: [
      { name: 'Places', cards: [{ question: 'Island off Tanzania?', answer: SECRET_ANSWER, timeLimit: 30 }, { question: 'Q2', answer: 'A2' }, { question: 'Q3', answer: 'A3' }] },
      { name: 'Things', cards: [{ question: 'T1', answer: 'TA1', timeLimit: 0 }, { question: 'T2', answer: 'TA2' }, { question: 'T3', answer: 'TA3' }] },
    ],
  }],
});
fs.writeFileSync(path.join(SEED, 'seed-quiz.json'), JSON.stringify(seedGame));

test.after(() => { fs.rmSync(SEED, { recursive: true, force: true }); });

// ------------------------------------------------------------------ deterministic routing
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function cluster(n, { seed = 1, live = {}, adapter } = {}) {
  const blob = adapter || createMemoryBlobAdapter();
  const net = { blob, rng: mulberry32(seed), pool: [], all: [] };
  const liveOpts = Object.assign({ tickMs: 40, unattachedGraceMs: 300, pingDemoteAfterMs: 200, streamLifetimeMs: 0 }, live);
  net.add = async (name) => {
    const app = createApp({ port: 0, blob: { token: TOKEN, adapter: blob }, seedDir: SEED, trustProxy: true, live: liveOpts });
    const port = await app.start();
    const inst = { name, app, port, dead: false };
    net.pool.push(inst); net.all.push(inst);
    return inst;
  };
  for (let i = 0; i < n; i++) await net.add(String.fromCharCode(65 + i));
  net.pick = () => net.pool[Math.floor(net.rng() * net.pool.length)];
  net.byName = (name) => net.all.find((x) => x.name === name);
  net.kill = async (inst) => { net.pool = net.pool.filter((x) => x !== inst); inst.dead = true; await inst.app.stop(); };
  net.close = async () => { for (const x of net.all) if (!x.dead) await x.app.stop(); };
  return net;
}

async function req(port, p, { method = 'GET', body, headers = {}, cookie, raw } = {}) {
  const h = Object.assign({}, headers);
  if (body !== undefined && !raw) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const res = await fetch('http://127.0.0.1:' + port + p, { method, headers: h, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const buf = Buffer.from(await res.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf; }
  const sc = res.headers.get('set-cookie');
  return { status: res.status, data, headers: res.headers, buf, cookie: sc ? sc.split(';')[0] : null };
}

// Like the browser's api(): a 503 {retry:true} is sent again (to whatever instance the router picks).
// Connection errors (an instance that just died) are retried too: the platform would route elsewhere.
async function call(net, p, opts = {}, { tries = 60, onTry, pick } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    const inst = (pick || net.pick)();
    if (onTry) onTry(inst);
    try {
      const r = await req(inst.port, p, opts);
      r.inst = inst;
      if (r.status === 503 && r.data && r.data.retry === true) { last = r; await sleep(3 + net.rng() * 12); continue; }
      return r;
    } catch (e) { last = e; await sleep(5); }
  }
  throw new Error('gave up on ' + p + ': ' + (last && (last.status || last.message)));
}

// Server-Sent Events over node:http. onEvent(name, data) for every event; resolves `done` when the stream ends.
function openStream(port, p, onEvent) {
  let buf = '', raw = '';
  let request;
  const done = new Promise((resolve) => {
    request = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk; buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          let ev = 'message', data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) ev = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          let d; try { d = JSON.parse(data); } catch { continue; }
          onEvent(ev, d);
        }
      });
      res.on('end', () => resolve());
      res.on('error', () => resolve());
      res.on('close', () => resolve());
    });
    request.on('error', () => resolve());
  });
  return { done, close: () => request.destroy(), get raw() { return raw; } };
}

const cmpER = (a, b) => (a.epoch !== b.epoch ? a.epoch - b.epoch : a.rev - b.rev);
const qs = (o) => Object.entries(o).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

// Waits for a condition re-checked whenever the client sees anything.
function waiter() {
  const ws = new Set();
  return {
    wake() { for (const w of [...ws]) if (w.pred()) { ws.delete(w); clearTimeout(w.t); w.resolve(); } },
    wait(pred, ms, what) {
      if (pred()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        w.t = setTimeout(() => { ws.delete(w); reject(new Error('timeout: ' + (what || 'condition'))); }, ms);
        ws.add(w);
      });
    },
  };
}

// ------------------------------------------------------------------ test host (same rules as host.js)
class TestHost {
  constructor(net, created) {
    this.net = net; this.code = created.code; this.key = created.hostKey;
    this.snap = created.snapshot; this.game = { hash: created.snapshot.gameHash, game: created.game };
    this.avatars = {}; this.epoch = created.snapshot.epoch; this.esig = created.snapshot.esig; this.aid = null; this.view = null;
    this.events = []; this.restores = 0; this.attachedTo = null; this.w = waiter();
    this.running = false; this.stream = null; this.forceNext = null;
    this.streamPick = () => net.pick(); // where the next host stream goes
    this.pick = () => net.pick();       // where restores and actions go
  }
  noteView(v) {
    if (!v || v.role !== 'host') return;
    if (typeof v.epoch === 'number' && v.epoch >= this.epoch) { this.epoch = v.epoch; this.esig = v.esig; }
    if (v.snapshot && cmpER(v.snapshot, this.snap) >= 0) { this.snap = v.snapshot; this.aid = v.attachId; }
    if (!this.view || v.version >= this.view.version) this.view = v;
  }
  start() { this.running = true; this.loop = this.run(); return this; }
  async stop() { this.running = false; if (this.stream) this.stream.close(); await this.loop; }
  async run() {
    while (this.running) {
      const inst = this.forceNext || this.streamPick();
      this.forceNext = null;
      const p = '/api/sessions/' + this.code + '/events?' + qs({ role: 'host', key: this.key, epoch: this.epoch, esig: this.esig, rev: this.snap.rev, sepoch: this.snap.epoch, ghash: this.game.hash });
      let outcome = 'end';
      this.stream = openStream(inst.port, p, (ev, d) => {
        this.events.push({ ev, inst: inst.name });
        if (ev === 'state') { this.attachedTo = inst; this.noteView(d); }
        else if (ev === 'game') this.game = d;
        else if (ev === 'avatar') this.avatars[d.teamId] = d;
        else outcome = ev;
        this.w.wake();
      });
      await this.stream.done;
      if (this.attachedTo === inst) this.attachedTo = null;
      this.w.wake();
      if (!this.running) break;
      if (outcome === 'need-snapshot') {
        await this.restore(this.restoreSame ? () => inst : this.pick).catch(() => sleep(20));
        if (this.restoreSame) this.forceNext = inst; // the restore landed where the stream did: go back there
      }
      else if (outcome === 'retry') await sleep(5 + this.net.rng() * 15);
      else if (outcome === 'fatal') { this.running = false; break; }
      else if (outcome !== 'bye') await sleep(10);
    }
  }
  async restore(pick = this.pick) {
    this.restores++;
    const r = await call(this.net, '/api/sessions/' + this.code + '/restore', { method: 'POST', body: { key: this.key, epoch: this.epoch, snapshot: this.snap, game: this.game.game, avatars: Object.values(this.avatars) } }, { pick });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    if (r.data.epoch >= this.epoch) { this.epoch = r.data.epoch; this.esig = r.data.esig; }
    return r.data;
  }
  async act(type, fields = {}) {
    const r = await call(this.net, '/api/sessions/' + this.code + '/host', { method: 'POST', body: Object.assign({ key: this.key, type, epoch: this.epoch, esig: this.esig }, fields) }, { pick: this.pick });
    if (r.status === 200) this.noteView(r.data.state);
    return r;
  }
  async ping(inst) {
    const r = await req((inst || this.net.pick()).port, '/api/sessions/' + this.code + '/ping', { method: 'POST', body: { key: this.key, epoch: this.epoch, rev: this.snap.rev, aid: this.aid } });
    return r.data;
  }
  waitFor(pred, ms = 4000, what) { return this.w.wait(() => !!this.view && pred(this.view), ms, what); }
  waitAttached(ms = 4000) { return this.w.wait(() => !!this.attachedTo, ms, 'host attached'); }
}

// ------------------------------------------------------------------ test phone (same rules as play.js)
class TestPlayer {
  constructor(net, code, name) {
    this.net = net; this.code = code; this.name = name; this.creds = null; this.view = null; this.epoch = 0; this.esig = null;
    this.raw = ''; this.w = waiter(); this.running = false; this.stream = null; this.on = null; this.byes = 0;
  }
  async join() {
    const r = await call(this.net, '/api/sessions/' + this.code + '/join', { method: 'POST', body: { name: this.name, avatar: null, epoch: this.epoch } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    this.creds = { playerId: r.data.playerId, token: r.data.token, gid: r.data.gid };
    assert.match(r.data.gid, /^[A-Za-z0-9_-]{16}$/);
    return this;
  }
  note(v) {
    if (!v || v.role !== 'player') return;
    if (typeof v.epoch === 'number' && v.epoch >= this.epoch) { this.epoch = v.epoch; this.esig = v.esig; }
    this.view = v;
  }
  start() { this.running = true; this.loop = this.run(); return this; }
  async stop() { this.running = false; if (this.stream) this.stream.close(); await this.loop; }
  async run() {
    while (this.running) {
      const inst = this.net.pick();
      const p = '/api/sessions/' + this.code + '/events?' + qs({ role: 'player', playerId: this.creds.playerId, token: this.creds.token, gid: this.creds.gid, epoch: this.epoch || null, esig: this.esig });
      let outcome = 'end';
      this.stream = openStream(inst.port, p, (ev, d) => {
        if (ev === 'state') { this.on = inst; this.note(d); } else outcome = ev;
        if (ev === 'bye') this.byes++;
        this.w.wake();
      });
      await this.stream.done;
      this.raw += this.stream.raw;
      if (this.on === inst) this.on = null;
      this.w.wake();
      if (outcome === 'fatal') { this.running = false; this.fatal = true; break; }
      if (outcome === 'retry') await sleep(5 + this.net.rng() * 15);
      else if (outcome !== 'bye') await sleep(10);
    }
  }
  async act(type, fields = {}) {
    const r = await call(this.net, '/api/sessions/' + this.code + '/player', { method: 'POST', body: Object.assign({ playerId: this.creds.playerId, token: this.creds.token, gid: this.creds.gid, type, epoch: this.epoch, esig: this.esig }, fields) });
    if (r.status === 200) this.note(r.data.state);
    return r;
  }
  waitFor(pred, ms = 4000, what) { return this.w.wait(() => !!this.view && pred(this.view), ms, what || this.name); }
}

async function signIn(net) {
  const inst = net.pick();
  let r = await req(inst.port, '/api/auth/setup', { method: 'POST', body: { passcode: PASS } });
  if (r.status === 409) r = await req(inst.port, '/api/auth/login', { method: 'POST', body: { passcode: PASS } });
  assert.equal(r.status, 200);
  return r.cookie;
}

async function newGame(net, cookie, { mode = 'phones', on } = {}) {
  const inst = on || net.pick();
  const r = await req(inst.port, '/api/sessions', { method: 'POST', body: { gameId: 'seed-quiz', mode }, cookie, headers: FWD });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  r.data.inst = inst;
  return r.data;
}

// ================================================================== storage
test('blob: seed import, passcode claim race and games CRUD across instances', async () => {
  const net = await cluster(2, { seed: 11 });
  const [A, B] = net.pool;
  try {
    const info = await req(A.port, '/api/info', { headers: FWD });
    assert.equal(info.data.hosted, true);
    assert.equal(info.data.mode, 'blob');
    assert.equal(info.data.maxUploadBytes, 4 * 1024 * 1024);
    assert.equal(info.data.saveDebounceMs, 20000);
    assert.equal(info.data.saveMaxWaitMs, 120000);
    assert.equal(info.data.saveMinGapMs, 60000);
    assert.deepEqual(info.data.lanUrls, []);
    assert.equal(info.data.preferredUrl, 'https://buzz.example.test');

    assert.deepEqual((await req(A.port, '/api/auth')).data, { hosted: true, claimed: false, authed: false });
    assert.equal((await req(A.port, '/api/games')).status, 401);
    assert.equal(net.blob.files.size, 0, 'reading writes nothing');

    // Two instances claim at once: exactly one wins.
    const [r1, r2] = await Promise.all([
      req(A.port, '/api/auth/setup', { method: 'POST', body: { passcode: PASS } }),
      req(B.port, '/api/auth/setup', { method: 'POST', body: { passcode: 'another passcode 2' } }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const winner = r1.status === 200 ? r1 : r2;
    const winPass = r1.status === 200 ? PASS : 'another passcode 2';
    const cookie = winner.cookie;
    assert.match(cookie, /^bb_host=/);
    const stored = JSON.parse(net.blob.files.get('bb/data.json').buf.toString('utf8'));
    assert.equal(stored.seeded, true);
    assert.ok(stored.games['seed-quiz'], 'seed games are stored with the first write');
    assert.ok(stored.auth.salt && stored.auth.hash && stored.auth.createdAt && !stored.auth.secret);

    // The cookie works on every instance (signing key = HMAC(token, salt)).
    for (const inst of [A, B]) {
      const list = await req(inst.port, '/api/games', { cookie });
      assert.equal(list.status, 200);
      assert.deepEqual(list.data.map((g) => g.id), ['seed-quiz']);
    }
    assert.equal((await req(B.port, '/api/auth', { cookie })).data.authed, true);

    // CRUD, alternating instances; concurrent creates both land (conditional write + one retry).
    const [c1, c2] = await Promise.all([
      req(A.port, '/api/games', { method: 'POST', body: { title: 'One' }, cookie }),
      req(B.port, '/api/games', { method: 'POST', body: { title: 'Two' }, cookie }),
    ]);
    assert.deepEqual([c1.status, c2.status], [201, 201]);
    const g = c1.data;
    g.title = 'One renamed';
    const up = await req(B.port, '/api/games/' + g.id, { method: 'PUT', body: g, cookie });
    assert.equal(up.status, 200);
    assert.equal((await req(A.port, '/api/games/' + g.id, { cookie })).data.title, 'One renamed');
    const dup = await req(A.port, '/api/games/' + g.id + '/duplicate', { method: 'POST', cookie });
    assert.equal(dup.status, 201);
    assert.equal(dup.data.title, 'One renamed (copy)');
    assert.equal((await req(B.port, '/api/games/' + c2.data.id, { method: 'DELETE', cookie })).status, 200);
    assert.equal((await req(A.port, '/api/games/' + c2.data.id, { cookie })).status, 404);
    assert.equal((await req(A.port, '/api/games/nope-123', { method: 'PUT', body: g, cookie })).status, 404);
    const ids = (await req(B.port, '/api/games', { cookie })).data.map((x) => x.id).sort();
    assert.deepEqual(ids, [dup.data.id, g.id, 'seed-quiz'].sort());

    // Login / change: a new salt signs new cookies, the old one stops working.
    assert.equal((await req(A.port, '/api/auth/login', { method: 'POST', body: { passcode: 'wrong wrong' } })).status, 403);
    const ch = await req(A.port, '/api/auth/change', { method: 'POST', body: { current: winPass, next: 'brand new passcode' }, cookie });
    assert.equal(ch.status, 200);
    assert.equal((await req(A.port, '/api/games', { cookie })).status, 401);
    assert.equal((await req(A.port, '/api/games', { cookie: ch.cookie })).status, 200);
    const C = await net.add('C'); // a fresh instance reads the new record
    assert.equal((await req(C.port, '/api/games', { cookie })).status, 401);
    assert.equal((await req(C.port, '/api/games', { cookie: ch.cookie })).status, 200);
  } finally { await net.close(); }
});

test('blob: store retries a conflicting write once, then gives up with 503', async () => {
  const adapter = createMemoryBlobAdapter();
  const st = createBlobStore({ adapter, seedDir: SEED });
  await st.games.create({ title: 'x' });
  // A writer that always sneaks in between our read and our write.
  const realPut = adapter.putText;
  let sneaks = 0;
  adapter.putText = async (p, s, o) => {
    if (sneaks < 2) { sneaks++; const cur = await adapter.getTextEtag(p); await realPut(p, cur.text, {}); }
    return realPut(p, s, o);
  };
  await assert.rejects(st.games.create({ title: 'y' }), (e) => e.status === 503);
  sneaks = 1; // only one interference: the retry succeeds
  const g = await st.games.create({ title: 'z' });
  assert.ok((await st.games.list()).some((x) => x.id === g.id));
});

test('blob: uploads round-trip through the function with Range, caching headers and the 4 MB cap', async () => {
  const net = await cluster(2, { seed: 5 });
  const [A, B] = net.pool;
  try {
    const cookie = await signIn(net);
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const up = await req(A.port, '/api/uploads', { method: 'POST', body: bytes, raw: true, headers: { 'Content-Type': 'image/png' }, cookie });
    assert.equal(up.status, 201);
    assert.match(up.data.url, /^\/uploads\/[a-z0-9]+-[0-9a-f]{16}-[0-9a-f]{12}\.png$/);
    assert.ok(net.blob.files.has('bb' + up.data.url.replace('/uploads/', '/uploads/')));
    const got = await req(B.port, up.data.url); // the other instance reads it from Blob
    assert.equal(got.status, 200);
    assert.deepEqual(got.buf, bytes);
    assert.equal(got.headers.get('content-type'), 'image/png');
    assert.equal(got.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(got.headers.get('cdn-cache-control'), 'public, max-age=31536000, immutable');
    const part = await req(B.port, up.data.url, { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/' + bytes.length);
    assert.deepEqual(part.buf, bytes.subarray(2, 6));
    const gets = net.blob.stats.gets;
    await req(B.port, up.data.url);
    assert.equal(net.blob.stats.gets, gets, 'served from the in-memory cache the second time');
    // Made-up names never reach Blob (each read counts against the monthly budget), and the edge may
    // remember the miss. A well-formed name with a wrong tag is refused the same way.
    const before = net.blob.stats.simple;
    for (let i = 0; i < 5; i++) {
      const miss = await req(B.port, '/uploads/nonexistent' + i + '.png');
      assert.equal(miss.status, 404);
      assert.equal(miss.headers.get('cdn-cache-control'), 'public, max-age=60');
    }
    const forged = up.data.url.replace(/-([0-9a-f]{12})\.png$/, (m, t) => '-' + (t[0] === 'a' ? 'b' : 'a') + t.slice(1) + '.png');
    assert.equal((await req(B.port, forged)).status, 404);
    assert.equal((await req(B.port, up.data.url.replace(/\.png$/, '.jpg'))).status, 404, 'tag checked, then a real miss');
    assert.equal(net.blob.stats.simple, before + 1, 'only the correctly tagged miss cost a read');
    assert.equal((await req(B.port, up.data.url.replace(/\.png$/, '.jpg'))).status, 404);
    assert.equal(net.blob.stats.simple, before + 1, 'and a repeat is answered from the miss cache');
    const big = await req(A.port, '/api/uploads', { method: 'POST', body: Buffer.alloc(4 * 1024 * 1024 + 1), raw: true, headers: { 'Content-Type': 'video/mp4' }, cookie });
    assert.equal(big.status, 413);
    assert.match(big.data.error, /4 MB/);
    assert.equal((await req(A.port, '/api/uploads', { method: 'POST', body: Buffer.from('<svg/>'), raw: true, headers: { 'Content-Type': 'image/svg+xml' }, cookie })).status, 415);
    assert.equal((await req(A.port, '/api/uploads', { method: 'POST', body: bytes, raw: true, headers: { 'Content-Type': 'image/png' } })).status, 401);
  } finally { await net.close(); }
});

// ================================================================== live games
test('blob live: create on A, host lands on B -> need-snapshot -> restore -> attached; 8 phones join via random routing', async () => {
  const net = await cluster(2, { seed: 42 });
  const [A, B] = net.pool;
  const players = [];
  let host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie, { on: A });
    assert.match(created.code, /^\d{4}$/);
    assert.equal(created.snapshot.code, created.code);
    assert.equal(created.snapshot.rev, 1);
    assert.equal(created.snapshot.epoch, 0);
    assert.ok(created.snapshot.sig && created.game && created.game.id === 'seed-quiz');
    assert.equal(created.snapshot.state.game, undefined, 'the board travels separately');

    // Nothing is attached yet: phones and status checks are told to retry, never "game over".
    const early = await req(B.port, '/api/sessions/' + created.code);
    assert.equal(early.status, 503);
    assert.deepEqual(early.data, { error: 'Reconnecting…', retry: true });
    assert.equal((await req(A.port, '/api/sessions/' + created.code + '/join', { method: 'POST', body: { name: 'x' } })).status, 503);

    host = new TestHost(net, created);
    host.forceNext = B; // B has never heard of this game
    host.start();
    await host.waitAttached();
    assert.ok(host.restores >= 1, 'restored from the host snapshot');
    const ev = host.events.map((e) => e.inst + ':' + e.ev);
    assert.equal(ev[0], 'B:need-snapshot');
    assert.ok(host.events.some((e) => e.ev === 'state'));
    assert.ok(host.view.epoch >= 1);
    assert.equal(host.view.joinUrl, 'https://buzz.example.test/join?code=' + created.code);

    for (let i = 0; i < 8; i++) players.push(new TestPlayer(net, created.code, 'Team ' + (i + 1)));
    await Promise.all(players.map((p) => p.join()));
    players.forEach((p) => p.start());
    await host.waitFor((v) => v.teams.length === 8 && v.teams.every((t) => t.connected), 6000, '8 connected teams');
    await Promise.all(players.map((p) => p.waitFor((v) => v.me && v.teams.length === 8, 6000)));
    assert.deepEqual(new Set(players.map((p) => p.creds.playerId)).size, 8);
    for (const p of players) assert.equal(p.on, host.attachedTo, 'phone streams end up on the attached instance');
    const st = await call(net, '/api/sessions/' + created.code + '?' + qs({ playerId: players[0].creds.playerId, token: players[0].creds.token }));
    assert.equal(st.status, 200);
    assert.deepEqual([st.data.exists, st.data.teamCount, st.data.player.valid], [true, 8, true]);
  } finally {
    for (const p of players) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: buzz race from 5 phones over 2 instances has exactly one winner; host stream down = no mutations', async () => {
  const net = await cluster(2, { seed: 7 });
  const players = [];
  let host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie);
    host = new TestHost(net, created).start();
    await host.waitAttached();
    for (let i = 0; i < 5; i++) players.push(new TestPlayer(net, created.code, 'P' + i));
    await Promise.all(players.map((p) => p.join()));
    players.forEach((p) => p.start());
    await host.waitFor((v) => v.teams.length === 5 && v.teams.every((t) => t.connected), 6000);
    assert.equal((await host.act('start', { skipIntro: true })).status, 200);
    assert.equal((await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 })).status, 200);
    await Promise.all(players.map((p) => p.waitFor((v) => v.me.canBuzz)));

    // Every phone sends its buzz to a random instance at the same moment.
    const results = await Promise.all(players.map((p) => p.act('buzz')));
    const winners = results.filter((r) => r.status === 200 && r.data.first === true);
    assert.equal(winners.length, 1, results.map((r) => r.status + ' ' + JSON.stringify(r.data.error || r.data.first)).join(' | '));
    assert.ok(results.filter((r) => r.status === 409).length === 4);
    const winnerId = players[results.indexOf(winners[0])].creds.playerId;
    await host.waitFor((v) => v.card && v.card.stage === 'answering');
    assert.equal(host.view.card.activeTeamId, winnerId);
    await Promise.all(players.map((p) => p.waitFor((v) => v.card && v.card.activeTeamId === winnerId)));
    for (const p of players) assert.equal(p.view.me.isActive, p.creds.playerId === winnerId);

    // Judge correct: same score everywhere.
    assert.equal((await host.act('judge', { correct: true })).status, 200);
    await Promise.all(players.map((p) => p.waitFor((v) => v.teams.find((t) => t.id === winnerId).score === 100)));

    // Host stream down: nobody may change the game; reading it says "retry" too.
    const was = host.attachedTo;
    await host.stop();
    await sleep(50);
    for (const inst of net.pool) {
      const r = await req(inst.port, '/api/sessions/' + created.code + '/player', { method: 'POST', body: { playerId: players[0].creds.playerId, token: players[0].creds.token, type: 'wager', amount: 5, epoch: players[0].epoch } });
      assert.equal(r.status, 503);
      assert.equal(r.data.retry, true);
      assert.equal((await req(inst.port, '/api/sessions/' + created.code + '/host', { method: 'POST', body: { key: created.hostKey, type: 'closeCard' } })).status, 503);
    }
    // ...and phones on the old authority are sent away after the grace period.
    await Promise.all(players.map((p) => p.w.wait(() => p.byes > 0 || p.on !== was, 3000, 'bye after grace')));
    // Host back (anywhere): accepted again, state intact.
    host.running = true; host.loop = host.run();
    await host.waitAttached();
    const r = await host.act('closeCard');
    assert.equal(r.status, 200);
    assert.equal(r.data.state.teams.find((t) => t.id === winnerId).score, 100);
    assert.equal(r.data.state.pickerId, winnerId);
  } finally {
    for (const p of players) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: the attached instance dies mid-game -> host restores elsewhere with everything intact', async () => {
  const net = await cluster(3, { seed: 99 });
  const players = [];
  let host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie);
    host = new TestHost(net, created).start();
    await host.waitAttached();
    for (let i = 0; i < 3; i++) players.push(new TestPlayer(net, created.code, 'Dead ' + i));
    await Promise.all(players.map((p) => p.join()));
    players.forEach((p) => p.start());
    await host.waitFor((v) => v.teams.length === 3 && v.teams.every((t) => t.connected), 6000);
    const [p0, p1] = players;
    await host.act('start', { skipIntro: true });
    // card 1: p0 right (+100), card used, p0 picks
    await host.act('openCard', { roundIndex: 0, categoryIndex: 1, rowIndex: 0 });
    await p0.waitFor((v) => v.me.canBuzz);
    assert.equal((await p0.act('buzz')).status, 200);
    await host.act('judge', { correct: true });
    await host.act('closeCard');
    await host.act('adjustScore', { teamId: p1.creds.playerId, delta: -50 });
    // card 2 (30 s timer) is open and running when the instance dies
    await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
    await host.waitFor((v) => v.card && v.card.timer.running);
    await sleep(300);
    const before = host.view;
    const remainingBefore = before.card.timer.endsAt - Date.now();
    const usedCard = seedGame.rounds[0].categories[1].cards[0].id;
    assert.equal(before.game.rounds[0].categories[1].cards[0].used, true);

    const doomed = host.attachedTo;
    const epochBefore = host.epoch;
    await net.kill(doomed);
    await host.waitFor((v) => v.epoch > epochBefore && host.attachedTo && host.attachedTo !== doomed, 6000, 're-attached elsewhere');
    assert.ok(host.restores >= 1);
    const v = host.view;
    assert.equal(v.teams.find((t) => t.id === p0.creds.playerId).score, 100);
    assert.equal(v.teams.find((t) => t.id === p1.creds.playerId).score, -50);
    assert.equal(v.pickerId, p0.creds.playerId);
    assert.equal(v.game.rounds[0].categories[1].cards[0].used, true, 'used tile ' + usedCard);
    assert.equal(v.phase, 'card');
    assert.equal(v.card.timer.running, true, 'the running timer keeps running');
    const remainingAfter = v.card.timer.endsAt - Date.now();
    // re-based: the time that passed while the game moved still counts (no jump back up to the full 30 s)
    assert.ok(remainingAfter <= remainingBefore + 100 && remainingAfter > remainingBefore - 5000, remainingBefore + ' -> ' + remainingAfter);
    // Phone tokens survived: the same credentials still buzz.
    await Promise.all(players.map((p) => p.waitFor((pv) => pv.epoch === host.epoch, 6000, 'phones found the new authority')));
    const b = await p1.act('buzz');
    assert.equal(b.status, 200, JSON.stringify(b.data));
    assert.equal(b.data.first, true);
    await host.waitFor((hv) => hv.card.activeTeamId === p1.creds.playerId);
  } finally {
    for (const p of players) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: a stale instance steps down when a ping carries a higher epoch, and closes its phone streams', async () => {
  const net = await cluster(2, { seed: 3 });
  const [A, B] = net.pool;
  const ghostEvents = [];
  const phoneEvents = [];
  let ghost, phone, host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie, { on: A });
    const code = created.code;
    // A "dead but undetected" host stream on A: opened, then simply never used again.
    ghost = openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'host', key: created.hostKey, rev: 1, sepoch: 0, epoch: 0 }), (ev, d) => ghostEvents.push({ ev, d }));
    await sleep(100);
    const first = ghostEvents.find((e) => e.ev === 'state').d;
    assert.equal(first.epoch, 1);
    const j = await req(A.port, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Stale phone', epoch: 1 } });
    assert.equal(j.status, 201);
    phone = openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'player', playerId: j.data.playerId, token: j.data.token, epoch: 1 }), (ev, d) => phoneEvents.push({ ev, d }));
    await sleep(100);
    assert.ok(phoneEvents.some((e) => e.ev === 'state'));

    // The real host page now reaches B with its latest snapshot.
    const latest = ghostEvents.filter((e) => e.ev === 'state').pop().d;
    host = new TestHost(net, created);
    host.snap = latest.snapshot; host.epoch = latest.epoch;
    host.streamPick = () => B; host.pick = () => B;
    host.start();
    await host.waitFor((v) => v.epoch === 2 && host.attachedTo === B, 4000, 'attached on B');
    assert.equal(host.view.teams.length, 1, 'the phone that joined on A came along');
    // A has not noticed anything yet: the ping tells it.
    const pr = await host.ping(A);
    assert.equal(pr.demoted, true);
    await ghost.done; await phone.done;
    assert.equal(ghostEvents.pop().ev, 'bye');
    assert.equal(phoneEvents.pop().ev, 'bye');
    const late = await req(A.port, '/api/sessions/' + code + '/player', { method: 'POST', body: { playerId: j.data.playerId, token: j.data.token, type: 'buzz', epoch: 1 } });
    assert.equal(late.status, 503);
    // B (attached) hearing a lower epoch just answers.
    const ok = await req(B.port, '/api/sessions/' + code + '/ping', { method: 'POST', body: { key: created.hostKey, epoch: 1 } });
    assert.deepEqual([ok.data.ok, ok.data.attached, ok.data.epoch], [true, true, 2]);
    assert.equal((await req(B.port, '/api/sessions/' + code + '/ping', { method: 'POST', body: { key: 'nope', epoch: 9 } })).status, 403);
    // A player request carrying a higher epoch also fences: B stays put for epoch 2.
    const p = await call(net, '/api/sessions/' + code + '?epoch=2');
    assert.equal(p.status, 200);
    assert.equal(p.inst, B);
  } finally {
    if (ghost) ghost.close();
    if (phone) phone.close();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: a made-up epoch from someone who only knows the code (or joined) cannot demote the live instance', async () => {
  const net = await cluster(1, { seed: 17 });
  const [A] = net.pool;
  const players = [];
  let host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie, { on: A });
    const code = created.code;
    host = new TestHost(net, created).start();
    await host.waitAttached();
    const p = await new TestPlayer(net, code, 'Honest').join();
    players.push(p); p.start();
    await host.waitFor((v) => v.teams.length === 1 && v.teams[0].connected, 4000);
    const entry = A.app.live.sessions.get(code);
    const epoch = entry.epoch;
    const byesBefore = host.events.filter((e) => e.ev === 'bye').length;
    const BIG = 999999999;
    // Status check, join, player stream and player POST, all with a huge epoch and no / a wrong tag.
    assert.equal((await req(A.port, '/api/sessions/' + code + '?epoch=' + BIG)).status, 200);
    assert.equal((await req(A.port, '/api/sessions/' + code + '?epoch=' + BIG + '&esig=' + 'A'.repeat(22))).status, 200);
    const j = await req(A.port, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Mallory', epoch: BIG, esig: 'x' } });
    assert.equal(j.status, 201);
    const mal = { playerId: j.data.playerId, token: j.data.token };
    const r = await req(A.port, '/api/sessions/' + code + '/player', { method: 'POST', body: Object.assign({ type: 'wager', amount: 1, epoch: BIG, esig: p.esig }, mal) });
    assert.notEqual(r.status, 503, 'a tag for another epoch proves nothing');
    const evs = [];
    const s = openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'player', playerId: mal.playerId, token: mal.token, epoch: BIG }), (ev) => evs.push(ev));
    await sleep(80); s.close();
    assert.ok(evs.includes('state'));
    // A host stream with a huge epoch but the wrong key: need-snapshot, nothing else.
    const hevs = [];
    await openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'host', key: 'f'.repeat(32), epoch: BIG }), (ev) => hevs.push(ev)).done;
    assert.deepEqual(hevs, ['need-snapshot']);
    // A ping with a wrong key: refused.
    assert.equal((await req(A.port, '/api/sessions/' + code + '/ping', { method: 'POST', body: { key: 'f'.repeat(32), epoch: BIG } })).status, 403);
    await sleep(80);
    assert.equal(entry.attached, true, 'still the authority');
    assert.equal(entry.epoch, epoch);
    assert.equal(host.events.filter((e) => e.ev === 'bye').length, byesBefore, 'the host stream was not sent away');
    assert.equal((await p.act('wager', { amount: 0 })).status === 503, false, 'honest phones still get answers');
  } finally {
    for (const p of players) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: a phone carrying a real (tagged) newer epoch makes a stale instance step down', async () => {
  const net = await cluster(2, { seed: 4 });
  const [A, B] = net.pool;
  let ghost, phone, host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie, { on: A });
    const code = created.code;
    const ghostEvents = [], phoneEvents = [];
    ghost = openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'host', key: created.hostKey, rev: 1, sepoch: 0, epoch: 0 }), (ev, d) => ghostEvents.push({ ev, d }));
    await sleep(100);
    const j = await req(A.port, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Stale phone' } });
    phone = openStream(A.port, '/api/sessions/' + code + '/events?' + qs({ role: 'player', playerId: j.data.playerId, token: j.data.token, gid: j.data.gid, epoch: 1 }), (ev, d) => phoneEvents.push({ ev, d }));
    await sleep(100);
    const latest = ghostEvents.filter((e) => e.ev === 'state').pop().d;
    host = new TestHost(net, created);
    host.snap = latest.snapshot; host.epoch = latest.epoch; host.esig = latest.esig;
    host.streamPick = () => B; host.pick = () => B;
    host.start();
    await host.waitFor((v) => v.epoch === 2 && host.attachedTo === B, 4000, 'attached on B');
    // An untagged epoch 2 does nothing to A; the tagged one (from B's views) does.
    assert.equal((await req(A.port, '/api/sessions/' + code + '?epoch=2')).status, 200);
    assert.equal(A.app.live.sessions.get(code).attached, true);
    const r = await req(A.port, '/api/sessions/' + code + '/player', { method: 'POST', body: { playerId: j.data.playerId, token: j.data.token, gid: j.data.gid, type: 'buzz', epoch: 2, esig: host.view.esig } });
    assert.equal(r.status, 503);
    await ghost.done; await phone.done;
    assert.equal(ghostEvents.pop().ev, 'bye');
    assert.equal(phoneEvents.pop().ev, 'bye');
    assert.equal(A.app.live.sessions.get(code).attached, false);
  } finally {
    if (ghost) ghost.close();
    if (phone) phone.close();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: two games with the same code on different instances do not hurt each other; old backups are refused', async () => {
  const net = await cluster(2, { seed: 77 });
  const [A, B] = net.pool;
  let hx, hy, px;
  try {
    const cookie = await signIn(net);
    const x = await newGame(net, cookie, { on: A });
    const y = await newGame(net, cookie, { on: B });
    // Give game Y the same 4 digits as X (codes are only unique per instance).
    const ey = B.app.live.sessions.get(y.code);
    B.app.live.sessions.delete(y.code);
    ey.s.code = x.code;
    B.app.live.sessions.set(x.code, ey);
    const yEvents = [];
    hy = openStream(B.port, '/api/sessions/' + x.code + '/events?' + qs({ role: 'host', key: y.hostKey, rev: ey.rev, sepoch: ey.epoch, epoch: 0 }), (ev) => yEvents.push(ev));
    await sleep(80);
    assert.ok(yEvents.includes('state') && ey.attached);

    hx = new TestHost(net, x);
    hx.streamPick = () => A; hx.pick = () => A;
    hx.start();
    await hx.waitAttached();
    px = await new TestPlayer(net, x.code, 'X phone').join();
    // X's phone reaching B (game Y under the same code): "retry", never "your team is gone".
    const r = await req(B.port, '/api/sessions/' + x.code + '/player', { method: 'POST', body: { playerId: px.creds.playerId, token: px.creds.token, gid: px.creds.gid, type: 'buzz' } });
    assert.deepEqual([r.status, r.data.retry], [503, true]);
    const evs = [];
    await openStream(B.port, '/api/sessions/' + x.code + '/events?' + qs({ role: 'player', playerId: px.creds.playerId, token: px.creds.token, gid: px.creds.gid }), (ev) => evs.push(ev)).done;
    assert.deepEqual(evs, ['retry']);
    const st = await req(B.port, '/api/sessions/' + x.code + '?' + qs({ playerId: px.creds.playerId, token: px.creds.token, gid: px.creds.gid }));
    assert.equal(st.status, 503);
    // X's backup cannot replace Y on B while Y is live, nor shortly after Y's host left.
    const body = { key: x.hostKey, snapshot: hx.snap, game: hx.game.game, avatars: [] };
    assert.equal((await req(B.port, '/api/sessions/' + x.code + '/restore', { method: 'POST', body })).status, 503);
    hy.close();
    await sleep(500); // longer than the 300 ms unattached grace used in these tests
    assert.equal((await req(B.port, '/api/sessions/' + x.code + '/restore', { method: 'POST', body })).status, 503);
    assert.equal(B.app.live.sessions.get(x.code), ey, 'game Y is still there');

    // A backup older than the server keeps games (6 h) is refused as ended.
    const { sig, ...signed } = JSON.parse(JSON.stringify(hx.snap));
    signed.at = Date.now() - 7 * 60 * 60 * 1000;
    const old = Object.assign(signed, { sig: A.app.live._sign(signed) });
    const gone = await req(A.port, '/api/sessions/' + x.code + '/restore', { method: 'POST', body: Object.assign({}, body, { snapshot: old }) });
    assert.equal(gone.status, 410);
  } finally {
    if (hy) hy.close();
    if (hx) await hx.stop();
    await net.close();
  }
});

test('blob live: tampered or foreign snapshots and wrong keys are rejected; restore is idempotent', async () => {
  const net = await cluster(2, { seed: 8 });
  const [A, B] = net.pool;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie, { on: A });
    const code = created.code;
    const base = { key: created.hostKey, snapshot: created.snapshot, game: created.game, avatars: [] };
    const restore = (body, inst = B) => req(inst.port, '/api/sessions/' + code + '/restore', { method: 'POST', body });

    const tampered = JSON.parse(JSON.stringify(created.snapshot));
    tampered.state.teams.push({ id: 't9', name: 'Cheat', score: 99999, token: 'x', kind: 'phone', connected: false, joinedAt: 1, avatar: null, avatarVersion: 0 });
    assert.equal((await restore(Object.assign({}, base, { snapshot: tampered }))).status, 403);
    const bumped = Object.assign({}, created.snapshot, { rev: 99 });
    assert.equal((await restore(Object.assign({}, base, { snapshot: bumped }))).status, 403);
    assert.equal((await restore(Object.assign({}, base, { key: 'f'.repeat(32) }))).status, 403);
    assert.equal((await restore(Object.assign({}, base, { snapshot: Object.assign({}, created.snapshot, { sig: 'AAAA' }) }))).status, 403);
    const otherCode = code === '1234' ? '4321' : '1234';
    assert.equal((await req(B.port, '/api/sessions/' + otherCode + '/restore', { method: 'POST', body: base })).status, 400);
    const badGame = JSON.parse(JSON.stringify(created.game)); badGame.title = 'Changed';
    assert.equal((await restore(Object.assign({}, base, { game: badGame }))).status, 400);
    // A photo with a forged signature is ignored, the game is still restored.
    const good = await restore(Object.assign({}, base, { avatars: [{ teamId: 't1', v: 1, dataUrl: 'data:image/png;base64,AAAA', sig: 'forged' }] }));
    assert.deepEqual([good.status, good.data.adopted, good.data.rev], [200, true, 1]);
    const again = await restore(base);
    assert.deepEqual([again.status, again.data.adopted], [200, false]);
    assert.equal((await req(A.port, '/api/sessions/' + code + '/restore', { method: 'POST', body: base })).data.adopted, false);
    // Not in other modes / wrong method.
    assert.equal((await req(B.port, '/api/sessions/' + code + '/restore')).status, 405);
  } finally { await net.close(); }
});

test('blob live: phones never get the snapshot, tokens or unrevealed answers; photos travel to the host and back', async () => {
  const net = await cluster(2, { seed: 21 });
  let host, phone, other;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie);
    host = new TestHost(net, created).start();
    await host.waitAttached();
    const photo = 'data:image/png;base64,' + Buffer.from('fake png bytes for a team photo').toString('base64');
    const j = await call(net, '/api/sessions/' + created.code + '/join', { method: 'POST', body: { name: 'Photo team', avatar: photo, epoch: host.epoch } });
    assert.equal(j.status, 201);
    phone = new TestPlayer(net, created.code, 'Photo team');
    phone.creds = { playerId: j.data.playerId, token: j.data.token };
    phone.start();
    other = await new TestPlayer(net, created.code, 'Other').join();
    other.start();
    await host.waitFor((v) => v.teams.length === 2 && v.teams.every((t) => t.connected), 5000);
    await host.w.wait(() => !!host.avatars[j.data.playerId], 3000, 'avatar event');
    assert.equal(host.avatars[j.data.playerId].dataUrl, photo);
    const img = await call(net, '/api/sessions/' + created.code + '/avatars/' + j.data.playerId);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');

    await host.act('start', { skipIntro: true });
    await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
    await phone.waitFor((v) => v.me.canBuzz);
    await phone.act('buzz');
    await host.act('judge', { correct: false });
    await sleep(100);
    // Before the reveal: nothing secret on any phone stream or phone POST answer.
    for (const p of [phone, other]) {
      const all = p.raw + (p.stream ? p.stream.raw : '');
      assert.ok(!all.includes('snapshot'), 'no snapshot');
      assert.ok(!all.includes(created.hostKey), 'no host key');
      assert.ok(!all.includes(SECRET_ANSWER), 'no answer before the reveal');
      assert.ok(!all.includes('"token"') && !all.includes(other.creds.token) && !all.includes(phone.creds.token), 'no tokens');
      assert.equal(p.view.snapshot, undefined);
      assert.equal(typeof p.view.epoch, 'number');
      assert.equal(typeof p.view.rev, 'number');
    }
    const pr = await other.act('buzz');
    assert.equal(pr.data.state.snapshot, undefined);
    assert.ok(!JSON.stringify(pr.data).includes(SECRET_ANSWER));

    // Move the game to the other instance: the photo comes back from the host's copy.
    const from = host.attachedTo;
    const to = net.pool.find((x) => x !== from);
    await net.kill(from);
    await host.waitFor((v) => host.attachedTo === to, 6000);
    const img2 = await req(to.port, '/api/sessions/' + created.code + '/avatars/' + j.data.playerId);
    assert.equal(img2.status, 200);
    assert.deepEqual(img2.buf, Buffer.from('fake png bytes for a team photo'));
  } finally {
    for (const p of [phone, other]) if (p) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

test('blob live: planned stream ends ("bye") rotate host and phones across instances without losing anything', async () => {
  const net = await cluster(2, { seed: 1234, live: { streamLifetimeMs: 250 } });
  const players = [];
  let host;
  try {
    const cookie = await signIn(net);
    const created = await newGame(net, cookie);
    host = new TestHost(net, created);
    let k = 0;
    host.streamPick = () => net.pool[(k++) % 2]; // every planned reconnect goes to the other instance
    host.restoreSame = true;                       // ...and its restore lands there too
    host.start();
    await host.waitAttached();
    for (let i = 0; i < 3; i++) players.push(new TestPlayer(net, created.code, 'Rot ' + i));
    await Promise.all(players.map((p) => p.join()));
    players.forEach((p) => p.start());
    await host.waitFor((v) => v.teams.length === 3, 5000);
    const target = players[0].creds.playerId;
    const seen = new Set();
    for (let i = 0; i < 12; i++) {
      const r = await host.act('adjustScore', { teamId: target, delta: 10 });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      if (host.attachedTo) seen.add(host.attachedTo.name);
      await sleep(80);
    }
    await host.waitFor((v) => v.teams.find((t) => t.id === target).score === 120, 5000, 'score 120');
    await Promise.all(players.map((p) => p.waitFor((v) => v.teams.find((t) => t.id === target).score === 120, 5000)));
    assert.equal(seen.size, 2, "the host stream really moved between instances: " + [...seen] + " " + host.events.map((e) => e.inst + ":" + e.ev).join(","));
    assert.ok(host.events.filter((e) => e.ev === 'bye').length >= 3);
    assert.equal(host.view.teams.length, 3);
  } finally {
    for (const p of players) await p.stop();
    if (host) await host.stop();
    await net.close();
  }
});

// ================================================================== selection
test('blob mode is chosen from BLOB_READ_WRITE_TOKEN; Redis wins; api/index.js no longer needs Redis', async () => {
  const keys = ['BLOB_READ_WRITE_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'BUZZBOARD_FAKE_BLOB', 'VERCEL'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  try {
    const { blobFromEnv } = require('../server');
    assert.equal(blobFromEnv({}), null);
    assert.deepEqual(blobFromEnv({ BLOB_READ_WRITE_TOKEN: 'x' }), { token: 'x' });
    assert.equal(blobFromEnv({ BUZZBOARD_FAKE_BLOB: '1' }).fake, true);
    assert.equal(blobFromEnv({ BUZZBOARD_FAKE_BLOB: '1', VERCEL: '1' }), null, 'the fake can never switch on in a Vercel deployment');

    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_fake_1234';
    const a = createApp({ port: 0 });
    assert.equal(a.mode, 'blob');
    process.env.UPSTASH_REDIS_REST_URL = 'http://127.0.0.1:1'; process.env.UPSTASH_REDIS_REST_TOKEN = 't';
    assert.equal(createApp({ port: 0 }).mode, 'redis');
    delete process.env.UPSTASH_REDIS_REST_URL; delete process.env.UPSTASH_REDIS_REST_TOKEN;
    assert.equal(createApp({ port: 0, redis: null }).mode, 'local', 'redis: null still forces local');

    delete require.cache[require.resolve('../api/index.js')];
    const fn = require('../api/index.js');
    const out = await new Promise((resolve) => {
      const reqObj = Object.assign(new (require('stream').PassThrough)(), { url: '/api/info', method: 'GET', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'b.example.test' }, socket: {} });
      reqObj.end();
      const res = { statusCode: 0, headersSent: false, writeHead(s, h) { this.statusCode = s; this.headersSent = true; this.h = h; }, end(b) { resolve({ status: this.statusCode, body: JSON.parse(String(b)) }); } };
      fn(reqObj, res);
    });
    assert.equal(out.status, 200);
    assert.equal(out.body.mode, 'blob');
    assert.equal(out.body.preferredUrl, 'https://b.example.test');
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    delete require.cache[require.resolve('../api/index.js')];
  }
});

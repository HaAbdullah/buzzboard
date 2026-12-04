'use strict';
// Regression tests for the blob-mode hardening (see PROTOCOL.md changelog, "Blob mode hardening"):
// timers on the Vercel entry, on-demand timer expiry, stale stream URLs, the authority lease, phones sent
// away when the host stream leaves, buzzes bound to their question, teammates' buzzes, storage-limit errors,
// auth checks without extra Blob reads, and the browser helpers' retry rules (common.js, run in Node).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');
const { createApp } = require('../server');
const { createMemoryBlobAdapter, createVercelBlobAdapter } = require('../lib/blob-adapter');
const S = require('../lib/session');
const storeLib = require('../lib/store');

const TOKEN = 'vercel_blob_rw_fixes_token';
const PASS = 'fixes passcode 123';
const FWD = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'buzz.example.test' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEED = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-fixes-seed-'));
const seedGame = storeLib.normalizeGame({
  id: 'fix-quiz', title: 'Fix quiz',
  rounds: [{ categories: [
    { name: 'One', cards: [{ question: 'Q1', answer: 'A1', timeLimit: 30 }, { question: 'Q2', answer: 'A2', timeLimit: 30 }] },
    { name: 'Two', cards: [{ question: 'Q3', answer: 'A3', timeLimit: 30 }, { question: 'Q4', answer: 'A4', timeLimit: 30 }] },
  ] }],
});
fs.writeFileSync(path.join(SEED, 'fix-quiz.json'), JSON.stringify(seedGame));
test.after(() => { fs.rmSync(SEED, { recursive: true, force: true }); });

// ------------------------------------------------------------------ helpers
async function req(port, p, { method = 'GET', body, cookie, headers = {} } = {}) {
  const h = Object.assign({}, FWD, headers);
  if (body !== undefined) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const res = await fetch('http://127.0.0.1:' + port + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch { data = text; }
  const sc = res.headers.get('set-cookie');
  return { status: res.status, data, cookie: sc ? sc.split(';')[0] : null };
}
function openStream(port, p, onEvent = () => {}) {
  let buf = '', raw = '', request;
  const events = [];
  const done = new Promise((resolve) => {
    request = http.get({ host: '127.0.0.1', port, path: p, headers: FWD }, (res) => {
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
          events.push({ ev, d });
          onEvent(ev, d);
        }
      });
      res.on('end', resolve); res.on('close', resolve); res.on('error', resolve);
    });
    request.on('error', resolve);
  });
  return { done, events, close: () => request.destroy(), get raw() { return raw; }, last: (name) => [...events].reverse().find((e) => e.ev === name) };
}
async function until(pred, ms, what) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('timeout: ' + what);
    await sleep(15);
  }
}
const qs = (o) => Object.entries(o).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

// One blob-mode instance on a real port. start: false = wired like api/index.js before the fix (no loops).
async function instance({ adapter = createMemoryBlobAdapter(), live = {}, start = true, now } = {}) {
  const app = createApp({ port: 0, blob: { token: TOKEN, adapter }, seedDir: SEED, trustProxy: true, now,
    live: Object.assign({ tickMs: 40, streamLifetimeMs: 0 }, live) });
  let port;
  if (start) port = await app.start();
  else {
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r)); // the handler only, no live.start()
    port = app.server.address().port;
  }
  return { app, port, adapter, stop: () => app.stop() };
}
async function signIn(port) {
  let r = await req(port, '/api/auth/setup', { method: 'POST', body: { passcode: PASS } });
  if (r.status === 409) r = await req(port, '/api/auth/login', { method: 'POST', body: { passcode: PASS } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.cookie;
}
// A host attached on `port`: { code, key, stream, view(), epoch(), aid(), snap() }
async function hostOn(port, cookie, gameId = 'fix-quiz') {
  const c = await req(port, '/api/sessions', { method: 'POST', body: { gameId, mode: 'phones' }, cookie });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const h = { code: c.data.code, key: c.data.hostKey, snap: c.data.snapshot, game: c.data.game, view: null };
  h.url = (extra = {}) => '/api/sessions/' + h.code + '/events?' + qs(Object.assign({ role: 'host', key: h.key, epoch: h.view ? h.view.epoch : h.snap.epoch, rev: h.snap.rev, sepoch: h.snap.epoch }, extra));
  h.stream = openStream(port, h.url(), (ev, d) => { if (ev === 'state') { h.view = d; h.snap = d.snapshot; } });
  await until(() => h.view, 3000, 'host attached');
  h.act = (type, fields = {}) => req(port, '/api/sessions/' + h.code + '/host', { method: 'POST', body: Object.assign({ key: h.key, type, epoch: h.view.epoch, esig: h.view.esig }, fields) });
  h.ping = (p = port, extra = {}) => req(p, '/api/sessions/' + h.code + '/ping', { method: 'POST', body: Object.assign({ key: h.key, epoch: h.view.epoch, sepoch: h.snap.epoch, rev: h.snap.rev, aid: h.view.attachId }, extra) });
  return h;
}
async function phoneOn(port, code, name) {
  const j = await req(port, '/api/sessions/' + code + '/join', { method: 'POST', body: { name, avatar: null } });
  assert.equal(j.status, 201, JSON.stringify(j.data));
  const p = { creds: j.data, view: null };
  p.stream = openStream(port, '/api/sessions/' + code + '/events?' + qs({ role: 'player', playerId: j.data.playerId, token: j.data.token, gid: j.data.gid }), (ev, d) => { if (ev === 'state') p.view = d; });
  p.act = (type, fields = {}) => req(port, '/api/sessions/' + code + '/player', { method: 'POST', body: Object.assign({ playerId: j.data.playerId, token: j.data.token, gid: j.data.gid, type }, fields) });
  await until(() => p.view, 3000, 'phone state');
  return p;
}

// ================================================================== 1. timers on Vercel
test('api/index.js (the Vercel entry, no app.start()): a timed card closes as time-up, a late buzz gets 409, heartbeats flow', { timeout: 40000 }, async () => {
  const keys = ['BLOB_READ_WRITE_TOKEN', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'BUZZBOARD_FAKE_BLOB', 'VERCEL'];
  const saved = {};
  for (const k of keys) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.BUZZBOARD_FAKE_BLOB = '1'; // blob mode with the in-memory store (never on when VERCEL is set)
  const warn = console.warn; console.warn = () => {};
  delete require.cache[require.resolve('../api/index.js')];
  const fn = require('../api/index.js');
  const server = http.createServer(fn); // exactly how Vercel calls it: the exported handler, nothing else
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const streams = [];
  try {
    const cookie = await signIn(port);
    assert.equal(fn.currentApp().mode, 'blob');
    assert.equal(fn.currentApp().live.running(), true, 'the tick and heartbeat loops run');
    const host = await hostOn(port, cookie, 'scotiabank-roundtable');
    streams.push(host.stream);
    const phone = await phoneOn(port, host.code, 'Owls');
    streams.push(phone.stream);
    assert.equal((await host.act('start', { skipIntro: true })).status, 200);
    assert.equal((await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 })).status, 200);
    await until(() => phone.view.card && phone.view.card.stage === 'question', 2000, 'phone sees the question');
    const cardId = phone.view.card.id;
    // Take the whole clock away while it runs: the server's own tick must close the card.
    assert.equal((await host.act('timerAdd', { seconds: -600 })).status, 200);
    await until(() => host.view.card && host.view.card.stage === 'closed', 2000, 'card closed by the tick loop');
    assert.equal(host.view.card.closedReason, 'timeup');
    await until(() => phone.view.card.stage === 'closed', 2000, 'phone sees time up');
    const late = await phone.act('buzz', { cardId, buzzSeq: 1 });
    assert.equal(late.status, 409);
    assert.equal(late.data.error, 'Buzzing is closed');
    // Heartbeat comment within one 15 s period.
    await until(() => /: ping/.test(phone.stream.raw), 17000, 'a ": ping" heartbeat on the phone stream');
    assert.match(host.stream.raw, /: ping/);
  } finally {
    console.warn = warn;
    for (const s of streams) s.close();
    const app = fn.currentApp();
    if (app) app.live.stop();
    await new Promise((r) => server.close(r));
    if (server.closeAllConnections) server.closeAllConnections();
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    delete require.cache[require.resolve('../api/index.js')];
  }
});

test('blob: an expired timer is applied on demand before any action, even without the tick loop', async () => {
  let clock = Date.now();
  // (lease longer than the clock jumps below: this test is about the timer, not the lease)
  const inst = await instance({ start: false, now: () => clock, live: { leaseMs: 120000 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    const phone = await phoneOn(inst.port, host.code, 'Owls');
    streams.push(host.stream, phone.stream);
    await host.act('start', { skipIntro: true });
    await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
    await until(() => phone.view.card, 2000, 'card');
    const cardId = phone.view.card.id;
    clock += 31000; // past the 30 s limit; no loop runs in this instance
    const late = await phone.act('buzz', { cardId, buzzSeq: phone.view.card.buzzSeq });
    assert.equal(late.status, 409);
    assert.equal(late.data.error, 'Buzzing is closed');
    await until(() => host.view.card.stage === 'closed' && host.view.card.closedReason === 'timeup', 2000, 'host sees time up');
    // A ping also applies it (the host pings every 3 s).
    await host.act('closeCard');
    await host.act('openCard', { roundIndex: 0, categoryIndex: 1, rowIndex: 0 });
    clock += 31000;
    await host.ping();
    await until(() => host.view.card.stage === 'closed', 2000, 'ping applied the expiry');
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

// ================================================================== 2. stale stream URL
test('blob: a host stream with an old URL never makes an older copy the authority; it is asked for the snapshot', async () => {
  const adapter = createMemoryBlobAdapter();
  const A = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const B = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(A.port);
    const host = await hostOn(A.port, cookie);
    streams.push(host.stream);
    const oldUrl = host.url(); // what the browser would reuse after a network error
    const team = (await req(A.port, '/api/sessions/' + host.code + '/join', { method: 'POST', body: { name: 'Owls' } })).data.playerId;
    await until(() => host.view.teams.length === 1, 2000, 'team');
    // The host moves to B (restore there), and the game goes on on B.
    host.stream.close();
    await until(() => !A.app.live.sessions.get(host.code).attached, 2000, 'A unattached');
    const r = await req(B.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, epoch: host.view.epoch, snapshot: host.snap, game: host.game } });
    assert.equal(r.status, 200); assert.equal(r.data.adopted, true);
    host.view = null;
    host.stream = openStream(B.port, host.url({ epoch: r.data.epoch }), (ev, d) => { if (ev === 'state') { host.view = d; host.snap = d.snapshot; } });
    streams.push(host.stream);
    await until(() => host.view, 2000, 'attached on B');
    for (let i = 0; i < 3; i++) assert.equal((await req(B.port, '/api/sessions/' + host.code + '/host', { method: 'POST', body: { key: host.key, type: 'adjustScore', teamId: team, delta: 100, epoch: host.view.epoch, esig: host.view.esig } })).status, 200);
    await until(() => host.snap.rev >= 5, 2000, 'rev moved on');
    // A hears the host's ping (any instance may get it): it now knows the host holds a newer snapshot.
    await host.ping(A.port);
    // The browser's own reconnect with the old URL lands on A: refused (need-snapshot), not attached.
    const stale = openStream(A.port, oldUrl);
    await stale.done;
    assert.deepEqual(stale.events.map((e) => e.ev), ['need-snapshot']);
    assert.equal(A.app.live.sessions.get(host.code).attached, false);
    // With the real snapshot it adopts and attaches with the current scores.
    const r2 = await req(A.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, epoch: host.view.epoch, snapshot: host.snap } });
    assert.equal(r2.data.adopted, true);
    let v = null;
    const s2 = openStream(A.port, host.url({ epoch: host.view.epoch }), (ev, d) => { if (ev === 'state') v = d; });
    streams.push(s2);
    await until(() => v, 2000, 'attached on A');
    assert.equal(v.teams[0].score, 300);
  } finally { for (const s of streams) s.close(); await A.stop(); await B.stop(); }
});

// ================================================================== 3. lease
test('blob: the authority stops applying changes when the host has not proven itself for leaseMs; a ping with its aid restores it', async () => {
  const inst = await instance({ live: { leaseMs: 400, proveEveryMs: 50, unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    streams.push(host.stream);
    // Pinging regularly (like the host page) keeps it serving: no false step-down.
    for (let i = 0; i < 8; i++) { await host.ping(); await sleep(100); }
    assert.equal((await host.act('setMuted', { muted: true })).status, 200);
    assert.ok(!host.stream.events.some((e) => e.ev === 'prove'), 'no proof asked while pings arrive');
    // No pings: the lease runs out, changes answer retry and the host stream is asked for proof.
    await sleep(500);
    const r = await host.act('setMuted', { muted: false });
    assert.equal(r.status, 503); assert.equal(r.data.retry, true);
    assert.equal((await req(inst.port, '/api/sessions/' + host.code + '/join', { method: 'POST', body: { name: 'x' } })).status, 503);
    await until(() => host.stream.events.some((e) => e.ev === 'prove'), 2000, 'prove event');
    assert.equal(host.stream.last('prove').d.aid, host.view.attachId);
    // A ping with the wrong aid proves nothing; the right one does.
    await host.ping(inst.port, { aid: 'someone-else' });
    assert.equal((await host.act('setMuted', { muted: false })).status, 503);
    const pr = await host.ping();
    assert.equal(pr.data.attached, true);
    assert.equal((await host.act('setMuted', { muted: false })).status, 200);
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

test('blob: split brain after an unclean host drop is fenced by the next ping, and the old instance sends its phones away at once', async () => {
  const adapter = createMemoryBlobAdapter();
  const A = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const B = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(A.port);
    const host = await hostOn(A.port, cookie);
    const phone = await phoneOn(A.port, host.code, 'Owls');
    streams.push(host.stream, phone.stream);
    // The host's stream to A is dead on the client side only (A still holds it). It reattaches on B.
    const r = await req(B.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, epoch: host.view.epoch, snapshot: host.snap, game: host.game } });
    assert.equal(r.data.adopted, true);
    let vB = null;
    const sB = openStream(B.port, host.url({ epoch: r.data.epoch, rev: host.snap.rev, sepoch: host.snap.epoch }), (ev, d) => { if (ev === 'state') vB = d; });
    streams.push(sB);
    await until(() => vB, 2000, 'attached on B');
    assert.equal(A.app.live.sessions.get(host.code).attached, true, 'two attached instances (the split)');
    // One ping of the burst reaches A: it steps down and its phone stream gets "bye" right away.
    const p = await req(A.port, '/api/sessions/' + host.code + '/ping', { method: 'POST', body: { key: host.key, epoch: vB.epoch, sepoch: vB.snapshot.epoch, rev: vB.snapshot.rev, aid: vB.attachId } });
    assert.equal(p.data.demoted, true);
    await phone.stream.done;
    assert.ok(phone.stream.events.some((e) => e.ev === 'bye'));
    assert.equal(A.app.live.sessions.get(host.code).attached, false);
  } finally { for (const s of streams) s.close(); await A.stop(); await B.stop(); }
});

// ================================================================== 4. phones when the host stream leaves
test('blob: when the last host stream leaves, its phones get "bye" after hostGoneGraceMs (not the long grace), unless the host is back', async () => {
  const inst = await instance({ live: { unattachedGraceMs: 60000, hostGoneGraceMs: 600, streamLifetimeMs: 0 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    const phone = await phoneOn(inst.port, host.code, 'Owls');
    streams.push(phone.stream);
    // A reload: the host stream drops and is back on this instance 200 ms later. The phone stays.
    host.stream.close();
    await until(() => !inst.app.live.sessions.get(host.code).attached, 2000, 'unattached');
    assert.equal((await phone.act('ping')).status, 503, 'no changes while no host is attached');
    await sleep(200);
    host.view = null;
    host.stream = openStream(inst.port, host.url(), (ev, d) => { if (ev === 'state') { host.view = d; host.snap = d.snapshot; } });
    await until(() => host.view, 2000, 'host back');
    await sleep(900);
    assert.ok(!phone.stream.events.some((e) => e.ev === 'bye'), 'the phone was not sent away');
    assert.equal(phone.view.epoch, host.view.epoch, 'the phone has the new epoch');
    // The host does not come back: the phone is sent away after ~600 ms.
    const t0 = Date.now();
    host.stream.close();
    await phone.stream.done;
    const took = Date.now() - t0;
    assert.ok(took >= 450 && took < 1500, 'phone sent away after ' + took + ' ms');
    assert.equal(phone.stream.events[phone.stream.events.length - 1].ev, 'bye');
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

test('blob: a host stream that reaches its planned end and reconnects here keeps the phones', async () => {
  const inst = await instance({ live: { unattachedGraceMs: 60000, hostGoneGraceMs: 800, streamLifetimeMs: 1500 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    await sleep(700); // the phone's own planned end comes ~700 ms after the host's
    const phone = await phoneOn(inst.port, host.code, 'Owls');
    streams.push(host.stream, phone.stream);
    await host.stream.done;
    assert.ok(host.stream.last('bye'), 'planned end');
    const t = Date.now();
    host.view = null;
    host.stream = openStream(inst.port, host.url(), (ev, d) => { if (ev === 'state') { host.view = d; host.snap = d.snapshot; } });
    streams.push(host.stream);
    await until(() => host.view, 2000, 'host back');
    await sleep(Math.max(0, 450 - (Date.now() - t)));
    assert.ok(!phone.stream.events.some((e) => e.ev === 'bye'), 'the phone stayed across the host reconnect');
    assert.equal(phone.view.epoch, host.view.epoch);
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

// ================================================================== 5 + 7. buzz rules
test('buzz: names its card and buzzing round; a late press never lands on the next card or a reopened question', () => {
  let t = 1_000_000;
  const s = S.createSession(seedGame, 'phones', t, { code: '1234', hostKey: 'k' });
  const a = S.joinPlayer(s, { name: 'Owls', avatar: null, token: 'ta' }, t).team.id;
  const b = S.joinPlayer(s, { name: 'Bats', avatar: null, token: 'tb' }, t).team.id;
  const c = S.joinPlayer(s, { name: 'Cats', avatar: null, token: 'tc' }, t).team.id;
  assert.equal(S.applyHostAction(s, { type: 'start', skipIntro: true }, t).ok, true);
  assert.equal(S.applyHostAction(s, { type: 'openCard', roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, t).ok, true);
  const card1 = S.viewFor(s, 'player', a, t).card;
  assert.equal(card1.buzzSeq, 1);
  S.applyHostAction(s, { type: 'closeCard' }, t);
  S.applyHostAction(s, { type: 'openCard', roundIndex: 0, categoryIndex: 1, rowIndex: 0 }, t);
  // A press made on card 1, arriving now: refused.
  let r = S.applyPlayerAction(s, a, { type: 'buzz', cardId: card1.id, buzzSeq: 1 }, t);
  assert.deepEqual([r.ok, r.status, r.error], [false, 409, 'That question has closed']);
  assert.equal(s.card.stage, 'question');
  const card2 = S.viewFor(s, 'player', a, t).card;
  // Buzzing on the right card works; a teammate's phone (same team) then gets a friendly no-op.
  r = S.applyPlayerAction(s, a, { type: 'buzz', cardId: card2.id, buzzSeq: card2.buzzSeq }, t);
  assert.equal(r.first, true);
  const v = s.version;
  r = S.applyPlayerAction(s, a, { type: 'buzz', cardId: card2.id, buzzSeq: card2.buzzSeq }, t + 5);
  assert.deepEqual([r.ok, r.first, r.teamAnswering, r.noop], [true, false, true, true]);
  assert.equal(s.version, v, 'nothing changed');
  // Another team still gets "too late".
  assert.equal(S.applyPlayerAction(s, b, { type: 'buzz', cardId: card2.id, buzzSeq: card2.buzzSeq }, t).error, 'Too late - another team buzzed first');
  // Wrong answer: buzzing reopens with a new buzzSeq; a press from the earlier round is refused.
  S.applyHostAction(s, { type: 'judge', correct: false }, t + 10);
  assert.equal(s.card.stage, 'question');
  assert.equal(s.card.buzzSeq, card2.buzzSeq + 1);
  assert.equal(S.applyPlayerAction(s, b, { type: 'buzz', cardId: card2.id, buzzSeq: card2.buzzSeq }, t + 11).error, 'That question has closed');
  assert.equal(S.applyPlayerAction(s, b, { type: 'buzz', cardId: card2.id, buzzSeq: s.card.buzzSeq }, t + 12).first, true);
  // Without the fields (older page) a buzz is still accepted.
  S.applyHostAction(s, { type: 'clearBuzz' }, t + 13);
  assert.equal(S.applyPlayerAction(s, c, { type: 'buzz' }, t + 14).first, true);
  // Time up, then +10 s reopens: new buzzSeq too.
  S.applyHostAction(s, { type: 'clearBuzz' }, t + 15);
  const seq = s.card.buzzSeq;
  S.tick(s, t + 60000);
  assert.equal(s.card.closedReason, 'timeup');
  S.applyHostAction(s, { type: 'timerAdd', seconds: 10 }, t + 60001);
  assert.equal(s.card.stage, 'question');
  assert.equal(s.card.buzzSeq, seq + 1);
});

test('blob: a teammate\'s buzz over HTTP answers 200 without a new state; a buzz for a closed card answers 409', async () => {
  const inst = await instance();
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    const p1 = await phoneOn(inst.port, host.code, 'Owls');
    streams.push(host.stream, p1.stream);
    await host.act('start', { skipIntro: true });
    await host.act('openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
    await until(() => p1.view.card, 2000, 'card');
    const { id, buzzSeq } = p1.view.card;
    assert.equal((await p1.act('buzz', { cardId: id, buzzSeq })).data.first, true);
    const rev = inst.app.live.sessions.get(host.code).rev;
    const again = await p1.act('buzz', { cardId: id, buzzSeq }); // the team's second phone (same credentials)
    assert.equal(again.status, 200);
    assert.equal(again.data.teamAnswering, true);
    assert.equal(inst.app.live.sessions.get(host.code).rev, rev, 'no new revision for a no-op');
    assert.equal((await p1.act('buzz', { cardId: 'k-not-this-one', buzzSeq })).status, 409);
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

// ================================================================== 8. storage limit + auth reads
test('blob: storage limit / rate limit errors answer 503 with a clear message (fake store and the real adapter mapping)', async () => {
  const inst = await instance();
  try {
    const cookie = await signIn(inst.port);
    const g = (await req(inst.port, '/api/games/fix-quiz', { cookie })).data;
    inst.adapter.fail = 'limit';
    const r = await req(inst.port, '/api/games/fix-quiz', { method: 'PUT', body: g, cookie });
    assert.equal(r.status, 503);
    assert.equal(r.data.storage, 'limit');
    assert.match(r.data.error, /Storage limit reached for this month/);
    assert.equal(r.data.retry, undefined, 'not a live-game retry answer');
    inst.adapter.fail = 'busy';
    const b = await req(inst.port, '/api/games', { cookie });
    assert.equal(b.status, 503); assert.equal(b.data.storage, 'busy');
    inst.adapter.fail = null;
    assert.equal((await req(inst.port, '/api/games/fix-quiz', { method: 'PUT', body: g, cookie })).status, 200);
  } finally { await inst.stop(); }

  // The @vercel/blob SDK's errors are recognised by class (an injected stand-in SDK here).
  class BlobError extends Error {}
  class BlobStoreSuspendedError extends BlobError {}
  class BlobServiceRateLimited extends BlobError {}
  class BlobPreconditionFailedError extends BlobError {}
  let mode = 'suspended';
  const sdk = {
    BlobError, BlobStoreSuspendedError, BlobServiceRateLimited, BlobPreconditionFailedError,
    async put() { throw mode === 'suspended' ? new BlobStoreSuspendedError('This store has been suspended.') : new BlobServiceRateLimited('Too many requests'); },
    async get() { throw new BlobError('Failed to fetch blob: 403 Forbidden'); },
    async del() {},
  };
  const ad = createVercelBlobAdapter({ token: 'x', sdk });
  await assert.rejects(ad.putText('bb/data.json', '{}', {}), (e) => e.status === 503 && e.storage === 'limit');
  mode = 'rate';
  await assert.rejects(ad.putBytes('bb/uploads/x', Buffer.from('x'), 'image/png'), (e) => e.status === 503 && e.storage === 'busy');
  await assert.rejects(ad.getText('bb/data.json'), (e) => e.status === 503 && e.storage === 'limit');
});

test('blob: signed-in editor saves cost one data.json read each (no separate passcode read), and an old cookie is still refused', async () => {
  let clock = Date.now();
  const adapter = createMemoryBlobAdapter();
  const inst = await instance({ adapter, now: () => clock });
  const inst2 = await instance({ adapter, now: () => clock });
  try {
    const cookie = await signIn(inst.port);
    const g = (await req(inst.port, '/api/games/fix-quiz', { cookie })).data;
    for (let i = 0; i < 3; i++) {
      clock += 61000; // saves 60 s apart: the cached passcode record is always "old"
      const before = adapter.stats.gets;
      g.title = 'Save ' + i;
      const r = await req(inst.port, '/api/games/fix-quiz', { method: 'PUT', body: g, cookie });
      assert.equal(r.status, 200);
      assert.equal(adapter.stats.gets - before, 1, 'one read: the save\'s own read of data.json');
    }
    // The passcode is changed on another instance; this instance's cached record is old by now.
    const ch = await req(inst2.port, '/api/auth/change', { method: 'POST', body: { current: PASS, next: 'a new passcode 456' }, cookie });
    assert.equal(ch.status, 200);
    clock += 61000;
    const before = JSON.parse(adapter.files.get('bb/data.json').buf.toString('utf8')).games['fix-quiz'].title;
    g.title = 'Should not be written';
    const r = await req(inst.port, '/api/games/fix-quiz', { method: 'PUT', body: g, cookie });
    assert.equal(r.status, 401);
    assert.equal(r.data.auth, true);
    assert.equal(JSON.parse(adapter.files.get('bb/data.json').buf.toString('utf8')).games['fix-quiz'].title, before, 'nothing written');
    assert.equal((await req(inst.port, '/api/games', { cookie })).status, 401);
    assert.equal((await req(inst.port, '/api/games', { cookie: ch.cookie })).status, 200);
  } finally { await inst.stop(); await inst2.stop(); }
});

// ================================================================== recheck: lease, attachments, rebase
test('blob: lease out keeps the phone streams (host asleep); new phone streams get retry {away}; the host proving itself resumes at once; awayLimitMs gives the game up', async () => {
  const inst = await instance({ live: { leaseMs: 400, proveEveryMs: 50, awayLimitMs: 1500, unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    const phone = await phoneOn(inst.port, host.code, 'Owls');
    streams.push(host.stream, phone.stream);
    await host.ping();
    await sleep(700); // the host laptop sleeps: no pings, lease out
    assert.equal((await phone.act('buzz')).status, 503, 'changes wait while the lease is out');
    await until(() => phone.stream.events.some((e) => e.ev === 'away'), 1000, 'phones told the host is away');
    assert.deepEqual(phone.stream.last('away').d, { away: true });
    await sleep(400);
    assert.ok(!phone.stream.events.some((e) => e.ev === 'bye'), 'the phone stream stays open');
    // A phone (re)connecting now is told the host is away (it keeps polling every 1-2 s).
    const late = openStream(inst.port, '/api/sessions/' + host.code + '/events?' + qs({ role: 'player', playerId: phone.creds.playerId, token: phone.creds.token, gid: phone.creds.gid }));
    await late.done;
    assert.deepEqual(late.events.map((e) => [e.ev, e.d]), [['retry', { away: true }]]);
    // The host wakes: one ping with its aid, and the open phone stream gets the next change right away.
    assert.equal((await host.ping()).data.attached, true);
    await until(() => phone.stream.last('away').d.away === false, 1000, 'phones told the host is back');
    const st = await req(inst.port, '/api/sessions/' + host.code + '?gid=' + phone.creds.gid);
    assert.equal(st.data.epoch, host.view.epoch); assert.equal(st.data.esig, host.view.esig);
    const n = phone.stream.events.length;
    assert.equal((await host.act('setMuted', { muted: true })).status, 200);
    await until(() => phone.stream.events.length > n, 1000, 'phone got the change on its old stream');
    // Away for good: after leaseMs + awayLimitMs without proof every stream here is sent away.
    await until(() => !inst.app.live.sessions.get(host.code).attached, 4000, 'given up');
    await phone.stream.done;
    assert.equal(phone.stream.events[phone.stream.events.length - 1].ev, 'bye');
    assert.ok(host.stream.last('bye'));
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

test('blob: halfway through the lease the host is asked for proof while still serving; a host action with its key and aid renews the lease; another aid answers retry', async () => {
  const inst = await instance({ live: { leaseMs: 600, proveEveryMs: 100, unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(inst.port);
    const host = await hostOn(inst.port, cookie);
    streams.push(host.stream);
    await host.ping();
    await until(() => host.stream.events.some((e) => e.ev === 'prove'), 1000, 'early prove');
    assert.equal((await host.act('setMuted', { muted: true })).status, 200, 'still serving when proof is asked');
    // Host actions that name this attachment are proof too (a throttled tab still clicks): no lease-out.
    for (let i = 0; i < 6; i++) {
      await sleep(200);
      assert.equal((await host.act('setMuted', { muted: i % 2 === 0, aid: host.view.attachId })).status, 200, 'action ' + i);
    }
    // An action that names another attachment: the host screen moved on, never applied here.
    const r = await host.act('setMuted', { muted: false, aid: 'not-this-one' });
    assert.equal(r.status, 503); assert.equal(r.data.retry, true);
    // Without key + aid an action proves nothing.
    await sleep(700);
    assert.equal((await host.act('setMuted', { muted: false })).status, 503);
  } finally { for (const s of streams) s.close(); await inst.stop(); }
});

test('blob: a host change acknowledged by the old instance while the screen re-attached elsewhere is handed to the new attachment (rebase), never lost', async () => {
  const adapter = createMemoryBlobAdapter();
  const A = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const B = await instance({ adapter, live: { unattachedGraceMs: 60000 } });
  const streams = [];
  try {
    const cookie = await signIn(A.port);
    const host = await hostOn(A.port, cookie);
    streams.push(host.stream);
    const team = (await req(A.port, '/api/sessions/' + host.code + '/join', { method: 'POST', body: { name: 'Owls' } })).data.playerId;
    await host.act('start', { skipIntro: true });
    await host.act('adjustScore', { teamId: team, delta: 100 });
    await until(() => host.view.teams[0].score === 100, 2000, 'score 100');
    const aidA = host.view.attachId;
    const snapA = host.snap;
    // Wi-Fi blip: the screen re-attaches on B from its backup; A is never told and stays attached.
    const r = await req(B.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, epoch: host.view.epoch, snapshot: snapA, game: host.game } });
    assert.equal(r.data.adopted, true);
    let vB = null;
    const sB = openStream(B.port, host.url({ epoch: r.data.epoch, rev: snapA.rev, sepoch: snapA.epoch }), (ev, d) => { if (ev === 'state') vB = d; });
    streams.push(sB);
    await until(() => vB, 2000, 'attached on B');
    assert.deepEqual(vB.base, { epoch: snapA.epoch, rev: snapA.rev }, 'host states name the copy the attachment was built from');
    // ...while the click +50 (sent before the screen saw B) reaches A and is acknowledged there.
    const click = await req(A.port, '/api/sessions/' + host.code + '/host', { method: 'POST', body: { key: host.key, type: 'adjustScore', teamId: team, delta: 50, epoch: snapA.epoch, aid: aidA } });
    assert.equal(click.status, 200);
    const acked = click.data.state.snapshot;
    assert.equal(acked.epoch, vB.base.epoch); assert.ok(acked.rev > vB.base.rev);
    // Once the screen shows B, a click naming B's attachment is refused by A (stale attachment).
    assert.equal((await req(A.port, '/api/sessions/' + host.code + '/host', { method: 'POST', body: { key: host.key, type: 'adjustScore', teamId: team, delta: 1, epoch: snapA.epoch, aid: vB.attachId } })).status, 503);
    // The screen sees base (e1, r5) < its acknowledged (e1, r6): it sends that snapshot to B's attachment.
    assert.equal((await req(A.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, snapshot: acked, rebase: { aid: vB.attachId } } })).status, 503, 'not B: retry elsewhere');
    const revB = vB.rev;
    const rb = await req(B.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, epoch: vB.epoch, snapshot: acked, rebase: { aid: vB.attachId } } });
    assert.equal(rb.status, 200, JSON.stringify(rb.data));
    assert.equal(rb.data.rebased, true);
    await until(() => vB.rev > revB, 2000, 'B broadcast the rebased state');
    assert.equal(vB.teams[0].score, 150, 'the acknowledged +50 survived');
    assert.equal(vB.epoch, r.data.epoch + 1);
    assert.deepEqual(vB.base, { epoch: acked.epoch, rev: acked.rev });
    // Sending it again changes nothing.
    const again = await req(B.port, '/api/sessions/' + host.code + '/restore', { method: 'POST', body: { key: host.key, snapshot: acked, rebase: { aid: vB.attachId } } });
    assert.equal(again.data.adopted, false);
  } finally { for (const s of streams) s.close(); await A.stop(); await B.stop(); }
});

// ================================================================== browser helpers (common.js in Node)
async function loadCommon() {
  globalThis.location = { href: 'http://x.test/play/1234', pathname: '/play/1234', search: '' };
  // package.json says CommonJS, so load a copy with the .mjs extension (the browser loads it as a module).
  const copy = path.join(SEED, 'common-' + Date.now() + '.mjs');
  fs.copyFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), copy);
  const mod = await import(pathToFileURL(copy).href);
  const listeners = {};
  globalThis.document = { visibilityState: 'visible', addEventListener: (n, f) => { listeners[n] = f; }, removeEventListener() {} };
  return mod;
}

test('common.js api(): buzzes retry fast (0-10 ms, then 30-80 ms) and give up after ~1.5 s; other calls keep 120-350 ms', async () => {
  const { api } = await loadCommon();
  const realFetch = globalThis.fetch;
  let times = [];
  globalThis.fetch = async () => { times.push(Date.now()); return new Response(JSON.stringify({ error: 'Reconnecting…', retry: true }), { status: 503 }); };
  try {
    const t0 = Date.now();
    await assert.rejects(api('/api/sessions/1234/player', { method: 'POST', body: {}, fastRetry: true, maxRetryMs: 1500 }), (e) => e.status === 503);
    const total = Date.now() - t0;
    assert.ok(total >= 1400 && total < 2300, 'gave up after ' + total + ' ms');
    const gaps = times.slice(1, 6).map((t, i) => t - times[i]);
    assert.ok(gaps.every((g) => g < 80), 'first retries are fast: ' + gaps);
    const later = times.slice(7).map((t, i) => t - times[i + 6]);
    assert.ok(later.length >= 8 && later.every((g) => g < 150), 'later buzz retries stay quick (a press is not lost to bad routing luck): ' + later);
    times = [];
    globalThis.fetch = async () => { times.push(Date.now()); return times.length < 3 ? new Response(JSON.stringify({ retry: true }), { status: 503 }) : new Response('{"ok":true}', { status: 200 }); };
    assert.deepEqual(await api('/api/sessions/1234/host', { method: 'POST', body: {} }), { ok: true });
    assert.ok(times[1] - times[0] >= 110, 'normal retry waits 120-350 ms');
  } finally { globalThis.fetch = realFetch; }
});

test('common.js subscribe(): a network error reconnects with fresh params (never the old URL); retries stay fast for 60 s after a state', async () => {
  const { subscribe, noteLiveState } = await loadCommon();
  const made = [];
  class FakeES {
    constructor(url) { this.url = url; this.readyState = 0; this.l = {}; made.push(this); }
    addEventListener(n, f) { (this.l[n] = this.l[n] || []).push(f); }
    emit(n, d) { for (const f of this.l[n] || []) f({ data: JSON.stringify(d) }); }
    close() { this.readyState = 2; this.closed = true; }
  }
  globalThis.EventSource = FakeES;
  let p = { epoch: 1, rev: 13 };
  const sub = subscribe('/api/sessions/1234/events?role=host&key=k', () => {}, () => {}, { params: () => p, giveUpMs: 0 });
  try {
    assert.match(made[0].url, /epoch=1&rev=13/);
    made[0].emit('state', { code: '1234', epoch: 1, rev: 13, phase: 'board' });
    p = { epoch: 2, rev: 27 };
    made[0].readyState = 0; // a network error: the browser would reconnect by itself with the same URL
    made[0].onerror();
    assert.equal(made[0].closed, true, 'the old EventSource is closed');
    await until(() => made.length === 2, 3000, 'reconnected');
    assert.match(made[1].url, /epoch=2&rev=27/);
    // Many "retry" answers in a row shortly after a state: every wait stays at 150-400 ms.
    for (let i = 0; i < 10; i++) {
      const cur = made[made.length - 1];
      const t0 = Date.now();
      cur.emit('retry', {});
      await until(() => made.length === 3 + i, 1000, 'retry ' + i);
      assert.ok(Date.now() - t0 < 600, 'retry ' + i + ' waited ' + (Date.now() - t0) + ' ms');
    }
    noteLiveState({ code: '1234', epoch: 2, rev: 27 });
  } finally { sub.close(); delete globalThis.EventSource; }
});

test('common.js subscribe(): "retry" {away} keeps polling every 1-2 s after a minute without a state; whenLive(); an action answer with a newer epoch reconnects the stream', async () => {
  const { subscribe, playerAction } = await loadCommon();
  const made = [];
  class FakeES {
    constructor(url) { this.url = url; this.readyState = 0; this.l = {}; made.push(this); }
    addEventListener(n, f) { (this.l[n] = this.l[n] || []).push(f); }
    emit(n, d) { for (const f of this.l[n] || []) f({ data: JSON.stringify(d) }); }
    close() { this.readyState = 2; this.closed = true; }
  }
  globalThis.EventSource = FakeES;
  const realNow = Date.now;
  const realFetch = globalThis.fetch;
  let shift = 0;
  Date.now = () => realNow() + shift;
  const sub = subscribe('/api/sessions/4321/events?role=player&playerId=p&token=t', () => {}, () => {}, { giveUpMs: 0 });
  try {
    assert.equal(sub.live(), false);
    const waiting = sub.whenLive(2000);
    made[0].emit('state', { code: '4321', epoch: 3, esig: 'x'.repeat(22), rev: 7, phase: 'board' });
    assert.equal(await waiting, true);
    assert.equal(sub.live(), true);
    // The host is away for long: more than a minute without a state, many retries.
    shift = 90000;
    const waits = [];
    for (let i = 0; i < 9; i++) {
      const cur = made[made.length - 1];
      const t0 = realNow();
      cur.emit('retry', { away: true });
      assert.equal(sub.live(), false);
      await until(() => made.length === 2 + i, 3000, 'retry ' + i);
      waits.push(realNow() - t0);
    }
    assert.ok(waits.slice(6).every((w) => w >= 900 && w < 2300), 'away: 1-2 s waits ' + waits);
    // A plain "retry" soon after a hinted one still waits 1-2 s (the hint is remembered for 30 s).
    const cur = made[made.length - 1];
    const t1 = realNow();
    let n = made.length;
    cur.emit('retry', {});
    await until(() => made.length === n + 1, 3000, 'retry after the hint');
    assert.ok(realNow() - t1 < 2300);
    // An action answer with a newer epoch than the stream's: the stream reconnects with it.
    made[made.length - 1].emit('state', { code: '4321', epoch: 3, esig: 'x'.repeat(22), rev: 8, phase: 'board' });
    n = made.length;
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, state: { code: '4321', epoch: 5, esig: 'y'.repeat(22), rev: 2 } }), { status: 200 });
    await playerAction('4321', { playerId: 'p', token: 't' }, { type: 'buzz' });
    await until(() => made.length === n + 1, 2000, 'stream reconnected after the newer epoch');
    assert.match(made[made.length - 1].url, /epoch=5/);
  } finally { sub.close(); Date.now = realNow; globalThis.fetch = realFetch; delete globalThis.EventSource; }
});

// creator.js saving: the saving section and the page-leave handlers, run in Node with small stand-ins.
function loadCreatorSaver({ blob }) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'creator.js'), 'utf8');
  const part = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); assert.ok(a >= 0 && b > a, 'creator.js section ' + from); return src.slice(a, b); };
  const saving = part('const saver = {', 'function openSignedOutDialog');
  const leave = part("document.addEventListener('focusout'", "// Ctrl+S saves now");
  const puts = [], keepalives = [], handlers = {};
  const btn = { hidden: true, classList: { toggle(c, v) { if (c === 'hidden') btn.hidden = !!v; } } };
  const status = { className: '', textContent: '', title: '' };
  const env = {
    document: { visibilityState: 'visible', querySelector: () => null, addEventListener: (n, f) => { handlers['doc:' + n] = f; } },
    window: { addEventListener: (n, f) => { handlers['win:' + n] = f; } },
    $: (sel) => (sel === '#save-now-btn' ? btn : sel === '#save-status' ? status : null),
    api: async (url, o) => { puts.push(JSON.parse(JSON.stringify(o.body))); return {}; },
    fetch: async (url, o) => { keepalives.push(o); return new Response('{}'); },
    serverInfo: () => Promise.resolve(blob ? { mode: 'blob', saveDebounceMs: 20000, saveMaxWaitMs: 120000, saveMinGapMs: 60000 } : { mode: 'local' }),
    toast() {}, refreshReadiness() {}, renderAll() {}, openModal: () => Promise.resolve(null), loginUrl: () => '/login',
  };
  const names = Object.keys(env);
  const body = 'let game = { id: "g", title: "T", rounds: [] }; const GAME_URL = "/api/games/g"; const el = () => ({});\n'
    + saving + '\n' + leave + '\nreturn { saver, pacing, touch, updateStatus, game: () => game };';
  const fns = new Function(...names, body)(...names.map((k) => env[k]));
  return Object.assign(fns, { puts, keepalives, handlers, btn, env });
}

test('creator.js (blob): hiding the tab within saveMinGapMs of the last save does not write; closing the tab writes once', async () => {
  const c = loadCreatorSaver({ blob: true });
  await sleep(10); // serverInfo() applied
  assert.equal(c.pacing.blob, true);
  c.saver.lastSavedAt = Date.now() - 5000; // saved 5 s ago
  c.touch();
  c.env.document.visibilityState = 'hidden';
  c.handlers['doc:visibilitychange']();
  await sleep(30);
  assert.equal(c.puts.length, 0, 'tab switch inside the 60 s gap: no storage write');
  assert.equal(c.btn.hidden, false, 'Save now is offered while changes wait');
  // Closing the tab: beforeunload sends the keepalive save, then the tab is hidden: no second write.
  c.env.document.visibilityState = 'visible';
  c.saver.lastSavedAt = Date.now() - 120000;
  c.handlers['win:beforeunload']({ preventDefault() {} });
  assert.equal(c.keepalives.length, 1);
  c.env.document.visibilityState = 'hidden';
  c.handlers['doc:visibilitychange']();
  c.handlers['win:pagehide']();
  await sleep(30);
  assert.equal(c.keepalives.length, 1, 'one keepalive');
  assert.equal(c.puts.length, 0, 'no second, normal save');
  clearTimeout(c.saver.timer);
  // Long after the last save, hiding the tab still saves at once.
  const d = loadCreatorSaver({ blob: true });
  await sleep(10);
  d.saver.lastSavedAt = Date.now() - 120000;
  d.touch();
  d.env.document.visibilityState = 'hidden';
  d.handlers['doc:visibilitychange']();
  await sleep(30);
  assert.equal(d.puts.length, 1);
  clearTimeout(d.saver.timer);
});

test('creator.js (local): Save now stays hidden while typing (no layout jump); hiding the tab saves at once', async () => {
  const c = loadCreatorSaver({ blob: false });
  await sleep(10);
  c.touch();
  assert.equal(c.btn.hidden, true, 'no Save now button for a 0.7 s wait');
  c.saver.failCount = 1; c.updateStatus();
  assert.equal(c.btn.hidden, false, 'but it is offered after a failed save');
  c.saver.failCount = 0;
  c.env.document.visibilityState = 'hidden';
  c.handlers['doc:visibilitychange']();
  await sleep(30);
  assert.equal(c.puts.length, 1);
  clearTimeout(c.saver.timer); clearTimeout(c.saver.retryTimer);
});

test('common.js subscribe(): after "away" the page asks the game status every ~5 s and moves to a higher epoch', async () => {
  const { subscribe } = await loadCommon();
  const made = [];
  class FakeES {
    constructor(url) { this.url = url; this.readyState = 0; this.l = {}; made.push(this); }
    addEventListener(n, f) { (this.l[n] = this.l[n] || []).push(f); }
    emit(n, d) { for (const f of this.l[n] || []) f({ data: JSON.stringify(d) }); }
    close() { this.readyState = 2; this.closed = true; }
  }
  globalThis.EventSource = FakeES;
  const realFetch = globalThis.fetch;
  const asked = [];
  let answer = { retry: true };
  globalThis.fetch = async (u) => { asked.push(u); return new Response(JSON.stringify(answer), { status: answer.retry ? 503 : 200 }); };
  const sub = subscribe('/api/sessions/5555/events?role=player&playerId=p&token=t&gid=G1', () => {}, () => {}, { giveUpMs: 0 });
  try {
    made[0].emit('state', { code: '5555', epoch: 4, esig: 'a'.repeat(22), rev: 3, phase: 'board' });
    made[0].emit('away', { away: true });
    await until(() => asked.length === 1, 7000, 'first status check');
    assert.match(asked[0], /^\/api\/sessions\/5555\?gid=G1&epoch=4/);
    assert.equal(made.length, 1, 'no answer from another instance: stay');
    answer = { exists: true, epoch: 6, esig: 'b'.repeat(22) };
    await until(() => made.length === 2, 7000, 'moved after a higher epoch');
    assert.match(made[1].url, /epoch=6&esig=b{22}/);
    // { away: false } (the host is back) stops the checks.
    made[1].emit('state', { code: '5555', epoch: 6, esig: 'b'.repeat(22), rev: 1, phase: 'board' });
    made[1].emit('away', { away: true });
    made[1].emit('away', { away: false });
    const k = asked.length;
    await sleep(6500);
    assert.equal(asked.length, k);
  } finally { sub.close(); globalThis.fetch = realFetch; delete globalThis.EventSource; }
});

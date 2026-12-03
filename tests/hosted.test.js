'use strict';
// Hosted mode (Vercel + Upstash Redis REST) against an in-process mock of the Upstash REST API.
// Two app instances share one mock Redis to simulate two serverless instances.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../server');
const { startMockUpstash } = require('./helpers/mock-upstash');
const { createHostedStore } = require('../lib/hosted-store');
const { createRedis, RedisError } = require('../lib/redis');
const storeLib = require('../lib/store');

const TOKEN = 'mock-token';
const SEED = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-seed-'));
const LOCAL_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-local-'));
const FWD = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'buzz.example.test' };
const PASS = 'correct horse battery';

let mock, A, B, portA, portB;
const extraApps = [];
const extraServers = [];

function mkApp(extra = {}) {
  return createApp(Object.assign({ port: 0, redis: { url: mock.url, token: TOKEN }, prefix: 't', seedDir: SEED, trustProxy: true, live: { seenReadMs: 300 } }, extra));
}

test.before(async () => {
  const seedGame = storeLib.normalizeGame({ id: 'seed-quiz', title: 'Seed quiz', rounds: [{ categories: [{ name: 'S', cards: [{ question: 'Seeded?', answer: 'Yes' }] }] }] });
  fs.writeFileSync(path.join(SEED, 'seed-quiz.json'), JSON.stringify(seedGame));
  fs.writeFileSync(path.join(SEED, 'BAD NAME.json'), '{}');
  mock = await startMockUpstash({ token: TOKEN });
  A = mkApp(); B = mkApp();
  portA = await A.start();
  portB = await B.start();
});
test.after(async () => {
  for (const a of [A, B, ...extraApps]) if (a) await a.stop();
  for (const s of extraServers) await new Promise((r) => { s.close(() => r()); s.closeAllConnections && s.closeAllConnections(); });
  await mock.close();
  fs.rmSync(SEED, { recursive: true, force: true });
  fs.rmSync(LOCAL_TMP, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(port, p, { method = 'GET', body, headers = {}, cookie } = {}) {
  const h = Object.assign({}, headers);
  if (body !== undefined && !(body instanceof Uint8Array)) h['Content-Type'] = 'application/json';
  if (cookie) h.Cookie = cookie;
  const res = await fetch('http://127.0.0.1:' + port + p, {
    method, headers: h,
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let data = null;
  try { data = JSON.parse(buf.toString('utf8')); } catch { data = buf; }
  const sc = res.headers.get('set-cookie');
  return { status: res.status, data, headers: res.headers, buf, cookie: sc ? sc.split(';')[0] : null, setCookie: sc };
}

// Minimal SSE client (any port). Records events, raw text and the end of the stream.
function sse(port, p) {
  const events = [];
  const waiters = [];
  let buf = '', raw = '', ended = false, headers = null;
  const endWaiters = [];
  const request = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    headers = res.headers;
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      raw += chunk;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        let ev = 'message', data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) ev = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (!data) continue;
        events.push({ event: ev, data: JSON.parse(data), at: Date.now() });
        flush();
      }
    });
    res.on('end', () => { ended = true; endWaiters.splice(0).forEach((f) => f()); });
  });
  request.on('error', () => {});
  function flush() {
    for (let k = waiters.length - 1; k >= 0; k--) {
      const w = waiters[k];
      const hit = events.slice(w.from).find(w.pred);
      if (hit) { waiters.splice(k, 1); clearTimeout(w.timer); w.resolve(hit); }
    }
  }
  return {
    events,
    get raw() { return raw; },
    get headers() { return headers; },
    get ended() { return ended; },
    next(pred, timeout = 3000, from = 0) {
      return new Promise((resolve, reject) => {
        const w = { pred, from, resolve };
        w.timer = setTimeout(() => reject(new Error('timeout waiting for event')), timeout);
        waiters.push(w);
        flush();
      });
    },
    waitEnd(timeout = 3000) {
      if (ended) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('stream did not end')), timeout);
        endWaiters.push(() => { clearTimeout(t); resolve(); });
      });
    },
    close() { request.destroy(); },
  };
}

let cookie = null; // host cookie, set in the auth test and reused

async function hostCookie() {
  if (cookie) return cookie;
  const st = (await req(portA, '/api/auth')).data;
  const r = st.claimed
    ? await req(portA, '/api/auth/login', { method: 'POST', body: { passcode: PASS }, headers: { 'X-Forwarded-For': '10.0.0.50' } })
    : await req(portA, '/api/auth/setup', { method: 'POST', body: { passcode: PASS }, headers: { 'X-Forwarded-For': '10.0.0.50' } });
  cookie = r.cookie;
  return cookie;
}

test('hosted: info, passcode claim/login/logout/change, rate limit, games behind the passcode, seeding once', async () => {
  const info = await req(portA, '/api/info', { headers: FWD });
  assert.equal(info.data.hosted, true);
  assert.equal(info.data.maxUploadBytes, 4 * 1024 * 1024);
  assert.deepEqual(info.data.lanUrls, []);
  assert.equal(info.data.preferredUrl, 'https://buzz.example.test');

  assert.deepEqual((await req(portA, '/api/auth')).data, { hosted: true, claimed: false, authed: false });
  for (const [m, p] of [['GET', '/api/games'], ['POST', '/api/games'], ['GET', '/api/games/seed-quiz'], ['DELETE', '/api/games/seed-quiz'], ['POST', '/api/sessions']]) {
    const r = await req(portA, p, { method: m, body: m === 'GET' || m === 'DELETE' ? undefined : {} });
    assert.equal(r.status, 401, m + ' ' + p);
    assert.equal(r.data.auth, true);
  }
  const upNoAuth = await req(portB, '/api/uploads', { method: 'POST', body: new Uint8Array([1, 2, 3]), headers: { 'Content-Type': 'image/png' } });
  assert.equal(upNoAuth.status, 401);

  // two cold starts seed concurrently: imported once, bad file names skipped
  await Promise.all([A.games.ensureSeeded(), B.games.ensureSeeded()]);
  assert.deepEqual(mock.state.exec(['SMEMBERS', 't:games']), ['seed-quiz']);

  const ip = { 'X-Forwarded-For': '10.0.0.1, 172.16.0.9' };
  assert.equal((await req(portA, '/api/auth/setup', { method: 'POST', body: { passcode: 'short' }, headers: ip })).status, 400);
  const setup = await req(portA, '/api/auth/setup', { method: 'POST', body: { passcode: PASS }, headers: ip });
  assert.equal(setup.status, 200);
  assert.match(setup.setCookie, /^bb_host=[^;]+; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  cookie = setup.cookie;
  assert.equal((await req(portB, '/api/auth/setup', { method: 'POST', body: { passcode: 'another passcode' }, headers: ip })).status, 409);
  assert.deepEqual((await req(portB, '/api/auth', { cookie })).data, { hosted: true, claimed: true, authed: true });
  assert.equal((await req(portB, '/api/auth')).data.authed, false);

  const list = await req(portB, '/api/games', { cookie });
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.map((g) => g.id), ['seed-quiz']);

  const tampered = cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA');
  assert.equal((await req(portA, '/api/games', { cookie: tampered })).status, 401);
  assert.equal((await req(portA, '/api/games', { cookie: 'bb_host=' + Buffer.from('1').toString('base64url') + '.x' })).status, 401);

  assert.equal((await req(portA, '/api/auth/login', { method: 'POST', body: { passcode: 'wrong passcode' }, headers: ip })).status, 403);
  const login = await req(portB, '/api/auth/login', { method: 'POST', body: { passcode: PASS }, headers: ip });
  assert.equal(login.status, 200);
  assert.ok(login.cookie.startsWith('bb_host='));

  // games CRUD (through both instances)
  const c = await req(portA, '/api/games', { method: 'POST', body: { title: 'Cloud night' }, cookie });
  assert.equal(c.status, 201);
  const g = c.data;
  g.rounds[0].categories[0].cards[0].question = 'Hi <b>there</b><script>x()</script>';
  const u = await req(portB, '/api/games/' + g.id, { method: 'PUT', body: g, cookie });
  assert.equal(u.status, 200);
  assert.equal(u.data.rounds[0].categories[0].cards[0].question, 'Hi <b>there</b>');
  assert.equal(u.data.createdAt, g.createdAt);
  assert.equal((await req(portA, '/api/games/' + g.id, { cookie })).data.rounds[0].categories[0].cards[0].question, 'Hi <b>there</b>');
  const d = await req(portA, '/api/games/' + g.id + '/duplicate', { method: 'POST', cookie });
  assert.equal(d.status, 201);
  assert.equal(d.data.title, 'Cloud night (copy)');
  const l2 = await req(portA, '/api/games', { cookie });
  assert.equal(l2.data.length, 3);
  assert.equal(l2.data.find((x) => x.id === g.id).filledCount, 1);
  assert.equal((await req(portB, '/api/games/' + d.data.id, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await req(portA, '/api/games/' + d.data.id, { cookie })).status, 404);
  assert.equal((await req(portA, '/api/games/' + d.data.id, { method: 'DELETE', cookie })).status, 404);
  assert.equal((await req(portA, '/api/games/' + d.data.id, { method: 'PUT', body: g, cookie })).status, 404);
  assert.equal((await req(portA, '/api/games/BAD_ID', { cookie })).status, 400);

  // logout clears the cookie
  const out = await req(portA, '/api/auth/logout', { method: 'POST', cookie });
  assert.match(out.setCookie, /Max-Age=0/);

  // change passcode rotates the cookie secret
  assert.equal((await req(portA, '/api/auth/change', { method: 'POST', body: { current: 'nope nope nope', next: 'brand new passcode' }, headers: ip })).status, 403);
  const ch = await req(portA, '/api/auth/change', { method: 'POST', body: { current: PASS, next: 'brand new passcode' }, headers: ip });
  assert.equal(ch.status, 200);
  assert.equal((await req(portA, '/api/games', { cookie })).status, 401, 'old cookie no longer works');
  assert.equal((await req(portA, '/api/games', { cookie: ch.cookie })).status, 200);
  const back = await req(portA, '/api/auth/change', { method: 'POST', body: { current: 'brand new passcode', next: PASS }, headers: { 'X-Forwarded-For': '10.0.0.2' } });
  cookie = back.cookie;
  assert.equal((await req(portA, '/api/games', { cookie })).status, 200);

  // rate limit: 10 attempts per 10 minutes per client IP (first X-Forwarded-For hop)
  const rl = { 'X-Forwarded-For': '10.9.9.9' };
  for (let i = 0; i < 10; i++) assert.equal((await req(i % 2 ? portA : portB, '/api/auth/login', { method: 'POST', body: { passcode: 'wrong ' + i + ' xxxx' }, headers: rl })).status, 403);
  const limited = await req(portA, '/api/auth/login', { method: 'POST', body: { passcode: PASS }, headers: rl });
  assert.equal(limited.status, 429);
  assert.match(limited.data.error, /Too many tries/);
  assert.equal((await req(portA, '/api/auth/login', { method: 'POST', body: { passcode: PASS }, headers: { 'X-Forwarded-For': '10.9.9.10' } })).status, 200);
});

async function makeLiveGame(ck) {
  const game = (await req(portA, '/api/games', { method: 'POST', body: { title: 'Live cloud' }, cookie: ck })).data;
  game.rounds[0].categories[0].cards[0].question = 'Question one';
  game.rounds[0].categories[0].cards[0].answer = 'HIDDEN-ANSWER';
  game.rounds[0].categories[0].cards[0].timeLimit = 10;
  await req(portA, '/api/games/' + game.id, { method: 'PUT', body: game, cookie: ck });
  return game;
}

test('hosted: live game across two instances (joins, buzz race, cross-instance SSE, presence, timer expiry, kick, idle cost)', async () => {
  const ck = await hostCookie();
  const game = await makeLiveGame(ck);
  const sres = await req(portA, '/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'phones' }, cookie: ck, headers: FWD });
  assert.equal(sres.status, 201);
  const { code, hostKey } = sres.data;
  assert.match(code, /^\d{4}$/);
  const info = await req(portB, '/api/sessions/' + code);
  assert.deepEqual([info.data.exists, info.data.title, info.data.phase], [true, 'Live cloud', 'lobby']);
  assert.equal((await req(portB, '/api/sessions/0000')).data.exists, false);

  const hostSse = sse(portA, '/api/sessions/' + code + '/events?role=host&key=' + hostKey);
  const first = await hostSse.next((e) => e.event === 'state');
  assert.equal(first.data.joinUrl, 'https://buzz.example.test/join?code=' + code);
  assert.deepEqual(first.data.lanUrls, []);
  assert.equal(hostSse.headers['content-type'], 'text/event-stream; charset=utf-8');
  assert.equal(hostSse.headers['cache-control'], 'no-cache, no-transform');
  assert.equal(hostSse.headers['x-accel-buffering'], 'no');
  assert.match(hostSse.raw, /^: open\n\nretry: 1000\n\n/);
  const badHost = sse(portB, '/api/sessions/' + code + '/events?role=host&key=wrong');
  assert.equal((await badHost.next((e) => e.event === 'fatal')).data.reason, 'bad-key');
  badHost.close();
  const missing = sse(portB, '/api/sessions/0000/events?role=host&key=x');
  assert.equal((await missing.next((e) => e.event === 'fatal')).data.reason, 'not-found');
  missing.close();

  // 8 concurrent joins through alternating instances: none lost
  const tiny = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const joins = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    req(i % 2 ? portB : portA, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Team ' + i, avatar: i === 0 ? tiny : null } })));
  for (const r of joins) assert.equal(r.status, 201, JSON.stringify(r.data));
  const P = joins.map((r) => r.data);
  assert.equal(new Set(P.map((x) => x.playerId)).size, 8);
  const hv8 = await hostSse.next((e) => e.event === 'state' && e.data.teams.length === 8, 3000);
  assert.ok(!JSON.stringify(hv8.data).includes('base64'), 'photos are not in the state');
  const withPic = hv8.data.teams.find((t) => t.name === 'Team 0');
  const av = await req(portB, withPic.avatarUrl);
  assert.equal(av.status, 200);
  assert.equal(av.headers.get('content-type'), 'image/png');
  assert.ok(!mock.state.exec(['GET', 't:sess:' + code]).includes('base64'), 'photos are stored outside the session');

  // player stream on B; host on A sees the team connected (presence through Redis)
  const p0 = sse(portB, '/api/sessions/' + code + '/events?role=player&playerId=' + P[0].playerId + '&token=' + P[0].token);
  const p0first = await p0.next((e) => e.event === 'state');
  assert.equal(p0first.data.me.id, P[0].playerId);
  await hostSse.next((e) => e.event === 'state' && (e.data.teams.find((t) => t.id === P[0].playerId) || {}).connected === true, 3000);
  const badTok = sse(portA, '/api/sessions/' + code + '/events?role=player&playerId=' + P[0].playerId + '&token=nope');
  assert.equal((await badTok.next((e) => e.event === 'fatal')).data.reason, 'unknown-player');
  badTok.close();

  const H = (port, body) => req(port, '/api/sessions/' + code + '/host', { method: 'POST', body: Object.assign({ key: hostKey }, body) });
  const PA = (port, who, body) => req(port, '/api/sessions/' + code + '/player', { method: 'POST', body: Object.assign({ playerId: who.playerId, token: who.token }, body) });
  assert.equal((await H(portB, { type: 'start', key: 'bad' })).status, 403);
  assert.equal((await H(portB, { type: 'start' })).status, 200);
  assert.equal((await H(portA, { type: 'skipIntro' })).data.state.phase, 'board');

  // a change made on B reaches the host stream on A within about a second
  const t0 = Date.now();
  const open = await H(portB, { type: 'openCard', roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
  assert.equal(open.status, 200);
  assert.equal(open.data.state.card.answer, 'HIDDEN-ANSWER');
  assert.equal(open.data.state.teams.find((t) => t.id === P[0].playerId).connected, true, 'host response carries presence');
  const seen = await hostSse.next((e) => e.event === 'state' && e.data.card && e.data.card.stage === 'question', 1500);
  assert.ok(seen.at - t0 < 1200, 'cross-instance update took ' + (seen.at - t0) + ' ms');
  const pCard = await p0.next((e) => e.event === 'state' && e.data.card && e.data.card.stage === 'question');
  assert.equal(pCard.data.card.answer, null);
  assert.ok(!p0.events.some((e) => JSON.stringify(e.data).includes('HIDDEN-ANSWER')), 'answer never sent to phones');
  assert.ok(Math.abs(pCard.data.serverNow - Date.now()) < 2000);

  // 5 concurrent buzzes through both instances: exactly one winner
  const buzzes = await Promise.all(P.slice(0, 5).map((who, i) => PA(i % 2 ? portA : portB, who, { type: 'buzz' })));
  const wins = buzzes.filter((r) => r.status === 200);
  assert.equal(wins.length, 1, buzzes.map((r) => r.status).join(','));
  for (const r of buzzes) if (r.status !== 200) assert.equal(r.status, 409);
  const winner = P[buzzes.findIndex((r) => r.status === 200)];
  const answering = await hostSse.next((e) => e.event === 'state' && e.data.card && e.data.card.stage === 'answering', 1500);
  assert.equal(answering.data.card.activeTeamId, winner.playerId);
  assert.equal((await H(portA, { type: 'judge', correct: true })).data.state.pickerId, winner.playerId);
  await H(portB, { type: 'closeCard' });

  // timer expiry is driven by the hub loop (no request triggers it)
  await H(portA, { type: 'unuseCard', cardId: game.rounds[0].categories[0].cards[0].id });
  await H(portA, { type: 'openCard', roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
  const added = await H(portB, { type: 'timerAdd', seconds: -9 });
  assert.equal(added.status, 200);
  assert.ok(added.data.state.card.timer.remainingMs <= 1000);
  const tu = await hostSse.next((e) => e.event === 'state' && e.data.card && e.data.card.closedReason === 'timeup', 3000);
  assert.equal(tu.data.card.buzzOpen, false);
  await p0.next((e) => e.event === 'state' && e.data.card && e.data.card.closedReason === 'timeup', 2000);

  // a real disconnect clears presence; kick sends fatal to the phone on the other instance
  const p1 = sse(portA, '/api/sessions/' + code + '/events?role=player&playerId=' + P[1].playerId + '&token=' + P[1].token);
  await hostSse.next((e) => e.event === 'state' && (e.data.teams.find((t) => t.id === P[1].playerId) || {}).connected === true, 2000);
  p1.close();
  await hostSse.next((e) => e.event === 'state' && (e.data.teams.find((t) => t.id === P[1].playerId) || {}).connected === false, 3000);
  assert.equal((await H(portA, { type: 'removeTeam', teamId: P[0].playerId })).status, 200);
  const kicked = await p0.next((e) => e.event === 'fatal', 2000);
  assert.equal(kicked.data.reason, 'removed');
  await p0.waitEnd();

  // idle sessions cost nothing: after the last stream closes, no more Redis commands
  hostSse.close();
  await sleep(700);
  assert.equal(A.live.hubs.size, 0);
  assert.equal(B.live.hubs.size, 0);
  const before = mock.stats.commands;
  await sleep(1300);
  assert.equal(mock.stats.commands, before, 'no Redis commands while nobody is watching');
});

test('hosted: uploads round trip with Range, immutable caching and the 4 MB cap', async () => {
  const ck = await hostCookie();
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
  const up = await req(portA, '/api/uploads', { method: 'POST', body: png, headers: { 'Content-Type': 'image/png' }, cookie: ck });
  assert.equal(up.status, 201);
  assert.match(up.data.url, /^\/uploads\/[a-z0-9]+-[0-9a-f]{16}\.png$/);
  const got = await req(portB, up.data.url); // B has no cache: read from Redis
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.deepEqual([...got.buf], [...png]);
  const ranged = await req(portB, up.data.url, { headers: { Range: 'bytes=2-5' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get('content-range'), 'bytes 2-5/10');
  assert.deepEqual([...ranged.buf], [0x4e, 0x47, 1, 2]);
  const tail = await req(portA, up.data.url, { headers: { Range: 'bytes=-3' } });
  assert.deepEqual([...tail.buf], [4, 5, 6]);
  assert.equal((await req(portA, up.data.url, { headers: { Range: 'bytes=50-60' } })).status, 416);
  assert.equal((await req(portA, '/uploads/nothing-here.png')).status, 404);
  assert.equal((await req(portA, '/uploads/..%2fx')).status, 404);

  const four = await req(portA, '/api/uploads', { method: 'POST', body: new Uint8Array(4 * 1024 * 1024), headers: { 'Content-Type': 'audio/mpeg' }, cookie: ck });
  assert.equal(four.status, 201);
  const over = await req(portA, '/api/uploads', { method: 'POST', body: new Uint8Array(4 * 1024 * 1024 + 1), headers: { 'Content-Type': 'audio/mpeg' }, cookie: ck });
  assert.equal(over.status, 413);
  assert.equal(over.data.error, 'Files can be up to 4 MB on the hosted site');
  assert.equal((await req(portA, '/api/uploads', { method: 'POST', body: png, headers: { 'Content-Type': 'image/svg+xml' }, cookie: ck })).status, 415);
  const mp3 = await req(portB, four.data.url, { headers: { Range: 'bytes=0-1' } });
  assert.equal(mp3.status, 206);
  assert.equal(mp3.headers.get('content-range'), 'bytes 0-1/' + 4 * 1024 * 1024);
});

test('hosted: streams end with "bye" after their lifetime', async () => {
  const C = mkApp({ live: { streamLifetimeMs: 600 } });
  extraApps.push(C);
  const portC = await C.start();
  const ck = await hostCookie();
  const game = await makeLiveGame(ck);
  const { code, hostKey } = (await req(portC, '/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'manual' }, cookie: ck })).data;
  const s = sse(portC, '/api/sessions/' + code + '/events?role=host&key=' + hostKey);
  await s.next((e) => e.event === 'state');
  const t0 = Date.now();
  const bye = await s.next((e) => e.event === 'bye', 3000);
  assert.deepEqual(bye.data, {});
  await s.waitEnd(1000);
  assert.ok(Date.now() - t0 < 1500);
  assert.ok(s.raw.endsWith('event: bye\ndata: {}\n\n'));
  await sleep(500);
  assert.equal(C.live.hubs.size, 0);
});

let getterCalls = 0;
test('hosted: pre-parsed req.body and request paths recovered from rewrite headers', async () => {
  const ck = await hostCookie();
  const game = await makeLiveGame(ck);
  // A wrapper that behaves like Vercel with its Node helpers on: it parses the body before the handler runs.
  const wrapper = http.createServer((rq, rs) => {
    const chunks = [];
    rq.on('data', (c) => chunks.push(c));
    rq.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const mode = rq.headers['x-test-body'];
      if (mode === 'object') rq.body = text ? JSON.parse(text) : {};
      else if (mode === 'string') rq.body = text;
      else if (mode === 'buffer') rq.body = Buffer.concat(chunks);
      else if (mode === 'throwing') {
        Object.defineProperty(rq, 'body', { configurable: true, get() { getterCalls++; throw Object.assign(new Error('Invalid JSON'), { statusCode: 400 }); } });
      }
      A.handler(rq, rs);
    });
  });
  extraServers.push(wrapper);
  const portW = await new Promise((r) => wrapper.listen(0, '127.0.0.1', () => r(wrapper.address().port)));

  const s = await req(portW, '/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'phones' }, cookie: ck, headers: Object.assign({ 'X-Test-Body': 'object' }, FWD) });
  assert.equal(s.status, 201);
  const { code } = s.data;
  for (const mode of ['object', 'string', 'buffer']) {
    const j = await req(portW, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Via ' + mode }, headers: { 'X-Test-Body': mode } });
    assert.equal(j.status, 201, mode);
    assert.equal(j.data.name, 'Via ' + mode);
  }
  const up = await req(portW, '/api/uploads', { method: 'POST', body: new Uint8Array([9, 8, 7]), headers: { 'Content-Type': 'image/gif', 'X-Test-Body': 'buffer' }, cookie: ck });
  assert.equal(up.status, 201);
  assert.deepEqual([...(await req(portA, up.data.url)).buf], [9, 8, 7]);
  const bad = await req(portW, '/api/sessions/' + code + '/join', { method: 'POST', body: new TextEncoder().encode('{nope'), headers: { 'X-Test-Body': 'string', 'Content-Type': 'application/json' } });
  assert.equal(bad.status, 400);
  // Vercel's helpers throw from the req.body getter on malformed JSON: a 400, not a 500
  const badGetter = await req(portW, '/api/sessions/' + code + '/join', { method: 'POST', body: new TextEncoder().encode('{nope'), headers: { 'X-Test-Body': 'throwing', 'Content-Type': 'application/json' } });
  assert.equal(badGetter.status, 400);
  assert.equal(badGetter.data.error, 'Request body must be a JSON object');
  // a refused call (401) must not touch the getter at all
  getterCalls = 0;
  const refused = await req(portW, '/api/games', { method: 'POST', body: { title: 'x' }, headers: { 'X-Test-Body': 'throwing' } });
  assert.equal(refused.status, 401);
  assert.equal(getterCalls, 0);

  // URL recovery: the function may see /api/index instead of the original path
  const viaOriginal = await req(portA, '/api/index', { headers: { 'X-Vercel-Original-Url': '/api/sessions/' + code } });
  assert.equal(viaOriginal.data.exists, true);
  const viaFwd = await req(portA, '/api/index', { headers: { 'X-Forwarded-Uri': '/api/info' } });
  assert.equal(viaFwd.data.hosted, true);
  const viaMatched = await req(portA, '/api/index?x=1', { headers: { 'X-Matched-Path': '/api/info' } });
  assert.equal(viaMatched.data.name, 'Buzzboard');
  const joined = (await req(portB, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Query path' } })).data;
  const viaQuery = await req(portA, '/api/index?__path=' + encodeURIComponent('/api/sessions/' + code) + '&playerId=' + joined.playerId + '&token=' + joined.token);
  assert.deepEqual(viaQuery.data.player, { valid: true, name: 'Query path' });
  const viaQueryUpload = await req(portA, '/api/index?__path=' + up.data.url);
  assert.deepEqual([...viaQueryUpload.buf], [9, 8, 7]);
  assert.equal((await req(portA, '/api/index')).status, 404);
});

test('local mode: info reports limits, no passcode, optional stream lifetime', async () => {
  const L = createApp({ port: 0, redis: null, dataDir: LOCAL_TMP, streamLifetimeMs: 400 });
  extraApps.push(L);
  const portL = await L.start();
  const info = await req(portL, '/api/info');
  assert.equal(info.data.hosted, false);
  assert.equal(info.data.maxUploadBytes, 25 * 1024 * 1024);
  assert.deepEqual((await req(portL, '/api/auth')).data, { hosted: false, claimed: false, authed: true });
  assert.equal((await req(portL, '/api/games')).status, 200);
  assert.equal((await req(portL, '/api/auth/login', { method: 'POST', body: { passcode: 'whatever123' } })).status, 404);
  // rewrite-header recovery is hosted-only: locally /api/index is just a missing route
  assert.equal((await req(portL, '/api/index', { headers: { 'X-Forwarded-Uri': '/api/info' } })).status, 404);
  const g = (await req(portL, '/api/games', { method: 'POST', body: { title: 'Local' } })).data;
  const { code, hostKey } = (await req(portL, '/api/sessions', { method: 'POST', body: { gameId: g.id, mode: 'manual' } })).data;
  const s = sse(portL, '/api/sessions/' + code + '/events?role=host&key=' + hostKey);
  await s.next((e) => e.event === 'state');
  await s.next((e) => e.event === 'bye', 2000);
  await s.waitEnd(1000);
});

// ---------------------------------------------------------------- regressions (review findings)

// fetch that waits `ms` before sending, but gives up when the caller's AbortSignal fires (like a slow network).
function delayedFetch(ms, url, init) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => fetch(url, init).then(resolve, reject), ms);
    if (init && init.signal) init.signal.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason || new Error('aborted')); }, { once: true });
  });
}
const isSessionWrite = (url, init) => url.endsWith('/pipeline') && String(init.body).includes('"INCR"') && String(init.body).includes(':sessv:');
const storedTeams = (code) => JSON.parse(mock.state.exec(['GET', 't:sess:' + code])).teams.map((t) => t.name).sort();

async function newSession(port, mode = 'phones') {
  const ck = await hostCookie();
  const game = await makeLiveGame(ck);
  return (await req(port, '/api/sessions', { method: 'POST', body: { gameId: game.id, mode }, cookie: ck })).data;
}

test('hosted: a write that cannot finish inside the lock is abandoned (no lost update)', async () => {
  // Instance C: every session-write pipeline is 4.5 s late (longer than the 4 s lock).
  const C = mkApp({ fetch: (url, init) => (isSessionWrite(url, init) ? delayedFetch(4500, url, init) : fetch(url, init)) });
  extraApps.push(C);
  const portC = await C.start();
  const { code } = await newSession(portA);
  const t0 = Date.now();
  const slow = req(portC, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'SlowJoin' } });
  await sleep(1000);
  const fast = await req(portA, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'FastJoin' } });
  const slowRes = await slow;
  assert.equal(fast.status, 201, JSON.stringify(fast.data));
  assert.equal(slowRes.status, 503, 'the slow writer gives up instead of overwriting');
  assert.match(slowRes.data.error, /busy/);
  assert.ok(Date.now() - t0 < 4500);
  await sleep(Math.max(0, 5000 - (Date.now() - t0))); // past the point where the late write would have landed
  assert.deepEqual(storedTeams(code), ['FastJoin']);
});

test('hosted: a lock SET whose answer was lost still counts as ours', async () => {
  let lost = 0;
  const D = mkApp({ fetch: async (url, init) => {
    const body = String(init.body);
    if (!lost && body.startsWith('["SET"') && body.includes(':lock:') && body.includes('"NX"')) {
      lost++;
      await fetch(url, init); // the server applies it ...
      throw new TypeError('fetch failed'); // ... but the answer never arrives
    }
    return fetch(url, init);
  } });
  extraApps.push(D);
  const portD = await D.start();
  const { code } = await newSession(portA);
  const t0 = Date.now();
  const j = await req(portD, '/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Lucky' } });
  assert.equal(lost, 1);
  assert.equal(j.status, 201, JSON.stringify(j.data));
  assert.ok(Date.now() - t0 < 1000, 'took ' + (Date.now() - t0) + ' ms');
  assert.equal(mock.state.exec(['GET', 't:lock:' + code]), null, 'lock released');
  assert.deepEqual(storedTeams(code), ['Lucky']);
});

test('hosted: login rate limit ignores X-Forwarded-For unless the proxy is trusted; counters always expire', async () => {
  const E = mkApp({ trustProxy: false });
  extraApps.push(E);
  const portE = await E.start();
  await hostCookie(); // passcode claimed
  for (let i = 0; i < 10; i++) {
    const r = await req(portE, '/api/auth/login', { method: 'POST', body: { passcode: 'wrong ' + i + ' xxxx' }, headers: { 'X-Forwarded-For': '9.9.9.' + i } });
    assert.equal(r.status, 403);
  }
  const r = await req(portE, '/api/auth/login', { method: 'POST', body: { passcode: PASS }, headers: { 'X-Forwarded-For': '9.9.9.99' } });
  assert.equal(r.status, 429, 'a new X-Forwarded-For value does not reset the limit');
  const rl = [...mock.state.data.keys()].filter((k) => k.startsWith('t:rl:'));
  assert.ok(rl.length >= 3);
  for (const k of rl) assert.ok(mock.state.data.get(k).exp > Date.now(), k + ' has a TTL');
  assert.ok(!rl.some((k) => k.startsWith('t:rl:9.9.9.')), 'forwarded addresses were not used');
});

test('hosted: seeding is retried after a failed import and never marked done with nothing imported', async () => {
  const real = createRedis({ url: mock.url, token: TOKEN });
  let fail = true;
  const flaky = Object.assign({}, real, { pipeline: async (cmds) => {
    if (fail) { fail = false; throw new RedisError('The database is not answering (502)'); }
    return real.pipeline(cmds);
  } });
  const st = createHostedStore({ redis: flaky, prefix: 'seedt', seedDir: SEED });
  await assert.rejects(st.games.list(), /not answering/);
  await sleep(50);
  assert.equal(mock.state.exec(['GET', 'seedt:seeded']), null);
  assert.equal(mock.state.exec(['GET', 'seedt:seeding']), null);
  assert.deepEqual((await st.games.list()).map((g) => g.id), ['seed-quiz']);
  assert.notEqual(mock.state.exec(['GET', 'seedt:seeded']), null);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-noseed-'));
  const origErr = console.error; console.error = () => {};
  try {
    const st2 = createHostedStore({ redis: real, prefix: 'seede', seedDir: empty });
    assert.deepEqual(await st2.games.list(), []);
    assert.equal(mock.state.exec(['GET', 'seede:seeded']), null, 'an empty bundle does not mark the site as seeded');
  } finally { console.error = origErr; fs.rmSync(empty, { recursive: true, force: true }); }

  // a second instance that sees someone else importing waits for it instead of listing nothing
  mock.state.exec(['SET', 'seedw:seeding', 'other', 'EX', 60]);
  const st3 = createHostedStore({ redis: real, prefix: 'seedw', seedDir: SEED, seedWaitMs: 2000 });
  setTimeout(() => { mock.state.exec(['SADD', 'seedw:games', 'seed-quiz']); mock.state.exec(['SET', 'seedw:game:seed-quiz', mock.state.exec(['GET', 'seedt:game:seed-quiz'])]); mock.state.exec(['SET', 'seedw:seeded', 'x']); }, 300);
  assert.deepEqual((await st3.games.list()).map((g) => g.id), ['seed-quiz']);
});

test('hosted: stream headers go out before any Redis round trip', async () => {
  const F = mkApp({ fetch: (url, init) => delayedFetch(500, url, init) });
  extraApps.push(F);
  const portF = await F.start();
  const { code, hostKey } = await newSession(portA, 'manual');
  const t0 = Date.now();
  let headersAt = 0, stateAt = 0, text = '';
  await new Promise((resolve, reject) => {
    const rq = http.get({ host: '127.0.0.1', port: portF, path: '/api/sessions/' + code + '/events?role=host&key=' + hostKey }, (res) => {
      headersAt = Date.now();
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; if (!stateAt && text.includes('event: state')) { stateAt = Date.now(); rq.destroy(); resolve(); } });
    });
    rq.on('error', () => {});
    setTimeout(() => reject(new Error('no state')), 4000);
  });
  assert.ok(headersAt - t0 < 300, 'headers after ' + (headersAt - t0) + ' ms');
  assert.ok(stateAt - t0 >= 450, 'state needed Redis');
  assert.match(text, /^: open\n\nretry: 1000\n\n/);
  // problems found after the headers are sent arrive as an in-stream fatal event
  const bad = sse(portF, '/api/sessions/' + code + '/events?role=host&key=nope');
  assert.equal((await bad.next((e) => e.event === 'fatal', 3000)).data.reason, 'bad-key');
  assert.equal(bad.headers['content-type'], 'text/event-stream; charset=utf-8');
  bad.close();
  await sleep(1300); // let F's hub notice it has no streams (its Redis calls are slow)
});

test('hosted: idle hubs poll slower and speed up again on a change', async () => {
  let polls = [];
  const G = mkApp({
    live: { loopMs: 100, idleLoopMs: 600, idleAfterMs: 400, seenReadMs: 300 },
    fetch: (url, init) => { if (String(init.body).startsWith('[["GET","t:sessv:')) polls.push(Date.now()); return fetch(url, init); },
  });
  extraApps.push(G);
  const portG = await G.start();
  const { code, hostKey } = await newSession(portA, 'manual');
  const host = sse(portG, '/api/sessions/' + code + '/events?role=host&key=' + hostKey);
  await host.next((e) => e.event === 'state');
  await sleep(1000); // > idleAfterMs
  polls = [];
  await sleep(1300);
  const idle = polls.length;
  assert.ok(idle <= 3, 'idle polls in 1.3 s: ' + idle);
  polls = [];
  // a change made on another instance is still seen (within the idle pace) and brings the fast pace back
  const t0 = Date.now();
  assert.equal((await req(portB, '/api/sessions/' + code + '/host', { method: 'POST', body: { key: hostKey, type: 'start' } })).status, 200);
  const seen = await host.next((e) => e.event === 'state' && e.data.phase !== 'lobby', 2000);
  assert.ok(seen.at - t0 < 900, 'seen after ' + (seen.at - t0) + ' ms');
  polls = [];
  await sleep(350);
  assert.ok(polls.length >= 2, 'fast polls after a change: ' + polls.length);
  host.close();
  await sleep(800);
  assert.equal(G.live.hubs.size, 0);
});

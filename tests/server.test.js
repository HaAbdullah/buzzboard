'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-server-'));
process.env.BUZZBOARD_DATA = TMP; // tests never touch data/games
const { createApp } = require('../server');

let app, base, port;

test.before(async () => {
  app = createApp({ port: Number(process.env.BUZZBOARD_TEST_PORT || 0) });
  port = await app.start();
  base = 'http://127.0.0.1:' + port;
});
test.after(async () => {
  await app.stop();
  fs.rmSync(TMP, { recursive: true, force: true });
});

async function j(p, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: Object.assign(body !== undefined && !(body instanceof Uint8Array) ? { 'Content-Type': 'application/json' } : {}, headers),
    body: body === undefined ? undefined : body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

// Raw request so the client does not normalise "../" in the path.
function raw(p, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

// Minimal SSE client: resolves events into a queue.
function sse(p) {
  const events = [];
  const waiters = [];
  let buf = '';
  const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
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
        events.push({ event: ev, data: JSON.parse(data) });
        flush();
      }
    });
  });
  function flush() {
    for (let k = waiters.length - 1; k >= 0; k--) {
      const w = waiters[k];
      const hit = events.slice(w.from).find(w.pred);
      if (hit) { waiters.splice(k, 1); clearTimeout(w.timer); w.resolve(hit); }
    }
  }
  return {
    events,
    next(pred, timeout = 3000) {
      const from = 0;
      return new Promise((resolve, reject) => {
        const w = { pred, from, resolve };
        w.timer = setTimeout(() => reject(new Error('timeout waiting for event')), timeout);
        waiters.push(w);
        flush();
      });
    },
    close() { req.destroy(); },
  };
}

test('info, pages, static files and MIME types', async () => {
  const info = await j('/api/info');
  assert.equal(info.status, 200);
  assert.equal(info.data.name, 'Buzzboard');
  assert.equal(info.data.port, port);
  assert.ok(Array.isArray(info.data.lanUrls));
  assert.match(info.data.preferredUrl, /^http:\/\//);

  const css = await raw('/css/base.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /text\/css/);
  assert.equal(css.headers['cache-control'], 'no-cache');
  const js = await raw('/js/common.js');
  assert.match(js.headers['content-type'], /text\/javascript/);
  const qr = await raw('/vendor/qrcode.js');
  assert.equal(qr.status, 200);
  const home = await raw('/');
  assert.equal(home.status, 200);
  assert.match(home.headers['content-type'], /text\/html/);
  assert.equal((await raw('/nope.html')).status, 404);
});

test('directory traversal attempts are refused', async () => {
  const attempts = [
    '/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/%2e%2e%2fserver.js', '/vendor/..%2f..%2fserver.js',
    '/css/..%5c..%5cserver.js', '/..\\server.js', '/%00', '/C:/Windows/win.ini', '/uploads/..%2f..%2fserver.js',
    '/uploads/../server.js', '/uploads/%2e%2e%2fgames%2fx.json', '/js/%E0%A4%A',
  ];
  for (const p of attempts) {
    const r = await raw(p);
    assert.ok(r.status === 404 || r.status === 400, p + ' -> ' + r.status);
    assert.ok(!r.body.includes('createApp'), p + ' leaked server source');
  }
});

test('games CRUD + duplicate + validation', async () => {
  const empty = await j('/api/games');
  assert.deepEqual(empty.data, []);
  const c = await j('/api/games', { method: 'POST', body: { title: 'Party night' } });
  assert.equal(c.status, 201);
  const g = c.data;
  assert.equal(g.rounds.length, 2);
  g.title = 'Party night 2';
  g.theme = 'winter';
  g.rounds[0].categories[0].name = 'Animals';
  g.rounds[0].categories[0].cards[0].question = 'Who says <i>moo</i>?<script>bad()</script>';
  g.rounds[0].categories[0].cards[0].answer = 'A cow';
  g.rounds[0].categories[1].cards.pop(); // unequal rows get repaired
  const u = await j('/api/games/' + g.id, { method: 'PUT', body: g });
  assert.equal(u.status, 200);
  assert.equal(u.data.title, 'Party night 2');
  assert.equal(u.data.rounds[0].categories[0].cards[0].question, 'Who says <i>moo</i>?');
  assert.equal(u.data.rounds[0].categories[1].cards.length, 5);
  const got = await j('/api/games/' + g.id);
  assert.equal(got.data.theme, 'winter');
  const list = await j('/api/games');
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].filledCount, 1);
  const d = await j('/api/games/' + g.id + '/duplicate', { method: 'POST' });
  assert.equal(d.status, 201);
  assert.notEqual(d.data.id, g.id);
  assert.equal((await j('/api/games/' + d.data.id, { method: 'DELETE' })).status, 200);
  assert.equal((await j('/api/games/' + d.data.id)).status, 404);
  assert.equal((await j('/api/games/BAD_ID')).status, 400);
  assert.equal((await j('/api/games/missing', { method: 'PUT', body: g })).status, 404);
  const bad = await j('/api/games', { method: 'POST', body: new TextEncoder().encode('{nope'), headers: { 'Content-Type': 'application/json' } });
  assert.equal(bad.status, 400);
  assert.ok(bad.data.error);
  const big = await j('/api/games/' + g.id, { method: 'PUT', body: new TextEncoder().encode('{"title":"' + 'x'.repeat(2.1 * 1024 * 1024) + '"}'), headers: { 'Content-Type': 'application/json' } });
  assert.equal(big.status, 413);
  assert.equal((await j('/api/games', { method: 'PATCH' })).status, 405);
  assert.equal((await j('/api/nothing')).status, 404);
  // nothing was written to the real data folder
  assert.ok(fs.existsSync(path.join(TMP, 'games', g.id + '.json')));
});

test('uploads: type allow-list, size limit, random names, served with range support', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
  const up = await j('/api/uploads', { method: 'POST', body: png, headers: { 'Content-Type': 'image/png', 'X-Filename': '../../evil.html' } });
  assert.equal(up.status, 201);
  assert.match(up.data.url, /^\/uploads\/[a-z0-9]+-[0-9a-f]{16}\.png$/);
  const got = await raw(up.data.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers['content-type'], 'image/png');
  const mp3 = await j('/api/uploads', { method: 'POST', body: new Uint8Array(100), headers: { 'Content-Type': 'audio/mpeg' } });
  assert.match(mp3.data.url, /\.mp3$/);
  const ranged = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: mp3.data.url, headers: { Range: 'bytes=10-19' } }, (res) => {
      let n = 0; res.on('data', (c) => (n += c.length)); res.on('end', () => resolve({ status: res.statusCode, n, cr: res.headers['content-range'] }));
    });
  });
  assert.deepEqual(ranged, { status: 206, n: 10, cr: 'bytes 10-19/100' });
  for (const type of ['text/html', 'image/svg+xml', 'application/octet-stream', 'video/quicktime', '']) {
    const r = await j('/api/uploads', { method: 'POST', body: png, headers: type ? { 'Content-Type': type } : {} });
    assert.equal(r.status, 415, type);
  }
  assert.equal((await j('/api/uploads', { method: 'POST', body: new Uint8Array(0), headers: { 'Content-Type': 'image/png' } })).status, 400);
  const huge = await j('/api/uploads', { method: 'POST', body: new Uint8Array(25 * 1024 * 1024 + 1), headers: { 'Content-Type': 'video/mp4' } });
  assert.equal(huge.status, 413);
  assert.equal(fs.readdirSync(path.join(TMP, 'uploads')).length, 2);
});

test('live session over HTTP + SSE: join, buzz, judge, reconnect, kick', async () => {
  const game = (await j('/api/games', { method: 'POST', body: { title: 'Live' } })).data;
  game.rounds[0].categories[0].cards[0].question = 'Question one';
  game.rounds[0].categories[0].cards[0].answer = 'HIDDEN-ANSWER';
  game.rounds[0].categories[0].cards[0].timeLimit = 10;
  await j('/api/games/' + game.id, { method: 'PUT', body: game });

  assert.equal((await j('/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'nope' } })).status, 400);
  assert.equal((await j('/api/sessions', { method: 'POST', body: { gameId: 'missing', mode: 'phones' } })).status, 404);
  const sres = await j('/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'phones' } });
  assert.equal(sres.status, 201);
  const { code, hostKey } = sres.data;
  assert.match(code, /^\d{4}$/);
  const info = await j('/api/sessions/' + code);
  assert.deepEqual([info.data.exists, info.data.title, info.data.phase, info.data.mode], [true, 'Live', 'lobby', 'phones']);
  assert.equal((await j('/api/sessions/0000')).data.exists, false);

  const hostSse = sse('/api/sessions/' + code + '/events?role=host&key=' + hostKey);
  const first = await hostSse.next((e) => e.event === 'state');
  assert.equal(first.data.role, 'host');
  assert.match(first.data.joinUrl, new RegExp('/join\\?code=' + code + '$'));
  const badHost = sse('/api/sessions/' + code + '/events?role=host&key=wrong');
  const fatal = await badHost.next((e) => e.event === 'fatal');
  assert.equal(fatal.data.status, 403);
  assert.equal(fatal.data.reason, 'bad-key');
  badHost.close();

  const jA = await j('/api/sessions/' + code + '/join', { method: 'POST', body: { name: '  Team  Rocket ', avatar: null } });
  assert.equal(jA.status, 201);
  assert.equal(jA.data.name, 'Team Rocket');
  const jB = await j('/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Team Rocket' } });
  assert.equal(jB.data.name, 'Team Rocket 2');
  assert.equal((await j('/api/sessions/' + code + '/join', { method: 'POST', body: { name: '' } })).status, 400);
  const tiny = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const jC = await j('/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'Pic', avatar: tiny } });
  assert.equal(jC.status, 201);

  const A = jA.data, B = jB.data;
  // credential check used by the join page's "Continue as" offer
  const okCred = await j('/api/sessions/' + code + '?playerId=' + A.playerId + '&token=' + A.token);
  assert.deepEqual(okCred.data.player, { valid: true, name: 'Team Rocket' });
  assert.deepEqual((await j('/api/sessions/' + code + '?playerId=' + A.playerId + '&token=nope')).data.player, { valid: false });
  assert.equal((await j('/api/sessions/' + code)).data.player, undefined);
  const aSse = sse('/api/sessions/' + code + '/events?role=player&playerId=' + A.playerId + '&token=' + A.token);
  const aFirst = await aSse.next((e) => e.event === 'state');
  assert.equal(aFirst.data.me.id, A.playerId);
  const hv = await hostSse.next((e) => e.event === 'state' && e.data.teams.length === 3 && e.data.teams[0].connected === true);
  const pic = hv.data.teams.find((t) => t.name === 'Pic');
  const av = await raw(pic.avatarUrl);
  assert.equal(av.status, 200);
  assert.equal(av.headers['content-type'], 'image/png');
  assert.ok(!JSON.stringify(hv.data).includes('base64'), 'avatars are not inlined in state');

  const badTok = sse('/api/sessions/' + code + '/events?role=player&playerId=' + A.playerId + '&token=nope');
  const badTokFatal = await badTok.next((e) => e.event === 'fatal');
  assert.equal(badTokFatal.data.status, 403);
  assert.equal(badTokFatal.data.reason, 'unknown-player');
  badTok.close();

  const H = (body) => j('/api/sessions/' + code + '/host', { method: 'POST', body: Object.assign({ key: hostKey }, body) });
  const P = (who, body) => j('/api/sessions/' + code + '/player', { method: 'POST', body: Object.assign({ playerId: who.playerId, token: who.token }, body) });

  assert.equal((await H({ type: 'start', key: 'bad' })).status, 403);
  assert.equal((await H({ type: 'start' })).status, 200);
  assert.equal((await H({ type: 'skipIntro' })).data.state.phase, 'board');
  const open = await H({ type: 'openCard', roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
  assert.equal(open.status, 200);
  assert.equal(open.data.state.card.answer, 'HIDDEN-ANSWER');

  const aCard = await aSse.next((e) => e.event === 'state' && e.data.card && e.data.card.stage === 'question');
  assert.equal(aCard.data.card.answer, null);
  assert.ok(!aSse.events.some((e) => JSON.stringify(e.data).includes('HIDDEN-ANSWER')), 'answer never sent to phones before reveal');
  assert.ok(typeof aCard.data.serverNow === 'number');
  assert.ok(aCard.data.card.timer.endsAt > aCard.data.serverNow);

  // concurrent buzzes: exactly one wins
  const [bz1, bz2] = await Promise.all([P(B, { type: 'buzz' }), P(A, { type: 'buzz' })]);
  const wins = [bz1, bz2].filter((r) => r.status === 200);
  assert.equal(wins.length, 1);
  const loser = bz1.status === 200 ? A : B;
  const winner = bz1.status === 200 ? B : A;
  assert.equal([bz1, bz2].find((r) => r.status !== 200).status, 409);
  assert.equal((await H({ type: 'judge', correct: false })).status, 200);
  assert.equal((await P(winner, { type: 'buzz' })).status, 409);
  assert.equal((await P(loser, { type: 'buzz' })).status, 200);
  const judged = await H({ type: 'judge', correct: true });
  assert.equal(judged.data.state.pickerId, loser.playerId);
  const revealed = await aSse.next((e) => e.event === 'state' && e.data.card && e.data.card.revealed);
  assert.equal(revealed.data.card.answer, 'HIDDEN-ANSWER');
  await H({ type: 'closeCard' });
  assert.equal((await P(A, { type: 'buzz', token: 'x' })).status, 403);
  assert.equal((await P(A, { type: 'dance' })).status, 400);
  assert.equal((await H({ type: 'dance' })).status, 400);

  // reconnect: drop the stream, team shows disconnected, reconnect keeps score
  const scoreBefore = (await H({ type: 'setMuted', muted: false })).data.state.teams.find((t) => t.id === A.playerId).score;
  aSse.close();
  await hostSse.next((e) => e.event === 'state' && (e.data.teams.find((t) => t.id === A.playerId) || {}).connected === false);
  const a2 = sse('/api/sessions/' + code + '/events?role=player&playerId=' + A.playerId + '&token=' + A.token);
  const again = await a2.next((e) => e.event === 'state');
  assert.equal(again.data.me.score, scoreBefore);

  // timer expiry is broadcast by the server tick
  await H({ type: 'unuseCard', cardId: game.rounds[0].categories[0].cards[0].id });
  await H({ type: 'openCard', roundIndex: 0, categoryIndex: 0, rowIndex: 0 });
  await H({ type: 'timerAdd', seconds: -10 });
  const tu = await a2.next((e) => e.event === 'state' && e.data.card && e.data.card.closedReason === 'timeup', 2000);
  assert.equal(tu.data.card.buzzOpen, false);

  // kick: the player's stream gets a fatal event
  await H({ type: 'removeTeam', teamId: A.playerId });
  const kicked = await a2.next((e) => e.event === 'fatal');
  assert.equal(kicked.data.status, 410);
  assert.equal(kicked.data.reason, 'removed');
  a2.close();
  hostSse.close();
});

test('manual-mode sessions refuse phone joins', async () => {
  const game = (await j('/api/games', { method: 'POST', body: { title: 'Manual' } })).data;
  const { code, hostKey } = (await j('/api/sessions', { method: 'POST', body: { gameId: game.id, mode: 'manual' } })).data;
  assert.equal((await j('/api/sessions/' + code + '/join', { method: 'POST', body: { name: 'x' } })).status, 409);
  const r = await j('/api/sessions/' + code + '/host', { method: 'POST', body: { key: hostKey, type: 'addTeam', name: 'Table 1' } });
  assert.equal(r.status, 200);
  assert.ok(r.data.teamId);
  assert.equal(r.data.state.teams[0].kind, 'manual');
  assert.equal((await j('/api/sessions/9999x/host', { method: 'POST', body: {} })).status, 404);
});

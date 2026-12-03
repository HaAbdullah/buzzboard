'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../lib/session');
const store = require('../lib/store');

const T0 = 1_700_000_000_000;

function makeGame({ dd = false, final = true } = {}) {
  const g = store.normalizeGame({
    id: 'test-game', title: 'Test game', theme: 'winter',
    rounds: [
      {
        name: 'Round 1', pointStep: 100,
        categories: [
          { name: 'Alpha', cards: [
            { id: 'a1', question: 'Q a1', answer: 'SECRET-a1', timeLimit: 30 },
            { id: 'a2', question: 'Q a2', answer: 'SECRET-a2', dailyDouble: dd, timeLimit: 30 },
            { id: 'a3', question: '', answer: 'SECRET-a3' },
          ] },
          { name: 'Beta', cards: [
            { id: 'b1', question: 'Pick one', type: 'choice', choices: ['x', 'y', 'z'], correctChoice: 2, answer: 'SECRET-b1', timeLimit: 0 },
            { id: 'b2', question: 'Q b2', answer: 'SECRET-b2', dailyDouble: true },
          ] },
        ],
      },
      { name: 'Double round', pointStep: 200, categories: [{ name: 'Gamma', cards: [{ id: 'g1', question: 'Q g1', answer: 'SECRET-g1' }] }] },
    ],
    final: final ? { category: 'Space', question: 'Final Q', answer: 'SECRET-final', timeLimit: 30 } : null,
  });
  return g;
}

function host(s, type, extra = {}, now = T0) {
  return S.applyHostAction(s, Object.assign({ type }, extra), now);
}
function player(s, id, type, extra = {}, now = T0) {
  return S.applyPlayerAction(s, id, Object.assign({ type }, extra), now);
}
function join(s, name, now = T0) {
  const r = S.joinPlayer(s, { name, avatar: null, token: 'tok-' + name }, now);
  assert.ok(r.ok, r.error);
  return r.team.id;
}
function team(s, id) { return s.teams.find((t) => t.id === id); }

test('full phones-mode game: buzz race, lockout, picker, timer expiry', () => {
  const s = S.createSession(makeGame(), 'phones', T0, { code: '1234', hostKey: 'k' });
  const a = join(s, 'Owls');
  const b = join(s, 'Foxes');
  const c = join(s, 'Owls'); // duplicate name gets a suffix
  assert.equal(team(s, c).name, 'Owls 2');
  assert.equal(s.pickerId, a, 'first team to join picks first');

  assert.ok(host(s, 'start').ok);
  assert.equal(s.phase, 'intro');
  assert.ok(host(s, 'skipIntro').ok);
  assert.equal(s.phase, 'board');

  // empty card cannot open
  assert.equal(host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 2 }).status, 409);
  // buzz before a card is open
  assert.equal(player(s, a, 'buzz').ok, false);

  assert.ok(host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0).ok);
  assert.equal(s.phase, 'card');
  assert.equal(s.card.value, 100);
  assert.equal(s.card.timer.running, true);

  // player view before reveal: no answer
  let pv = S.viewFor(s, 'player', b, T0 + 10);
  assert.equal(pv.card.answer, null);
  assert.equal(pv.card.question, 'Q a1');
  assert.equal(pv.me.canBuzz, true);

  // buzz race: b first (arrival order), a second
  const t1 = T0 + 5000;
  assert.ok(player(s, b, 'buzz', {}, t1).ok);
  const late = player(s, a, 'buzz', {}, t1 + 1);
  assert.equal(late.ok, false);
  assert.match(late.error, /Too late/);
  assert.equal(s.card.stage, 'answering');
  assert.equal(s.card.activeTeamId, b);
  assert.equal(s.card.timer.running, false);
  assert.equal(s.card.timer.remainingMs, 25000);

  // wrong -> lockout, -100, timer resumes, buzzing reopens
  const t2 = T0 + 8000;
  assert.ok(host(s, 'judge', { correct: false }, t2).ok);
  assert.equal(team(s, b).score, -100);
  assert.equal(s.card.stage, 'question');
  assert.deepEqual(s.card.lockedOut, [b]);
  assert.equal(s.card.timer.running, true);
  assert.equal(s.card.timer.endsAt, t2 + 25000);
  assert.equal(player(s, b, 'buzz', {}, t2 + 1).ok, false, 'locked out team cannot buzz');
  pv = S.viewFor(s, 'player', b, t2 + 2);
  assert.equal(pv.me.lockedOut, true);
  assert.equal(pv.me.canBuzz, false);

  // a buzzes and is correct -> +100, becomes picker, answer revealed
  assert.ok(player(s, a, 'buzz', {}, t2 + 100).ok);
  assert.ok(host(s, 'judge', { correct: true }, t2 + 200).ok);
  assert.equal(team(s, a).score, 100);
  assert.equal(s.pickerId, a);
  assert.equal(s.card.stage, 'revealed');
  pv = S.viewFor(s, 'player', c, t2 + 300);
  assert.equal(pv.card.answer, 'SECRET-a1');
  assert.equal(pv.card.buzzOpen, false);

  assert.ok(host(s, 'closeCard').ok);
  assert.equal(s.phase, 'board');
  assert.equal(s.used.a1, true);
  assert.equal(S.viewFor(s, 'player', a, T0).game.rounds[0].categories[0].cards[0].used, true);
  // used card cannot reopen until un-used
  assert.equal(host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }).status, 409);
  assert.ok(host(s, 'unuseCard', { cardId: 'a1' }).ok);
  assert.equal(s.used.a1, undefined);
  assert.ok(host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0).ok);

  // timer expiry closes buzzing
  assert.equal(S.tick(s, T0 + 29_999), false);
  assert.equal(S.tick(s, T0 + 30_000), true);
  assert.equal(s.card.stage, 'closed');
  assert.equal(s.card.closedReason, 'timeup');
  assert.equal(player(s, c, 'buzz', {}, T0 + 30_001).ok, false);
  assert.equal(S.viewFor(s, 'player', c, T0 + 30_001).card.answer, null, 'answer not leaked at time up');
  // +10s after time up reopens
  assert.ok(host(s, 'timerAdd', { seconds: 10 }, T0 + 31_000).ok);
  assert.equal(s.card.stage, 'question');
  assert.equal(s.card.timer.endsAt, T0 + 41_000);
  assert.ok(host(s, 'timerAdd', { seconds: -10 }, T0 + 31_000).ok);
  assert.equal(s.card.timer.endsAt, T0 + 31_000);
  S.tick(s, T0 + 31_000);
  assert.equal(s.card.stage, 'closed');
  assert.ok(host(s, 'reveal', {}, T0 + 32_000).ok);
  assert.equal(S.viewFor(s, 'player', c, T0).card.answer, 'SECRET-a1');
  assert.ok(host(s, 'closeCard').ok);
});

test('pause / resume / host pause survives a wrong answer', () => {
  const s = S.createSession(makeGame(), 'phones', T0);
  const a = join(s, 'A'); const b = join(s, 'B');
  host(s, 'start', { skipIntro: true });
  host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0);
  assert.ok(host(s, 'timerPause', {}, T0 + 1000).ok);
  assert.equal(s.card.timer.remainingMs, 29000);
  assert.ok(player(s, a, 'buzz', {}, T0 + 2000).ok, 'buzzing still open while paused');
  host(s, 'judge', { correct: false }, T0 + 3000);
  assert.equal(s.card.timer.running, false, 'host pause is kept');
  assert.ok(host(s, 'timerResume', {}, T0 + 4000).ok);
  assert.equal(s.card.timer.endsAt, T0 + 4000 + 29000);
  const v = S.viewFor(s, 'host', null, T0 + 5000);
  assert.equal(v.card.timer.remainingMs, 28000);
  assert.equal(v.serverNow, T0 + 5000);
  // everyone wrong -> closed
  player(s, b, 'buzz', {}, T0 + 6000);
  host(s, 'judge', { correct: false }, T0 + 6500);
  assert.equal(s.card.stage, 'closed');
  assert.equal(s.card.closedReason, 'allwrong');
});

test('daily double: picker answers, wager bounds, no buzzing', () => {
  const s = S.createSession(makeGame(), 'phones', T0);
  const a = join(s, 'A'); const b = join(s, 'B');
  host(s, 'start', { skipIntro: true });
  team(s, a).score = 50;
  assert.ok(host(s, 'openCard', { roundIndex: 0, categoryIndex: 1, rowIndex: 1 }, T0).ok);
  assert.equal(s.card.stage, 'wager');
  assert.equal(s.card.ddTeamId, a);
  assert.equal(s.card.timer.running, false);
  // players do not see the question during the wager
  let pv = S.viewFor(s, 'player', a, T0);
  assert.equal(pv.card.question, null);
  assert.equal(pv.me.canWager, true);
  assert.equal(pv.me.wagerMin, 5);
  assert.equal(pv.me.wagerMax, 300, 'max(score 50, highest tile 300 - 3 rows x 100)');
  assert.equal(player(s, b, 'wager', { amount: 10 }).ok, false, 'only the picker wagers');
  assert.equal(player(s, a, 'wager', { amount: 4 }).status, 400);
  assert.equal(player(s, a, 'wager', { amount: 301 }).status, 400);
  assert.equal(player(s, a, 'buzz').ok, false);
  assert.equal(host(s, 'showQuestion').status, 409, 'needs a wager');
  assert.ok(player(s, a, 'wager', { amount: 300 }).ok);
  // host override beyond bounds is allowed
  assert.ok(host(s, 'setWager', { amount: 900 }).ok);
  assert.equal(s.card.wager, 900);
  // host can change team (wager resets in wager stage)
  assert.ok(host(s, 'setDailyDoubleTeam', { teamId: b }).ok);
  assert.equal(s.card.wager, null);
  assert.ok(host(s, 'setDailyDoubleTeam', { teamId: a }).ok);
  assert.ok(player(s, a, 'wager', { amount: '150' }).ok);
  assert.ok(host(s, 'showQuestion', {}, T0 + 100).ok);
  assert.equal(s.card.stage, 'question');
  assert.equal(s.card.timer.running, true);
  pv = S.viewFor(s, 'player', b, T0 + 200);
  assert.equal(pv.card.buzzOpen, false);
  assert.equal(pv.card.answer, null);
  assert.equal(player(s, b, 'buzz').ok, false);
  assert.equal(host(s, 'judge', { teamId: b, correct: true }).ok, false);
  assert.ok(host(s, 'judge', { correct: false }, T0 + 300).ok);
  assert.equal(team(s, a).score, 50 - 150);
  assert.equal(s.card.stage, 'closed');
  assert.equal(host(s, 'judge', { correct: true }).ok, false, 'judged once');
  host(s, 'closeCard');
});

test('player views never leak answers of unopened cards or dailyDouble flags', () => {
  const s = S.createSession(makeGame({ dd: true }), 'phones', T0);
  const a = join(s, 'A');
  host(s, 'start', { skipIntro: true });
  const check = (label) => {
    const json = JSON.stringify(S.viewFor(s, 'player', a, T0 + 1));
    const open = s.card && s.card.revealed ? s.card.id : null;
    for (const id of ['a1', 'a2', 'a3', 'b1', 'b2', 'g1']) {
      if (id === open) continue;
      assert.ok(!json.includes('SECRET-' + id), label + ': leaked ' + id);
    }
    assert.ok(!json.includes('SECRET-final'), label + ': leaked final');
    assert.ok(!json.includes('"dailyDouble":true') || (s.card && s.card.dailyDouble), label + ': leaked dd flag');
    assert.ok(!json.includes('correctChoice":2'), label + ': leaked correct choice');
    assert.ok(!json.includes('tok-'), label + ': leaked token');
  };
  check('board');
  host(s, 'openCard', { roundIndex: 0, categoryIndex: 1, rowIndex: 0 }, T0);
  check('choice card open');
  const pv = S.viewFor(s, 'player', a, T0);
  assert.deepEqual(pv.card.choices, ['x', 'y', 'z']);
  assert.equal(pv.card.correctChoice, null);
  assert.equal(pv.card.timer.unlimited, true);
  host(s, 'peek', { on: true });
  check('peek');
  assert.equal(S.viewFor(s, 'player', a, T0).card.peek, false);
  assert.equal(S.viewFor(s, 'host', null, T0).card.answer, 'SECRET-b1');
  host(s, 'reveal');
  assert.equal(S.viewFor(s, 'player', a, T0).card.correctChoice, 2);
  host(s, 'closeCard');
  check('after close');
  host(s, 'startFinal');
  check('final category');
  assert.equal(S.viewFor(s, 'player', a, T0).final.question, null);
  // host view has everything
  const hv = JSON.stringify(S.viewFor(s, 'host', null, T0));
  assert.ok(hv.includes('SECRET-g1') && hv.includes('SECRET-final'));
});

test('final round: wagers, answers, timer expiry, ascending judging, results', () => {
  const s = S.createSession(makeGame(), 'phones', T0);
  const a = join(s, 'A'); const b = join(s, 'B'); const c = join(s, 'C');
  host(s, 'start', { skipIntro: true });
  team(s, a).score = 500; team(s, b).score = -100; team(s, c).score = 300;
  assert.ok(host(s, 'startFinal').ok);
  assert.equal(s.final.stage, 'category');
  assert.ok(host(s, 'finalNext').ok);
  assert.equal(s.final.stage, 'wager');
  assert.equal(player(s, a, 'wager', { amount: 501 }).status, 400);
  assert.ok(player(s, a, 'wager', { amount: 500 }).ok);
  assert.equal(player(s, b, 'wager', { amount: 1 }).status, 400, 'negative score can only wager 0');
  assert.ok(player(s, b, 'wager', { amount: 0 }).ok);
  assert.ok(host(s, 'setWager', { teamId: c, amount: 300 }).ok);
  assert.equal(host(s, 'setWager', { teamId: c, amount: 301 }).status, 400);
  let pv = S.viewFor(s, 'player', a, T0);
  assert.equal(pv.me.final.wager, 500);
  assert.deepEqual(Object.keys(pv.final.wagers), [a], 'players only see their own wager');
  assert.equal(pv.final.question, null);
  assert.ok(host(s, 'finalNext', {}, T0).ok);
  assert.equal(s.final.stage, 'question');
  pv = S.viewFor(s, 'player', a, T0 + 1);
  assert.equal(pv.final.question, 'Final Q');
  assert.equal(pv.final.answer, null);
  assert.equal(pv.me.final.canAnswer, true);
  assert.ok(player(s, a, 'finalAnswer', { text: '  pluto ' }, T0 + 100).ok);
  assert.ok(player(s, c, 'finalAnswer', { text: 'mars' }, T0 + 100).ok);
  assert.equal(player(s, a, 'wager', { amount: 1 }).ok, false, 'wagers locked');
  // timer expiry -> judging automatically
  assert.ok(S.tick(s, T0 + 30_000));
  assert.equal(s.final.stage, 'judging');
  assert.equal(player(s, b, 'finalAnswer', { text: 'late' }, T0 + 30_001).ok, false);
  assert.deepEqual(s.final.judgeOrder, [b, c, a], 'ascending score order');
  assert.ok(host(s, 'finalJudge', { teamId: b, correct: true }).ok);
  assert.ok(host(s, 'finalJudge', { teamId: c, correct: false }).ok);
  assert.ok(host(s, 'finalJudge', { teamId: a, correct: false }).ok);
  assert.ok(host(s, 'finalJudge', { teamId: a, correct: true }).ok, 're-judge corrects the score');
  assert.equal(team(s, a).score, 1000);
  assert.equal(team(s, c).score, 0);
  assert.equal(team(s, b).score, -100);
  pv = S.viewFor(s, 'player', b, T0);
  assert.equal(pv.final.answer, null);
  assert.equal(pv.final.answers[a], 'pluto', 'judged answers become visible');
  assert.ok(host(s, 'finalReveal').ok);
  assert.equal(S.viewFor(s, 'player', b, T0).final.answer, 'SECRET-final');
  assert.ok(host(s, 'finalNext').ok);
  assert.equal(s.phase, 'results');
  const lb = S.viewFor(s, 'player', b, T0).leaderboard;
  assert.deepEqual(lb.map((x) => x.teamId), [a, c, b]);
  assert.equal(lb[0].rank, 1);
});

test('manual mode: host adds teams and judges any team', () => {
  const s = S.createSession(makeGame(), 'manual', T0);
  assert.equal(S.joinPlayer(s, { name: 'x', token: 't' }, T0).status, 409);
  const r1 = host(s, 'addTeam', { name: 'Reds' });
  const r2 = host(s, 'addTeam', { name: 'Blues' });
  assert.ok(r1.ok && r2.ok);
  const [a, b] = [r1.teamId, r2.teamId];
  assert.equal(s.pickerId, a);
  host(s, 'start');
  host(s, 'skipIntro');
  host(s, 'setRound', { roundIndex: 1 });
  assert.equal(s.roundIndex, 1);
  host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 1 }, T0);
  assert.equal(s.roundIndex, 0);
  assert.equal(S.viewFor(s, 'host', null, T0).card.buzzOpen, false);
  assert.equal(host(s, 'judge', { correct: true }).status, 400, 'manual needs a team');
  assert.ok(host(s, 'judge', { teamId: a, correct: false }).ok);
  assert.equal(host(s, 'judge', { teamId: a, correct: true }).status, 409);
  assert.ok(host(s, 'judge', { teamId: b, correct: true }).ok);
  assert.equal(team(s, a).score, -200);
  assert.equal(team(s, b).score, 200);
  assert.equal(s.pickerId, b);
  host(s, 'closeCard');
  assert.ok(host(s, 'setScore', { teamId: a, score: 1000 }).ok);
  assert.ok(host(s, 'adjustScore', { teamId: a, delta: -50 }).ok);
  assert.equal(team(s, a).score, 950);
  assert.ok(host(s, 'renameTeam', { teamId: a, name: 'Blues' }).ok);
  assert.equal(team(s, a).name, 'Blues 2');
  assert.ok(host(s, 'setPicker', { teamId: a }).ok);
  assert.ok(host(s, 'removeTeam', { teamId: a }).ok);
  assert.equal(s.pickerId, b);
  assert.ok(host(s, 'setMuted', { muted: true }).ok);
  assert.equal(S.viewFor(s, 'host', null, T0).muted, true);
  assert.ok(host(s, 'endGame').ok);
  assert.equal(s.phase, 'results');
});

test('reconnect keeps score; removal mid-answer reopens buzzing; validation', () => {
  const s = S.createSession(makeGame(), 'phones', T0);
  const a = join(s, 'A'); const b = join(s, 'B');
  assert.ok(S.authPlayer(s, a, 'tok-A'));
  assert.ok(!S.authPlayer(s, a, 'tok-B'));
  assert.ok(S.setConnected(s, a, true));
  assert.equal(S.setConnected(s, a, true), false);
  team(s, a).score = 400;
  assert.ok(S.setConnected(s, a, false));
  assert.ok(S.setConnected(s, a, true));
  assert.equal(S.viewFor(s, 'player', a, T0).me.score, 400);
  host(s, 'start', { skipIntro: true });
  host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0);
  player(s, b, 'buzz', {}, T0 + 1000);
  assert.ok(host(s, 'removeTeam', { teamId: b }, T0 + 2000).ok);
  assert.equal(s.card.stage, 'question');
  assert.equal(s.card.timer.running, true);
  assert.equal(S.applyPlayerAction(s, b, { type: 'buzz' }, T0).status, 404);
  assert.equal(S.viewFor(s, 'player', b, T0).me, null);
  // name + avatar validation
  assert.equal(S.joinPlayer(s, { name: '   ', token: 'x' }, T0).status, 400);
  assert.equal(S.joinPlayer(s, { name: 'x'.repeat(25), token: 'x' }, T0).status, 400);
  assert.equal(S.joinPlayer(s, { name: 'ok', avatar: 'javascript:alert(1)', token: 'x' }, T0).status, 400);
  assert.equal(S.joinPlayer(s, { name: 'ok', avatar: 'data:image/png;base64,' + 'A'.repeat(90000), token: 'x' }, T0).status, 413);
  const r = S.joinPlayer(s, { name: 'Pic', avatar: 'data:image/png;base64,iVBORw0KGgo=', token: 'x' }, T0);
  assert.ok(r.ok);
  assert.match(S.viewFor(s, 'host', null, T0).teams.find((t) => t.id === r.team.id).avatarUrl, /^\/api\/sessions\/.+\/avatars\/t\d+\?v=1$/);
  assert.equal(host(s, 'nope').status, 400);
  assert.equal(S.applyHostAction(s, null, T0).status, 400);
});

test('store: normalisation repairs games, CRUD and duplicate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buzzboard-store-'));
  try {
    const st = store.createStore(dir);
    const blank = store.createBlankGame('My quiz');
    assert.equal(blank.rounds.length, 2);
    assert.equal(blank.rounds[0].name, 'Round 1');
    assert.equal(blank.rounds[0].pointStep, 100);
    assert.equal(blank.rounds[1].name, 'Double round');
    assert.equal(blank.rounds[1].pointStep, 200);
    assert.equal(blank.rounds[0].categories.length, 5);
    assert.equal(blank.rounds[0].categories[0].cards.length, 5);
    assert.match(blank.id, /^my-quiz-[0-9a-f]{6}$/);

    const messy = store.normalizeGame({
      title: '  ', theme: 'neon',
      rounds: [{ categories: [
        { name: 'A', cards: [{ question: '<b>hi</b><script>x()</script><img src=x onerror=y>', timeLimit: 45, type: 'choice', choices: ['one'] }] },
        { name: 'B', cards: [{}, {}, { id: 'dup' }] },
        { cards: Array.from({ length: 12 }, () => ({ id: 'dup' })) },
      ].concat(Array.from({ length: 10 }, () => ({}))) }],
    });
    assert.equal(messy.title, 'Untitled game');
    assert.equal(messy.theme, 'default');
    const r = messy.rounds[0];
    assert.equal(r.categories.length, 8, 'max 8 columns');
    for (const c of r.categories) assert.equal(c.cards.length, 8, 'equal rows, max 8');
    const ids = new Set();
    for (const c of r.categories) for (const k of c.cards) { assert.ok(!ids.has(k.id), 'unique ids'); ids.add(k.id); }
    const k0 = r.categories[0].cards[0];
    assert.equal(k0.question, '<b>hi</b>');
    assert.equal(k0.timeLimit, 60);
    assert.deepEqual(k0.choices, ['one', '']);
    assert.equal(store.normalizeMedia({ kind: 'image', url: '/uploads/../x.png' }), null);
    assert.equal(store.normalizeMedia({ kind: 'music', url: 'https://youtu.be/dQw4w9WgXcQ' }).kind, 'music');
    assert.equal(store.normalizeMedia({ kind: 'image', url: 'https://youtu.be/dQw4w9WgXcQ' }).kind, 'image');
    assert.equal(store.normalizeMedia({ kind: 'video', url: 'https://example.com/a.mp4' }), null);
    assert.equal(store.youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5'), 'dQw4w9WgXcQ');

    const created = st.create({ title: 'Saved' });
    assert.ok(st.exists(created.id));
    const got = st.get(created.id);
    got.rounds[0].categories[0].cards.push({ question: 'extra' });
    const saved = st.update(created.id, got);
    assert.equal(saved.rounds[0].categories[1].cards.length, 6, 'padding applied on write');
    assert.equal(saved.createdAt, created.createdAt);
    const copy = st.duplicate(created.id);
    assert.notEqual(copy.id, created.id);
    assert.equal(copy.title, 'Saved (copy)');
    assert.equal(st.list().length, 2);
    assert.throws(() => st.get('../etc'), { status: 400 });
    assert.throws(() => st.get('missing'), { status: 404 });
    st.remove(copy.id);
    assert.throws(() => st.remove(copy.id), { status: 404 });
    assert.equal(fs.readdirSync(path.join(dir, 'games')).filter((f) => f.endsWith('.tmp')).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seed game is valid and stable under normalisation', () => {
  const file = path.join(__dirname, '..', 'data', 'games', 'scotiabank-roundtable.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const g = store.normalizeGame(raw);
  assert.deepEqual(g, raw);
  assert.equal(g.theme, 'winter');
  assert.deepEqual(g.rounds.map((r) => [r.name, r.pointStep, r.categories.length, r.categories[0].cards.length]), [['Round 1', 100, 4, 5], ['Double round', 200, 3, 4]]);
  assert.equal(g.rounds[0].categories[2].cards[2].answer, 'BlackToe Holiday 10k \u{1F3C3}\u{1F3C3}\u{1F3C3}');
});

test('timer at 0 never leaves buzzing open (clearBuzz, timerResume, removeTeam, timerAdd)', () => {
  const fresh = () => {
    const s = S.createSession(makeGame(), 'phones', T0);
    const a = join(s, 'A'); const b = join(s, 'B');
    host(s, 'start', { skipIntro: true });
    host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0); // 30 s
    return { s, a, b };
  };
  // buzz -> -600 s -> clearBuzz
  let { s, a, b } = fresh();
  player(s, a, 'buzz', {}, T0 + 1000);
  assert.ok(host(s, 'timerAdd', { seconds: -600 }, T0 + 2000).ok);
  assert.equal(s.card.stage, 'answering');
  assert.ok(host(s, 'clearBuzz', {}, T0 + 3000).ok);
  assert.equal(s.card.stage, 'closed');
  assert.equal(s.card.closedReason, 'timeup');
  assert.equal(S.viewFor(s, 'player', b, T0 + 3000).me.canBuzz, false);
  // pause -> -600 s -> closes at once (no stuck 0:00), resume does not reopen
  ({ s, a, b } = fresh());
  host(s, 'timerPause', {}, T0 + 1000);
  assert.ok(host(s, 'timerAdd', { seconds: -600 }, T0 + 2000).ok);
  assert.equal(s.card.stage, 'closed');
  assert.equal(s.card.closedReason, 'timeup');
  host(s, 'timerResume', {}, T0 + 3000);
  assert.equal(s.card.stage, 'closed');
  // buzz -> -600 s -> answering team removed
  ({ s, a, b } = fresh());
  player(s, a, 'buzz', {}, T0 + 1000);
  host(s, 'timerAdd', { seconds: -600 }, T0 + 2000);
  host(s, 'removeTeam', { teamId: a }, T0 + 3000);
  assert.equal(s.card.stage, 'closed');
  assert.equal(S.viewFor(s, 'host', null, T0 + 3000).card.buzzOpen, false);
  // final: pause -> -600 s -> straight to judging
  ({ s, a, b } = fresh());
  host(s, 'closeCard');
  host(s, 'startFinal'); host(s, 'finalNext'); host(s, 'finalNext', {}, T0);
  assert.equal(s.final.stage, 'question');
  host(s, 'timerPause', {}, T0 + 1000);
  host(s, 'timerAdd', { seconds: -600 }, T0 + 2000);
  assert.equal(s.final.stage, 'judging');
});

test('removing the answering team when everyone else is locked out closes the card as allwrong', () => {
  const s = S.createSession(makeGame(), 'phones', T0);
  const a = join(s, 'A'); const b = join(s, 'B');
  host(s, 'start', { skipIntro: true });
  host(s, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0);
  player(s, a, 'buzz', {}, T0 + 1000);
  host(s, 'judge', { correct: false }, T0 + 2000);
  player(s, b, 'buzz', {}, T0 + 3000);
  assert.ok(host(s, 'removeTeam', { teamId: b }, T0 + 4000).ok);
  assert.equal(s.card.stage, 'closed');
  assert.equal(s.card.closedReason, 'allwrong');
  assert.equal(S.viewFor(s, 'host', null, T0 + 4000).card.buzzOpen, false);
  // the last unlocked team removed while nobody is answering
  const s2 = S.createSession(makeGame(), 'manual', T0);
  const x = host(s2, 'addTeam', { name: 'X' }).teamId; const y = host(s2, 'addTeam', { name: 'Y' }).teamId;
  host(s2, 'start', { skipIntro: true });
  host(s2, 'openCard', { roundIndex: 0, categoryIndex: 0, rowIndex: 0 }, T0);
  host(s2, 'judge', { correct: false, teamId: x }, T0 + 1000);
  host(s2, 'removeTeam', { teamId: y }, T0 + 2000);
  assert.equal(s2.card.stage, 'closed');
  assert.equal(s2.card.closedReason, 'allwrong');
});

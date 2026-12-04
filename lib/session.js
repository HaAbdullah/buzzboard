'use strict';
// Buzzboard live-game state machine.
// - No I/O, no timers, no randomness: time is always passed in as `now` (ms epoch),
//   and ids/tokens/codes are supplied by the caller (server.js).
// - Functions mutate the session object in place and return a result object:
//     { ok: true, ...extra }  or  { ok: false, status: <http status>, error: "message" }
// - viewFor() builds the JSON that clients receive. Player views never contain
//   answers / correctChoice / dailyDouble flags of unopened cards, nor the open
//   card's answer before it is revealed.
// See PROTOCOL.md for the full contract.

const { richToText } = require('./rich');

const MODES = ['phones', 'manual'];
const MAX_TEAMS = 40;
const NAME_MAX = 24;
const AVATAR_MAX = 80 * 1024;
const AVATAR_RE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_SCORE = 10000000;
const DD_MIN_WAGER = 5;

function err(status, error) { return { ok: false, status, error }; }
const OK = (extra) => Object.assign({ ok: true }, extra || {});

function isEmptyCard(card) {
  return !card || (!richToText(card.question) && !card.media);
}

function deepClone(x) { return JSON.parse(JSON.stringify(x)); }

// ---------- timer ----------
function makeTimer(seconds) {
  if (!seconds) return { running: false, endsAt: null, remainingMs: null, durationMs: 0, unlimited: true, hostPaused: false };
  const d = seconds * 1000;
  return { running: false, endsAt: null, remainingMs: d, durationMs: d, unlimited: false, hostPaused: false };
}
function timerStart(t, now) {
  if (t.unlimited || t.running || t.remainingMs <= 0) return;
  t.running = true;
  t.endsAt = now + t.remainingMs;
}
function timerPause(t, now) {
  if (t.unlimited || !t.running) return;
  t.remainingMs = Math.max(0, t.endsAt - now);
  t.running = false;
  t.endsAt = null;
}
function timerRemaining(t, now) {
  if (t.unlimited) return null;
  return t.running ? Math.max(0, t.endsAt - now) : t.remainingMs;
}
function timerAdjust(t, deltaMs, now) {
  if (t.unlimited) return;
  if (t.running) {
    t.endsAt = Math.max(now, t.endsAt + deltaMs);
    t.remainingMs = t.endsAt - now;
  } else {
    t.remainingMs = Math.max(0, t.remainingMs + deltaMs);
  }
  t.durationMs = Math.max(t.durationMs, t.running ? t.endsAt - now : t.remainingMs);
}
function timerView(t, now) {
  return {
    running: t.running,
    endsAt: t.running ? t.endsAt : null,
    remainingMs: timerRemaining(t, now),
    durationMs: t.durationMs,
    unlimited: t.unlimited,
    paused: !t.unlimited && !t.running && t.remainingMs > 0,
    hostPaused: t.hostPaused,
  };
}

// ---------- helpers ----------
function teamById(s, id) { return s.teams.find((t) => t.id === id) || null; }
function round(s, ri) { return s.game.rounds[ri] || null; }
function rowsOf(r) { return r.categories.length ? r.categories[0].cards.length : 0; }
function maxTileValue(r) { return rowsOf(r) * r.pointStep; }
function clampScore(n) { return Math.max(-MAX_SCORE, Math.min(MAX_SCORE, n)); }
function isInt(n) { return typeof n === 'number' && Number.isInteger(n); }
function toInt(v) {
  if (typeof v === 'string' && v.trim() !== '') v = Number(v);
  return isInt(v) ? v : null;
}

function cleanName(name) {
  if (typeof name !== 'string') return '';
  return name.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
}

function uniqueName(s, base, exceptId) {
  const taken = new Set(s.teams.filter((t) => t.id !== exceptId).map((t) => t.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = ' ' + n;
    const cand = base.slice(0, NAME_MAX - suffix.length).trimEnd() + suffix;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return base;
}

function validateName(name) {
  const n = cleanName(name);
  if (n.length < 1) return err(400, 'Please enter a team name');
  if ([...n].length > NAME_MAX) return err(400, 'Team names can be up to 24 characters');
  return n;
}

function validateAvatar(avatar) {
  if (avatar === null || avatar === undefined || avatar === '') return null;
  if (typeof avatar !== 'string' || !AVATAR_RE.test(avatar)) return err(400, 'That photo could not be used');
  if (avatar.length > AVATAR_MAX) return err(413, 'That photo is too big (80 KB max)');
  return avatar;
}

function leaderboard(s) {
  const sorted = s.teams.slice().sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt);
  let rank = 0, prev = null;
  return sorted.map((t, i) => {
    if (prev === null || t.score !== prev) { rank = i + 1; prev = t.score; }
    return { teamId: t.id, rank, score: t.score };
  });
}

// ---------- creation / teams ----------
function createSession(game, mode, now, opts = {}) {
  if (!MODES.includes(mode)) mode = 'phones';
  return {
    code: opts.code || '0000',
    hostKey: opts.hostKey || null,
    mode,
    game: deepClone(game),
    createdAt: now,
    lastActivity: now,
    version: 1,
    phase: 'lobby',
    roundIndex: 0,
    teams: [],
    pickerId: null,
    used: {},
    card: null,
    final: null,
    muted: false,
    nextTeamNum: 1,
  };
}

function touch(s, now) { s.lastActivity = now; s.version++; }

function addTeamInternal(s, { name, avatar, token, kind }, now) {
  if (s.teams.length >= MAX_TEAMS) return err(409, 'This game is full');
  const n = validateName(name);
  if (typeof n !== 'string') return n;
  const a = validateAvatar(avatar);
  if (a && typeof a === 'object') return a;
  const team = {
    id: 't' + s.nextTeamNum++,
    name: uniqueName(s, n),
    avatar: a,
    avatarVersion: a ? 1 : 0,
    score: 0,
    token: token || null,
    kind,
    connected: false,
    joinedAt: now,
  };
  s.teams.push(team);
  if (!s.pickerId) s.pickerId = team.id;
  touch(s, now);
  return OK({ team });
}

// Called by the server for POST /join (phones mode). token is generated by the caller.
function joinPlayer(s, { name, avatar, token }, now) {
  if (s.mode !== 'phones') return err(409, "This game doesn't use phones");
  if (!token) return err(500, 'Missing token');
  return addTeamInternal(s, { name, avatar, token, kind: 'phone' }, now);
}

function authPlayer(s, playerId, token) {
  const t = teamById(s, playerId);
  return !!(t && t.token && typeof token === 'string' && t.token === token);
}

function setConnected(s, teamId, connected) {
  const t = teamById(s, teamId);
  if (!t || t.connected === connected) return false;
  t.connected = connected;
  s.version++;
  return true;
}

function removeTeamInternal(s, teamId, now) {
  const idx = s.teams.findIndex((t) => t.id === teamId);
  if (idx === -1) return err(404, 'Team not found');
  s.teams.splice(idx, 1);
  if (s.pickerId === teamId) s.pickerId = s.teams[0] ? s.teams[0].id : null;
  const c = s.card;
  if (c) {
    c.lockedOut = c.lockedOut.filter((id) => id !== teamId);
    if (c.activeTeamId === teamId && c.stage === 'answering') {
      resumeQuestion(s, c, now);
    } else if (c.activeTeamId === teamId) {
      c.activeTeamId = null;
    } else if (!c.dailyDouble && c.stage === 'question' && s.teams.length > 0 && s.teams.every((x) => c.lockedOut.includes(x.id))) {
      // the only team that could still buzz was removed
      closeStage(c, 'allwrong', now);
    }
    if (c.ddTeamId === teamId) { c.ddTeamId = null; if (c.stage === 'wager') c.wager = null; }
  }
  const f = s.final;
  if (f) {
    f.participants = f.participants.filter((id) => id !== teamId);
    f.judgeOrder = f.judgeOrder.filter((id) => id !== teamId);
    delete f.wagers[teamId]; delete f.answers[teamId]; delete f.judged[teamId];
  }
  touch(s, now);
  return OK();
}

// ---------- card logic ----------
function openCard(s, a, now) {
  if (s.phase !== 'board') return err(409, s.phase === 'card' ? 'Close the open card first' : 'The board is not showing');
  const ri = toInt(a.roundIndex), ci = toInt(a.categoryIndex), rw = toInt(a.rowIndex);
  const r = ri === null ? null : round(s, ri);
  const cat = r && ci !== null ? r.categories[ci] : null;
  const card = cat && rw !== null ? cat.cards[rw] : null;
  if (!card) return err(404, 'Card not found');
  if (isEmptyCard(card)) return err(409, 'That card is empty');
  if (s.used[card.id]) return err(409, 'That card was already played');
  const dd = !!card.dailyDouble;
  const c = {
    id: card.id,
    roundIndex: ri, categoryIndex: ci, rowIndex: rw,
    categoryName: cat.name,
    value: (rw + 1) * r.pointStep,
    dailyDouble: dd,
    stage: dd ? 'wager' : 'question',
    closedReason: null,
    ddTeamId: null,
    wager: null,
    timer: makeTimer(card.timeLimit),
    activeTeamId: null,
    buzzedAt: null,
    lockedOut: [],
    results: [],
    revealed: false,
    peek: false,
    openedAt: now,
    buzzSeq: 1, // changes every time buzzing (re)opens on this card; a buzz names the one it was pressed for
  };
  if (dd) {
    const p = teamById(s, s.pickerId);
    c.ddTeamId = p ? p.id : (s.teams[0] ? s.teams[0].id : null);
  } else {
    timerStart(c.timer, now);
  }
  s.card = c;
  s.roundIndex = ri;
  s.phase = 'card';
  return OK();
}

function cardData(s) {
  const c = s.card;
  return s.game.rounds[c.roundIndex].categories[c.categoryIndex].cards[c.rowIndex];
}

function ddWagerBounds(s) {
  const c = s.card;
  const r = round(s, c.roundIndex);
  const t = teamById(s, c.ddTeamId);
  const max = Math.max(t ? t.score : 0, maxTileValue(r), DD_MIN_WAGER);
  return { min: DD_MIN_WAGER, max };
}

function closeStage(c, reason, now) {
  timerPause(c.timer, now);
  c.stage = 'closed';
  c.closedReason = reason;
  c.activeTeamId = null;
}

// Puts a regular card back into stage 'question' (after a wrong answer, a cleared buzz or a removed
// answering team). Closes it instead when nobody can buzz any more (every team locked out) or no time is left.
function resumeQuestion(s, c, now) {
  c.activeTeamId = null;
  c.buzzedAt = null;
  if (s.teams.length > 0 && s.teams.every((x) => c.lockedOut.includes(x.id))) { closeStage(c, 'allwrong', now); return; }
  c.stage = 'question';
  c.buzzSeq = (c.buzzSeq || 0) + 1;
  if (!c.timer.unlimited && timerRemaining(c.timer, now) <= 0) closeStage(c, 'timeup', now);
  else if (!c.timer.hostPaused) timerStart(c.timer, now);
}

function judgeCard(s, a, now) {
  const c = s.card;
  if (!c || s.phase !== 'card') return err(409, 'No card is open');
  const correct = a.correct === true;
  if (a.correct !== true && a.correct !== false) return err(400, 'Say if the answer was correct');

  if (c.dailyDouble) {
    if (c.stage !== 'question' && c.stage !== 'closed') return err(409, c.stage === 'wager' ? 'Show the question first' : 'This card is finished');
    if (c.results.length) return err(409, 'This daily double was already judged');
    const tid = c.ddTeamId;
    if (a.teamId && a.teamId !== tid) return err(409, 'Only the daily double team can answer');
    const t = teamById(s, tid);
    if (!t) return err(409, 'Pick a team for the daily double first');
    const w = c.wager || 0;
    const delta = correct ? w : -w;
    t.score = clampScore(t.score + delta);
    c.results.push({ teamId: tid, correct, delta });
    if (correct) {
      timerPause(c.timer, now);
      c.stage = 'revealed'; c.revealed = true; c.closedReason = null; c.activeTeamId = tid;
      s.pickerId = tid;
    } else {
      closeStage(c, 'wrong', now);
    }
    return OK();
  }

  let tid;
  if (c.stage === 'answering') {
    tid = a.teamId || c.activeTeamId;
    if (tid !== c.activeTeamId) return err(409, 'Another team is answering');
  } else if (c.stage === 'question' || c.stage === 'closed') {
    tid = a.teamId;
    if (!tid) return err(400, 'Choose which team answered');
  } else {
    return err(409, 'This card is finished');
  }
  const t = teamById(s, tid);
  if (!t) return err(404, 'Team not found');
  if (c.lockedOut.includes(tid)) return err(409, 'That team already answered this card');
  const delta = correct ? c.value : -c.value;
  t.score = clampScore(t.score + delta);
  c.results.push({ teamId: tid, correct, delta });
  if (correct) {
    timerPause(c.timer, now);
    c.stage = 'revealed'; c.revealed = true; c.closedReason = null; c.activeTeamId = tid;
    s.pickerId = tid;
  } else {
    c.lockedOut.push(tid);
    c.activeTeamId = null;
    c.buzzedAt = null;
    const remaining = s.teams.filter((x) => !c.lockedOut.includes(x.id));
    if (remaining.length === 0) {
      closeStage(c, 'allwrong', now);
    } else if (c.stage === 'closed') {
      // stays closed (time is up) - host may still judge other teams
    } else {
      resumeQuestion(s, c, now);
    }
  }
  return OK();
}

// ---------- final ----------
function finalMaxWager(t) { return Math.max(t ? t.score : 0, 0); }

function computeJudgeOrder(s) {
  const f = s.final;
  return f.participants
    .map((id) => teamById(s, id))
    .filter(Boolean)
    .sort((a, b) => a.score - b.score || a.joinedAt - b.joinedAt)
    .map((t) => t.id);
}

function finalToJudging(s, now) {
  const f = s.final;
  timerPause(f.timer, now);
  for (const id of f.participants) if (!(id in f.wagers)) f.wagers[id] = 0;
  f.stage = 'judging';
  f.judgeOrder = computeJudgeOrder(s);
}

function setFinalWager(s, t, amount) {
  const f = s.final;
  const v = toInt(amount);
  if (v === null) return err(400, 'Wager must be a whole number');
  const max = finalMaxWager(t);
  if (v < 0 || v > max) return err(400, 'Wager must be between 0 and ' + max);
  f.wagers[t.id] = v;
  return OK();
}

// A stopped timer with no time left whose card/final is still in stage 'question': end it like tick() would.
function expireStopped(s, target, now) {
  if (target === s.card) closeStage(s.card, 'timeup', now);
  else finalToJudging(s, now);
}

// ---------- host actions ----------
function applyHostAction(s, a, now) {
  if (!a || typeof a.type !== 'string') return err(400, 'Missing action type');
  const res = hostAction(s, a, now);
  if (res.ok) touch(s, now);
  return res;
}

function hostAction(s, a, now) {
  const c = s.card;
  switch (a.type) {
    case 'start':
      if (s.phase !== 'lobby') return err(409, 'The game already started');
      s.phase = a.skipIntro ? 'board' : 'intro';
      return OK();
    case 'skipIntro':
      if (s.phase !== 'intro') return err(409, 'The intro is not showing');
      s.phase = 'board';
      return OK();
    case 'setRound': {
      const ri = toInt(a.roundIndex);
      if (ri === null || !round(s, ri)) return err(400, 'Round not found');
      s.roundIndex = ri;
      return OK();
    }
    case 'openCard': return openCard(s, a, now);
    case 'closeCard':
      if (!c || s.phase !== 'card') return err(409, 'No card is open');
      if (a.markUsed !== false) s.used[c.id] = true;
      s.card = null;
      s.phase = 'board';
      return OK();
    case 'unuseCard': {
      const id = a.cardId;
      if (typeof id !== 'string' || !s.used[id]) return err(404, 'That card is not marked as played');
      delete s.used[id];
      return OK();
    }
    case 'timerPause':
    case 'timerResume':
    case 'timerAdd': {
      const target = c && s.phase === 'card' ? c : (s.final && s.phase === 'final' ? s.final : null);
      if (!target) return err(409, 'No timer is running');
      const t = target.timer;
      if (t.unlimited) return err(409, 'This card has no time limit');
      if (a.type === 'timerPause') { timerPause(t, now); t.hostPaused = true; return OK(); }
      if (a.type === 'timerResume') {
        t.hostPaused = false;
        const canRun = target === c ? (c.stage === 'question') : (s.final.stage === 'question');
        if (canRun) {
          if (timerRemaining(t, now) <= 0) expireStopped(s, target, now);
          else timerStart(t, now);
        }
        return OK();
      }
      const secs = toInt(a.seconds);
      if (secs === null || secs === 0 || Math.abs(secs) > 600) return err(400, 'seconds must be a whole number between -600 and 600');
      timerAdjust(t, secs * 1000, now);
      // Adding time after "time's up" reopens the card.
      if (secs > 0 && target === c && c.stage === 'closed' && c.closedReason === 'timeup') {
        c.stage = 'question'; c.closedReason = null;
        c.buzzSeq = (c.buzzSeq || 0) + 1;
        if (!t.hostPaused) timerStart(t, now);
      }
      // Taking away the last of the time while the clock is stopped (host pause) ends the question now.
      // (A running clock at 0 is expired by tick(); a card in 'answering' is checked when it resumes.)
      if (secs < 0 && !t.running && timerRemaining(t, now) <= 0) {
        const inQuestion = target === c ? c.stage === 'question' : s.final.stage === 'question';
        if (inQuestion) expireStopped(s, target, now);
      }
      return OK();
    }
    case 'peek':
      if (!c) return err(409, 'No card is open');
      c.peek = a.on === undefined ? !c.peek : !!a.on;
      return OK();
    case 'reveal':
      if (!c || s.phase !== 'card') return err(409, 'No card is open');
      timerPause(c.timer, now);
      c.revealed = true;
      if (c.stage !== 'revealed') { c.stage = 'revealed'; c.closedReason = null; }
      if (!c.results.some((r) => r.correct)) c.activeTeamId = null;
      return OK();
    case 'clearBuzz':
      if (!c || c.stage !== 'answering') return err(409, 'Nobody is answering');
      resumeQuestion(s, c, now);
      return OK();
    case 'judge': return judgeCard(s, a, now);
    case 'setDailyDoubleTeam': {
      if (!c || !c.dailyDouble) return err(409, 'No daily double is open');
      if (c.results.length || c.stage === 'revealed') return err(409, 'This daily double is finished');
      const t = teamById(s, a.teamId);
      if (!t) return err(404, 'Team not found');
      if (c.ddTeamId !== t.id && c.stage === 'wager') c.wager = null;
      c.ddTeamId = t.id;
      return OK();
    }
    case 'setWager': {
      if (s.phase === 'final' && s.final) {
        const f = s.final;
        if (f.stage !== 'wager' && f.stage !== 'question') return err(409, 'Wagers are closed');
        if (!f.participants.includes(a.teamId)) return err(404, 'That team is not in the final round');
        return setFinalWager(s, teamById(s, a.teamId), a.amount);
      }
      if (!c || !c.dailyDouble) return err(409, 'No daily double is open');
      if (c.stage !== 'wager' && c.stage !== 'question') return err(409, 'Wagers are closed');
      if (c.results.length) return err(409, 'This daily double is finished');
      if (a.teamId && a.teamId !== c.ddTeamId) {
        const t = teamById(s, a.teamId);
        if (!t) return err(404, 'Team not found');
        c.ddTeamId = t.id;
      }
      const v = toInt(a.amount);
      if (v === null || v < 0 || v > MAX_SCORE) return err(400, 'Wager must be a whole number of 0 or more');
      c.wager = v; // host override: bounds not enforced
      return OK();
    }
    case 'showQuestion':
      if (!c || !c.dailyDouble || c.stage !== 'wager') return err(409, 'No daily double wager is waiting');
      if (s.teams.length > 0 && !teamById(s, c.ddTeamId)) return err(409, 'Pick a team for the daily double first');
      if (c.ddTeamId && c.wager === null) return err(409, 'Waiting for a wager');
      if (c.wager === null) c.wager = 0;
      c.stage = 'question';
      c.timer.hostPaused = false;
      timerStart(c.timer, now);
      return OK();
    case 'setPicker': {
      const t = teamById(s, a.teamId);
      if (!t) return err(404, 'Team not found');
      s.pickerId = t.id;
      return OK();
    }
    case 'addTeam': {
      const r = addTeamInternal(s, { name: a.name, avatar: a.avatar || null, token: null, kind: 'manual' }, now);
      if (!r.ok) return r;
      s.version--; // touch() runs again in applyHostAction
      return OK({ teamId: r.team.id });
    }
    case 'renameTeam': {
      const t = teamById(s, a.teamId);
      if (!t) return err(404, 'Team not found');
      const n = validateName(a.name);
      if (typeof n !== 'string') return n;
      t.name = uniqueName(s, n, t.id);
      return OK();
    }
    case 'setScore': {
      const t = teamById(s, a.teamId);
      if (!t) return err(404, 'Team not found');
      const v = toInt(a.score);
      if (v === null) return err(400, 'Score must be a whole number');
      t.score = clampScore(v);
      return OK();
    }
    case 'adjustScore': {
      const t = teamById(s, a.teamId);
      if (!t) return err(404, 'Team not found');
      const v = toInt(a.delta);
      if (v === null) return err(400, 'Points must be a whole number');
      t.score = clampScore(t.score + v);
      return OK();
    }
    case 'removeTeam': {
      const r = removeTeamInternal(s, a.teamId, now);
      if (r.ok) s.version--;
      return r;
    }
    case 'setMuted':
      s.muted = !!a.muted;
      return OK();
    case 'startFinal':
      if (!s.game.final) return err(409, 'This game has no final round');
      if (s.phase !== 'board') return err(409, s.phase === 'card' ? 'Close the open card first' : 'Go to the board first');
      s.phase = 'final';
      s.final = {
        stage: 'category', participants: [], wagers: {}, answers: {}, judged: {}, judgeOrder: [],
        timer: makeTimer(s.game.final.timeLimit), revealed: false,
      };
      return OK();
    case 'finalNext': {
      const f = s.final;
      if (s.phase !== 'final' || !f) return err(409, 'The final round is not running');
      if (f.stage === 'category') {
        f.stage = 'wager';
        f.participants = s.teams.map((t) => t.id);
      } else if (f.stage === 'wager') {
        for (const id of f.participants) if (!(id in f.wagers)) f.wagers[id] = 0;
        f.stage = 'question';
        f.timer.hostPaused = false;
        timerStart(f.timer, now);
      } else if (f.stage === 'question') {
        finalToJudging(s, now);
      } else if (f.stage === 'judging') {
        f.stage = 'results';
        s.phase = 'results';
      } else {
        return err(409, 'The final round is over');
      }
      return OK();
    }
    case 'finalJudge': {
      const f = s.final;
      if (s.phase !== 'final' || !f || f.stage !== 'judging') return err(409, 'Not judging the final round');
      if (!f.participants.includes(a.teamId)) return err(404, 'That team is not in the final round');
      if (a.correct !== true && a.correct !== false) return err(400, 'Say if the answer was correct');
      const t = teamById(s, a.teamId);
      const prev = f.judged[t.id];
      if (prev) t.score = clampScore(t.score - prev.delta); // re-judging undoes the earlier call
      const w = f.wagers[t.id] || 0;
      const delta = a.correct ? w : -w;
      t.score = clampScore(t.score + delta);
      f.judged[t.id] = { correct: a.correct, delta };
      return OK();
    }
    case 'finalReveal': {
      const f = s.final;
      if (s.phase !== 'final' || !f || f.stage !== 'judging') return err(409, 'Not judging the final round');
      f.revealed = true;
      return OK();
    }
    case 'endGame':
      if (s.card) { timerPause(s.card.timer, now); s.card = null; }
      if (s.final && s.final.timer) timerPause(s.final.timer, now);
      s.phase = 'results';
      return OK();
    default:
      return err(400, 'Unknown action: ' + a.type);
  }
}

// ---------- player actions ----------
function applyPlayerAction(s, playerId, a, now) {
  if (!a || typeof a.type !== 'string') return err(400, 'Missing action type');
  const t = teamById(s, playerId);
  if (!t) return err(404, 'Your team is no longer in this game');
  const res = playerAction(s, t, a, now);
  if (res.ok && !res.noop) touch(s, now); // noop: accepted, but nothing changed (no new state to send)
  return res;
}

function playerAction(s, t, a, now) {
  const c = s.card;
  switch (a.type) {
    case 'buzz':
      if (s.mode !== 'phones') return err(409, 'Buzzers are off in this game');
      if (!c || s.phase !== 'card') return err(409, 'No question is open');
      // The phone names the card (and the buzzing round on it) it pressed for: a press that arrives late
      // (retried, or from a screen that was behind) never lands on a later card or a reopened question.
      // Missing fields count as a match.
      if (a.cardId !== undefined && a.cardId !== null && a.cardId !== c.id) return err(409, 'That question has closed');
      if (a.buzzSeq !== undefined && a.buzzSeq !== null && Number(a.buzzSeq) !== (c.buzzSeq || 0)) return err(409, 'That question has closed');
      if (c.dailyDouble) return err(409, 'This is a daily double - no buzzing');
      if (c.lockedOut.includes(t.id)) return err(409, 'You already answered this one');
      // A teammate's phone got there first: not an error for this phone, and nothing changes.
      if (c.stage === 'answering' && c.activeTeamId === t.id) return OK({ first: false, teamAnswering: true, noop: true });
      if (c.stage === 'answering') return err(409, 'Too late - another team buzzed first');
      if (c.stage !== 'question') return err(409, 'Buzzing is closed');
      c.stage = 'answering';
      c.activeTeamId = t.id;
      c.buzzedAt = now;
      timerPause(c.timer, now);
      return OK({ first: true });
    case 'wager': {
      if (s.phase === 'final' && s.final) {
        const f = s.final;
        if (f.stage !== 'wager') return err(409, 'Wagers are closed');
        if (!f.participants.includes(t.id)) return err(409, "You're not in the final round");
        return setFinalWager(s, t, a.amount);
      }
      if (!c || !c.dailyDouble || c.stage !== 'wager') return err(409, 'No wager needed right now');
      if (c.ddTeamId !== t.id) return err(409, "It's not your daily double");
      const v = toInt(a.amount);
      const { min, max } = ddWagerBounds(s);
      if (v === null || v < min || v > max) return err(400, 'Wager must be between ' + min + ' and ' + max);
      c.wager = v;
      return OK();
    }
    case 'finalAnswer': {
      const f = s.final;
      if (s.phase !== 'final' || !f || f.stage !== 'question') return err(409, 'Answers are closed');
      if (!f.participants.includes(t.id)) return err(409, "You're not in the final round");
      if (!f.timer.unlimited && timerRemaining(f.timer, now) <= 0) return err(409, "Time's up");
      if (typeof a.text !== 'string') return err(400, 'Answer must be text');
      f.answers[t.id] = a.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200);
      return OK();
    }
    default:
      return err(400, 'Unknown action: ' + a.type);
  }
}

// ---------- timer expiry ----------
// Returns true when the state changed (caller should broadcast).
function tick(s, now) {
  const c = s.card;
  if (c && s.phase === 'card' && c.timer.running && now >= c.timer.endsAt) {
    timerPause(c.timer, now);
    c.timer.remainingMs = 0;
    if (c.stage === 'question') closeStage(c, 'timeup', now);
    s.version++;
    return true;
  }
  const f = s.final;
  if (f && s.phase === 'final' && f.timer.running && now >= f.timer.endsAt) {
    timerPause(f.timer, now);
    f.timer.remainingMs = 0;
    if (f.stage === 'question') finalToJudging(s, now);
    s.version++;
    return true;
  }
  return false;
}

// ---------- views ----------
function avatarUrl(s, t) {
  return t.avatar ? '/api/sessions/' + s.code + '/avatars/' + t.id + '?v=' + t.avatarVersion : null;
}

function teamView(s, t) {
  return { id: t.id, name: t.name, avatarUrl: avatarUrl(s, t), score: t.score, kind: t.kind, connected: t.kind === 'phone' ? t.connected : null, joinedAt: t.joinedAt };
}

function gameView(s, host) {
  const g = s.game;
  return {
    id: g.id, title: g.title, theme: g.theme, background: g.background,
    hasFinal: !!g.final,
    final: host ? g.final : null,
    rounds: g.rounds.map((r, ri) => ({
      id: r.id, name: r.name, pointStep: r.pointStep, rows: rowsOf(r),
      categories: r.categories.map((cat) => ({
        id: cat.id, name: cat.name,
        cards: cat.cards.map((k, rw) => {
          const base = { id: k.id, value: (rw + 1) * r.pointStep, empty: isEmptyCard(k), used: !!s.used[k.id] };
          if (!host) return base;
          return Object.assign(base, {
            question: k.question, type: k.type, choices: k.choices, correctChoice: k.correctChoice,
            media: k.media, answer: k.answer, answerImage: k.answerImage, timeLimit: k.timeLimit, dailyDouble: k.dailyDouble,
          });
        }),
      })),
    })),
  };
}

function cardView(s, host, now) {
  const c = s.card;
  if (!c) return null;
  const k = cardData(s);
  const showQ = host || c.stage !== 'wager';
  const showA = host || c.revealed;
  const bounds = c.dailyDouble ? ddWagerBounds(s) : null;
  return {
    id: c.id, roundIndex: c.roundIndex, categoryIndex: c.categoryIndex, rowIndex: c.rowIndex,
    categoryName: c.categoryName, value: c.value,
    stage: c.stage, closedReason: c.closedReason,
    dailyDouble: c.dailyDouble, ddTeamId: c.ddTeamId, wager: c.wager,
    wagerMin: bounds ? bounds.min : null, wagerMax: bounds ? bounds.max : null,
    question: showQ ? k.question : null,
    type: showQ ? k.type : null,
    choices: showQ ? k.choices : [],
    media: showQ ? k.media : null,
    timeLimit: k.timeLimit,
    timer: timerView(c.timer, now),
    buzzOpen: s.mode === 'phones' && !c.dailyDouble && c.stage === 'question',
    activeTeamId: c.activeTeamId, buzzedAt: c.buzzedAt,
    lockedOut: c.lockedOut.slice(),
    results: c.results.map((r) => Object.assign({}, r)),
    revealed: c.revealed,
    answer: showA ? k.answer : null,
    answerImage: showA ? k.answerImage : null,
    correctChoice: showA && k.type === 'choice' ? k.correctChoice : null,
    peek: host ? c.peek : false,
    openedAt: c.openedAt,
    buzzSeq: c.buzzSeq || 0,       // send back with a buzz (with id) so a late press never lands elsewhere
  };
}

function finalView(s, host, playerId, now) {
  const f = s.final;
  if (!f) return null;
  const gf = s.game.final;
  const showQ = host || ['question', 'judging', 'results'].includes(f.stage);
  const showA = host || f.revealed;
  const pick = (obj) => {
    if (host) return Object.assign({}, obj);
    const out = {};
    for (const id of Object.keys(obj)) if (id === playerId || f.judged[id]) out[id] = obj[id];
    return out;
  };
  const maxWagers = {};
  for (const id of f.participants) maxWagers[id] = finalMaxWager(teamById(s, id));
  return {
    stage: f.stage,
    category: gf.category,
    question: showQ ? gf.question : null,
    media: showQ ? gf.media : null,
    timeLimit: gf.timeLimit,
    timer: timerView(f.timer, now),
    participants: f.participants.slice(),
    wagers: pick(f.wagers),
    wagerSubmitted: Object.keys(f.wagers),
    answers: pick(f.answers),
    answerSubmitted: Object.keys(f.answers),
    maxWagers,
    judgeOrder: f.judgeOrder.slice(),
    judged: Object.assign({}, f.judged),
    revealed: f.revealed,
    answer: showA ? gf.answer : null,
    answerImage: showA ? gf.answerImage : null,
  };
}

function meView(s, playerId, now) {
  const t = teamById(s, playerId);
  if (!t) return null;
  const c = s.card;
  const me = {
    id: t.id, name: t.name, score: t.score, avatarUrl: avatarUrl(s, t),
    isPicker: s.pickerId === t.id,
    canBuzz: false, isActive: false, lockedOut: false, cardResult: null,
    isDailyDoubleTeam: false, canWager: false, wagerMin: null, wagerMax: null, wager: null,
    final: null,
  };
  if (c && s.phase === 'card') {
    me.lockedOut = c.lockedOut.includes(t.id);
    me.isActive = c.activeTeamId === t.id;
    const r = c.results.find((x) => x.teamId === t.id);
    me.cardResult = r ? Object.assign({}, r) : null;
    me.canBuzz = s.mode === 'phones' && !c.dailyDouble && c.stage === 'question' && !me.lockedOut;
    if (c.dailyDouble && c.ddTeamId === t.id) {
      me.isDailyDoubleTeam = true;
      me.wager = c.wager;
      if (c.stage === 'wager') {
        const b = ddWagerBounds(s);
        me.canWager = true; me.wagerMin = b.min; me.wagerMax = b.max;
      }
    }
  }
  const f = s.final;
  if (f && (s.phase === 'final' || s.phase === 'results')) {
    const participant = f.participants.includes(t.id);
    me.final = {
      participant,
      wager: participant && t.id in f.wagers ? f.wagers[t.id] : null,
      answer: participant && t.id in f.answers ? f.answers[t.id] : null,
      canWager: participant && f.stage === 'wager' && s.phase === 'final',
      wagerMin: 0,
      wagerMax: finalMaxWager(t),
      canAnswer: participant && f.stage === 'question' && s.phase === 'final' && (f.timer.unlimited || timerRemaining(f.timer, now) > 0),
      result: f.judged[t.id] ? Object.assign({}, f.judged[t.id]) : null,
    };
    if (me.final.canWager) { me.canWager = true; me.wagerMin = 0; me.wagerMax = me.final.wagerMax; me.wager = me.final.wager; }
  }
  return me;
}

function viewFor(s, role, playerId, now) {
  const host = role === 'host';
  const v = {
    role: host ? 'host' : 'player',
    serverNow: now,
    code: s.code,
    mode: s.mode,
    phase: s.phase,
    version: s.version,
    muted: s.muted,
    title: s.game.title,
    game: gameView(s, host),
    roundIndex: s.roundIndex,
    teams: s.teams.map((t) => teamView(s, t)),
    pickerId: s.pickerId,
    leaderboard: leaderboard(s),
    card: cardView(s, host, now),
    final: finalView(s, host, host ? null : playerId, now),
  };
  if (!host) v.me = meView(s, playerId, now);
  return v;
}

function getAvatar(s, teamId) {
  const t = teamById(s, teamId);
  return t && t.avatar ? t.avatar : null;
}

module.exports = {
  createSession, applyHostAction, applyPlayerAction, tick, viewFor,
  joinPlayer, authPlayer, setConnected, getAvatar, isEmptyCard,
  MODES, NAME_MAX, AVATAR_MAX, DD_MIN_WAGER,
};

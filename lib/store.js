'use strict';
// Game storage: one JSON file per game in <dataDir>/games/<id>.json.
// Every game passes through normalizeGame() on read and on write, so callers
// always get a complete, repaired game (equal card counts per round, ids, defaults).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sanitizeRich, richToText } = require('./rich');

const ID_RE = /^[a-z0-9-]{1,64}$/;
const THEMES = ['default', 'winter'];
const TIME_LIMITS = [10, 20, 30, 60, 120, 180, 0];
const DEFAULT_TIME_LIMIT = 60;
const MAX_COLS = 8;
const MAX_ROWS = 8;
const MAX_ROUNDS = 10;
const MEDIA_KINDS = ['image', 'video', 'music'];

function rid(prefix) {
  return prefix + '-' + crypto.randomBytes(5).toString('hex');
}

function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

function youtubeId(url) {
  if (typeof url !== 'string') return null;
  const m = url.trim().match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/|v\/)|youtube-nocookie\.com\/embed\/|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
  return m ? m[1] : null;
}

function isUploadUrl(url) {
  return typeof url === 'string' && /^\/uploads\/[A-Za-z0-9._-]{1,128}$/.test(url) && !url.includes('..');
}

function isHttpUrl(url) {
  return typeof url === 'string' && /^https?:\/\/[^\s"'<>]{1,2000}$/i.test(url);
}

// image: /uploads/... or http(s) URL. video/music: /uploads/... or YouTube URL.
function normalizeMedia(media) {
  if (!media || typeof media !== 'object') return null;
  const kind = MEDIA_KINDS.includes(media.kind) ? media.kind : null;
  const url = typeof media.url === 'string' ? media.url.trim() : '';
  if (!kind || !url) return null;
  if (isUploadUrl(url)) return { kind, url };
  if (kind === 'image' && isHttpUrl(url)) return { kind, url };
  if ((kind === 'video' || kind === 'music') && youtubeId(url)) return { kind, url };
  return null;
}

function normalizeImageUrl(url) {
  if (typeof url !== 'string') return null;
  url = url.trim();
  if (isUploadUrl(url) || isHttpUrl(url)) return url;
  return null;
}

function str(v, max, fallback = '') {
  if (typeof v !== 'string') return fallback;
  return v.slice(0, max);
}

function intIn(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeTimeLimit(v) {
  const n = Number(v);
  return TIME_LIMITS.includes(n) ? n : DEFAULT_TIME_LIMIT;
}

function blankCard() {
  return {
    id: rid('k'), question: '', type: 'regular', choices: [], correctChoice: 0,
    media: null, answer: '', answerImage: null, timeLimit: DEFAULT_TIME_LIMIT, dailyDouble: false,
  };
}

function isCardEmpty(card) {
  return !card || (!richToText(card.question) && !card.media);
}

function normalizeCard(c, usedIds) {
  c = c && typeof c === 'object' ? c : {};
  let id = typeof c.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c.id) && !usedIds.has(c.id) ? c.id : rid('k');
  usedIds.add(id);
  const type = c.type === 'choice' ? 'choice' : 'regular';
  let choices = Array.isArray(c.choices) ? c.choices.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x).slice(0, 200)) : [];
  choices = choices.slice(0, 4);
  if (type === 'choice') while (choices.length < 2) choices.push('');
  const correctChoice = intIn(c.correctChoice, 0, Math.max(0, choices.length - 1), 0);
  return {
    id,
    question: sanitizeRich(str(c.question, 5000)),
    type,
    choices,
    correctChoice,
    media: normalizeMedia(c.media),
    answer: sanitizeRich(str(c.answer, 5000)),
    answerImage: normalizeImageUrl(c.answerImage),
    timeLimit: normalizeTimeLimit(c.timeLimit),
    dailyDouble: c.dailyDouble === true,
  };
}

function defaultRoundName(i) {
  return i === 0 ? 'Round 1' : i === 1 ? 'Double round' : 'Round ' + (i + 1);
}

function normalizeRound(r, i, usedIds) {
  r = r && typeof r === 'object' ? r : {};
  let id = typeof r.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(r.id) && !usedIds.has(r.id) ? r.id : rid('r');
  usedIds.add(id);
  const name = str(r.name, 60).trim() || defaultRoundName(i);
  const pointStep = intIn(r.pointStep, 1, 100000, i === 0 ? 100 : 200);
  let cats = Array.isArray(r.categories) ? r.categories.slice(0, MAX_COLS) : [];
  if (cats.length === 0) cats = [{}];
  let rows = 0;
  for (const cat of cats) {
    const n = cat && Array.isArray(cat.cards) ? cat.cards.length : 0;
    rows = Math.max(rows, n);
  }
  rows = Math.min(MAX_ROWS, Math.max(1, rows));
  const categories = cats.map((cat) => {
    cat = cat && typeof cat === 'object' ? cat : {};
    let cid = typeof cat.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(cat.id) && !usedIds.has(cat.id) ? cat.id : rid('g');
    usedIds.add(cid);
    const src = Array.isArray(cat.cards) ? cat.cards.slice(0, rows) : [];
    const cards = [];
    for (let k = 0; k < rows; k++) cards.push(normalizeCard(src[k], usedIds));
    return { id: cid, name: str(cat.name, 80).trim(), cards };
  });
  return { id, name, pointStep, categories };
}

function normalizeFinal(f) {
  if (!f || typeof f !== 'object') return null;
  return {
    category: str(f.category, 80).trim(),
    question: sanitizeRich(str(f.question, 5000)),
    media: normalizeMedia(f.media),
    answer: sanitizeRich(str(f.answer, 5000)),
    answerImage: normalizeImageUrl(f.answerImage),
    timeLimit: normalizeTimeLimit(f.timeLimit),
  };
}

function normalizeGame(g, opts = {}) {
  g = g && typeof g === 'object' ? g : {};
  const usedIds = new Set();
  const nowIso = new Date().toISOString();
  let rounds = Array.isArray(g.rounds) ? g.rounds.slice(0, MAX_ROUNDS) : [];
  if (rounds.length === 0) rounds = [blankRoundSpec(0)];
  const background = normalizeImageUrl(g.background);
  return {
    id: isValidId(g.id) ? g.id : (opts.id || newGameId(g.title)),
    title: str(g.title, 120).trim() || 'Untitled game',
    theme: THEMES.includes(g.theme) ? g.theme : 'default',
    background,
    createdAt: typeof g.createdAt === 'string' && !isNaN(Date.parse(g.createdAt)) ? g.createdAt : nowIso,
    updatedAt: typeof g.updatedAt === 'string' && !isNaN(Date.parse(g.updatedAt)) ? g.updatedAt : nowIso,
    rounds: rounds.map((r, i) => normalizeRound(r, i, usedIds)),
    final: normalizeFinal(g.final),
  };
}

function blankRoundSpec(i, cols = 5, rows = 5) {
  return {
    name: defaultRoundName(i),
    pointStep: i === 0 ? 100 : 200,
    categories: Array.from({ length: cols }, () => ({ name: '', cards: Array.from({ length: rows }, () => ({})) })),
  };
}

function slugify(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function newGameId(title) {
  const base = slugify(title) || 'game';
  return base + '-' + crypto.randomBytes(3).toString('hex');
}

function createBlankGame(title) {
  const t = (typeof title === 'string' && title.trim()) ? title.trim().slice(0, 120) : 'Untitled game';
  return normalizeGame({
    id: newGameId(t), title: t, theme: 'default', background: null,
    rounds: [blankRoundSpec(0), blankRoundSpec(1)], final: null,
  });
}

// Card counts etc. for the games list (GET /api/games).
function gameSummary(g) {
  let cardCount = 0, filled = 0;
  for (const r of g.rounds) for (const c of r.categories) for (const k of c.cards) { cardCount++; if (!isCardEmpty(k)) filled++; }
  return {
    id: g.id, title: g.title, theme: g.theme, background: g.background,
    createdAt: g.createdAt, updatedAt: g.updatedAt,
    roundCount: g.rounds.length, cardCount, filledCount: filled, hasFinal: !!g.final,
  };
}

function sortSummaries(list) {
  return list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

// Parse stored game JSON (a file or a Redis value) into a repaired game whose id is `id`.
function parseStoredGame(raw, id) {
  let parsed;
  try { parsed = JSON.parse(String(raw).replace(/^﻿/, '')); } catch { throw new StoreError(500, 'Game file is damaged'); }
  const game = normalizeGame(parsed, { id });
  game.id = id; // the file name / key wins
  return game;
}

// The pure steps behind create / update / duplicate, shared by the file store and the Redis store.
// `exists(id)` tells whether an id is taken (sync or async callers wrap it).
function prepareCreate(partial) {
  const blank = createBlankGame(partial && partial.title);
  let g = blank;
  if (partial && Array.isArray(partial.rounds)) g = normalizeGame(Object.assign({}, partial, { id: blank.id }));
  g.id = blank.id;
  g.createdAt = g.updatedAt = new Date().toISOString();
  return g;
}
function prepareSave(game, { id, keepUpdatedAt = false } = {}) {
  const targetId = id || (game && game.id);
  if (!isValidId(targetId)) throw new StoreError(400, 'Invalid game id');
  const g = normalizeGame(Object.assign({}, game, { id: targetId }));
  g.id = targetId;
  if (!keepUpdatedAt) g.updatedAt = new Date().toISOString();
  return g;
}
function prepareDuplicate(src) {
  const copy = JSON.parse(JSON.stringify(src));
  copy.title = (src.title + ' (copy)').slice(0, 120);
  copy.id = newGameId(copy.title);
  copy.createdAt = copy.updatedAt = new Date().toISOString();
  return copy;
}

class StoreError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function createStore(dataDir) {
  const gamesDir = path.join(dataDir, 'games');
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(gamesDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  const fileFor = (id) => {
    if (!isValidId(id)) throw new StoreError(400, 'Invalid game id');
    return path.join(gamesDir, id + '.json');
  };

  function writeAtomic(file, data) {
    const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, data);
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      // Windows can briefly refuse rename over a file that is open elsewhere: retry once.
      try { fs.renameSync(tmp, file); } catch (e2) { try { fs.unlinkSync(tmp); } catch {} throw e2; }
    }
  }

  function exists(id) {
    return isValidId(id) && fs.existsSync(fileFor(id));
  }

  function get(id) {
    const file = fileFor(id);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') throw new StoreError(404, 'Game not found');
      throw e;
    }
    return parseStoredGame(raw, id);
  }

  function list() {
    const out = [];
    for (const name of fs.readdirSync(gamesDir)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isValidId(id)) continue;
      try { out.push(gameSummary(get(id))); } catch { /* skip unreadable files */ }
    }
    return sortSummaries(out);
  }

  function save(game, opts = {}) {
    const g = prepareSave(game, opts);
    writeAtomic(fileFor(g.id), JSON.stringify(g, null, 2));
    return g;
  }

  function create(partial) {
    const g = prepareCreate(partial);
    while (exists(g.id)) g.id = newGameId(g.title);
    return save(g);
  }

  function update(id, game) {
    const old = get(id); // 404 if missing
    const g = Object.assign({}, game, { id, createdAt: old.createdAt });
    return save(g, { id });
  }

  function remove(id) {
    const file = fileFor(id);
    try { fs.unlinkSync(file); } catch (e) {
      if (e.code === 'ENOENT') throw new StoreError(404, 'Game not found');
      throw e;
    }
    return true;
  }

  function duplicate(id) {
    const copy = prepareDuplicate(get(id));
    while (exists(copy.id)) copy.id = newGameId(copy.title);
    return save(copy);
  }

  return { dataDir, gamesDir, uploadsDir, list, get, save, create, update, remove, duplicate, exists };
}

module.exports = {
  createStore, normalizeGame, normalizeCard, normalizeMedia, createBlankGame, isValidId, isCardEmpty,
  youtubeId, isUploadUrl, StoreError, THEMES, TIME_LIMITS, DEFAULT_TIME_LIMIT, MAX_COLS, MAX_ROWS,
  gameSummary, sortSummaries, parseStoredGame, prepareCreate, prepareSave, prepareDuplicate, newGameId,
};

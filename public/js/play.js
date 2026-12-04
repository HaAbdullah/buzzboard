import {
  subscribe, playerEventsUrl, playerAction, loadPlayer, clearPlayer,
  escapeHtml, renderRich, sanitizeRich, teamAvatarHtml, formatPoints, formatClock,
  timerRemainingMs, timerFraction, sfx, toast, confirmDialog, applyTheme,
} from '/js/common.js';

const $ = (id) => document.getElementById(id);
const main = $('main');
const m = location.pathname.match(/^\/play\/([^/]+)/);
const code = m ? decodeURIComponent(m[1]) : '';
const creds = code ? loadPlayer(code) : null;
if (!creds || !creds.playerId || !creds.token) {
  location.replace('/join' + (code ? '?code=' + encodeURIComponent(code) : ''));
}

let S = null;          // latest state
let prev = null;       // previous state (for sounds)
let screenKey = '';
let wagerText = '';    // wager pad input (kept across state updates)
let answerDraft = '';
let sub = null;
let dead = false;

const num = (n) => formatPoints(Number(n) || 0);
const teamById = (id) => (S && S.teams || []).find((t) => t.id === id) || null;
const teamName = (id) => { const t = teamById(id); return t ? escapeHtml(t.name) : 'Another team'; };

// ---------------------------------------------------------------- actions
// Hosted (blob mode): playerAction() already retries "reconnecting" answers for ~6 s; if the game is still
// moving between server instances after that, say so and stay on this screen (never a dead end).
const blip = (e) => e && e.status === 503 && e.data && e.data.retry === true;
async function act(action, quiet) {
  try { return await playerAction(code, creds, action); }
  catch (e) {
    if (e.status === 403) return gone('unknown-player');
    if (blip(e)) { if (!quiet) toast('Reconnecting to the game. Try again in a moment.', { kind: 'info' }); return null; }
    if (!quiet) toast(e.message || 'Something went wrong', { kind: 'error' });
    return null;
  }
}

// reason comes from the server's fatal event (PROTOCOL.md section 5):
// 'removed' | 'unknown-player' | 'expired' | 'not-found' | anything else.
const GONE = {
  removed: { msg: 'Your team was removed from this game.', keepCode: true },
  'unknown-player': { msg: 'Your team is no longer in this game.', keepCode: true },
  expired: { msg: 'This game has ended.', keepCode: false },
  'not-found': { msg: 'This game has ended or the code is no longer valid.', keepCode: false },
};
function gone(reason) {
  if (dead) return;
  dead = true;
  if (sub) sub.close();
  // Sessions live in server memory only, so none of these can recover: the saved team is no use any more.
  clearPlayer(code);
  const g = GONE[reason] || GONE['not-found'];
  // When the game itself is still running, keep the code so "Join again" does not make them retype it.
  const href = g.keepCode && code ? '/join?code=' + encodeURIComponent(code) : '/join';
  const el = document.createElement('div');
  el.className = 'fatal';
  el.innerHTML = `<div class="emoji" style="font-size:3rem">:(</div><h2>${escapeHtml(g.msg)}</h2><p class="muted">${g.keepCode ? 'You can join again as a new team.' : 'You can join again with a code.'}</p><a class="btn btn-primary btn-lg" href="${escapeHtml(href)}">Join again</a>`;
  document.body.appendChild(el);
}

// ---------------------------------------------------------------- screens
function head(emoji, title, sub) {
  return `${emoji ? `<div class="emoji" aria-hidden="true">${emoji}</div>` : ''}<h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}`;
}

function timerHtml() { return '<div class="card-timer"><div class="timer-bar" data-timer-bar></div><div class="timer-text" data-timer-text></div></div>'; }

function resultLine(r) {
  if (!r) return '';
  const pos = r.correct;
  return `<div class="big-num ${pos ? 'pos' : 'neg'}">${pos ? '+' : ''}${num(r.delta)}</div>`;
}

function answerBlock(c) {
  if (!c || !c.revealed) return '';
  let a = c.answer ? sanitizeRich(c.answer) : '';
  if (c.type === 'choice' && Array.isArray(c.choices) && c.correctChoice != null && c.choices[c.correctChoice] != null) {
    a = escapeHtml(c.choices[c.correctChoice]);
  }
  const img = c.answerImage ? `<img alt="" src="${escapeHtml(c.answerImage)}">` : '';
  if (!a && !img) return '';
  return `<div class="answer-reveal"><div class="small muted" style="font-size:.8rem;font-weight:700">The answer</div>${a}${img}</div>`;
}

function questionBlock(c) {
  return c && c.question ? `<div class="q-text">${sanitizeRich(c.question)}</div>` : '';
}

// Multiple-choice options (A-D) so teams can read them on their phone.
function choicesBlock(c) {
  if (!c || c.type !== 'choice' || !Array.isArray(c.choices) || !c.choices.length) return '';
  return `<ol class="choice-list">${c.choices.map((ch, i) => `<li><b>${'ABCD'[i] || i + 1}</b><span>${escapeHtml(ch)}</span></li>`).join('')}</ol>`;
}

function wagerRangeText(lo, hi, current) {
  return 'Wager between ' + num(lo) + ' and ' + num(hi) + (current != null ? ' - locked in at ' + num(current) + ', you can change it' : '');
}

function wagerPad(kind, lo, hi, current) {
  return `<div class="wager-display" data-wager-display>${escapeHtml(wagerText || '0')}</div>
    <div class="wager-range" data-wager-range>${escapeHtml(wagerRangeText(lo, hi, current))}</div>
    <div class="quick">
      <button class="btn btn-sm" type="button" data-quick="min">Min</button>
      <button class="btn btn-sm" type="button" data-quick="half">Half</button>
      <button class="btn btn-sm" type="button" data-quick="max">Max</button>
    </div>
    <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => `<button class="btn" type="button" data-digit="${d}">${d}</button>`).join('')}
      <button class="btn" type="button" data-back aria-label="Delete">Del</button>
      <button class="btn" type="button" data-digit="0">0</button>
      <button class="btn btn-success" type="button" data-submit-wager>${current != null ? 'Update' : 'Lock in'}</button>
    </div>`;
}

/** Returns { key, html } for the current state. Same key = keep the DOM and just patch it. */
function pick(s) {
  const me = s.me;
  const c = s.card;
  const f = s.final;
  const myId = me.id;

  if (s.phase === 'lobby' || s.phase === 'intro') {
    return { key: 'lobby', html: head('&#127881;', "You're in!", 'Watch the big screen. The game will start soon.') };
  }
  if (s.phase === 'results') {
    const row = (s.leaderboard || []).find((l) => l.teamId === myId);
    const rank = row ? row.rank : null;
    const medal = rank === 1 ? '&#127942;' : rank === 2 ? '&#129352;' : rank === 3 ? '&#129353;' : '&#127881;';
    const ord = rank ? rank + (['th', 'st', 'nd', 'rd'][(rank % 100 > 10 && rank % 100 < 14) ? 0 : (rank % 10 < 4 ? rank % 10 : 0)]) : '';
    return { key: 'results:' + rank, html: `<div class="rank-medal" aria-hidden="true">${medal}</div><h1>${rank === 1 ? 'You won!' : rank ? 'You finished ' + ord : 'That is a wrap!'}</h1><p>Final score</p><div class="big-num points">${num(me.score)}</div><p>Thanks for playing.</p>` };
  }
  if (s.phase === 'final' && f) {
    const fm = me.final;
    const st = f.stage;
    if (st === 'category') return { key: 'f-cat', html: head('&#127775;', 'Final round', 'The category is <b class="tag-you">' + escapeHtml(f.category || '') + '</b>. Get ready to wager.') };
    if (!fm || !fm.participant) return { key: 'f-out:' + st, html: head('&#128564;', 'Sitting this one out', 'You joined after the final round started. Watch the big screen.') };
    if (st === 'wager') {
      if (fm.canWager) return { key: 'f-wager', html: `<h2>Final round wager</h2><p>Category: <b class="tag-you">${escapeHtml(f.category || '')}</b></p>${wagerPad('final', fm.wagerMin, fm.wagerMax, fm.wager)}`, pad: { min: fm.wagerMin, max: fm.wagerMax, kind: 'final' } };
      return { key: 'f-wait-w', html: head('&#9203;', 'Wager locked in', fm.wager != null ? 'You wagered ' + num(fm.wager) + '. Waiting for the others.' : 'Waiting for the host.') };
    }
    if (st === 'question') {
      if (fm.canAnswer) return { key: 'f-answer', html: `<h2>Final question</h2>${questionBlock(f)}${timerHtml()}<textarea class="input answer-box" id="final-ans" rows="2" maxlength="200" placeholder="Type your answer (optional)" enterkeyhint="send"></textarea><button class="btn btn-primary btn-lg btn-block" type="button" data-submit-ans>${fm.answer ? 'Update answer' : 'Submit answer'}</button><div class="small muted" data-ans-status>${fm.answer ? 'Answer sent' : ''}</div>`, timer: f.timer };
      return { key: 'f-wait-a', html: `${head('&#129300;', 'Time to answer', 'Say your answer to the host.')}${timerHtml()}`, timer: f.timer };
    }
    if (st === 'judging' || st === 'results') {
      const r = fm.result;
      const body = r
        ? `<div class="emoji" aria-hidden="true">${r.correct ? '&#9989;' : '&#10060;'}</div><h1>${r.correct ? 'Correct!' : 'Not this time'}</h1>${resultLine(r)}`
        : head('&#128064;', 'Judging', 'The host is checking answers. Your turn is coming.');
      return { key: 'f-judge:' + (r ? r.correct : 'x') + ':' + (f.revealed ? 1 : 0), html: body + (f.revealed && f.answer ? `<div class="answer-reveal"><div class="small muted" style="font-size:.8rem;font-weight:700">The answer</div>${sanitizeRich(f.answer)}</div>` : '') };
    }
  }
  if (s.phase === 'card' && c) {
    const st = c.stage;
    const res = me.cardResult;
    if (c.dailyDouble) {
      const isMe = me.isDailyDoubleTeam;
      if (st === 'wager') {
        if (me.canWager) return { key: 'dd-wager', html: `<div class="badge badge-dd" style="align-self:center">Daily double</div><h2>Place your wager</h2><p>${escapeHtml(c.categoryName || '')}</p>${wagerPad('dd', me.wagerMin, me.wagerMax, me.wager)}`, pad: { min: me.wagerMin, max: me.wagerMax, kind: 'dd' } };
        if (isMe) return { key: 'dd-wait', html: head('&#9203;', 'Wager locked in', me.wager != null ? 'You wagered ' + num(me.wager) + '. Waiting for the host.' : 'Waiting for the host.') };
        return { key: 'dd-other:' + c.ddTeamId, html: head('&#127922;', 'Daily double!', teamName(c.ddTeamId) + ' is placing a wager.') };
      }
      if (st === 'question') {
        return isMe
          ? { key: 'dd-me', html: `${head('&#127919;', "You're up!", 'Answer out loud. No buzzing needed.')}${questionBlock(c)}${timerHtml()}`, timer: c.timer }
          : { key: 'dd-q-other:' + c.ddTeamId, html: `${head('&#127922;', 'Daily double', teamName(c.ddTeamId) + ' is answering.')}${timerHtml()}`, timer: c.timer };
      }
      if (st === 'closed') return { key: 'dd-closed:' + c.closedReason + ':' + isMe, html: isMe ? `${head('&#128546;', c.closedReason === 'wrong' ? 'Not quite' : "Time's up", '')}${resultLine(res)}` : head('&#8987;', c.closedReason === 'wrong' ? 'Missed it' : "Time's up", 'Watch the big screen.') };
      if (st === 'revealed') return { key: 'dd-rev:' + (res ? res.correct : 'x') + ':' + c.answer, html: `${isMe && res ? `<h1>${res.correct ? 'Correct!' : 'Not this time'}</h1>${resultLine(res)}` : head('&#128161;', 'Answer revealed', '')}${answerBlock(c)}` };
    }
    // regular card
    if (st === 'revealed') {
      const won = c.activeTeamId === myId;
      return { key: 'rev:' + c.id + ':' + won + ':' + (res ? res.delta : 'x') + ':' + c.answer, html: `${won ? `<h1>Correct!</h1>${resultLine(res)}<p class="tag-you">You pick next</p>` : head('&#128161;', 'Answer revealed', c.activeTeamId ? teamName(c.activeTeamId) + ' got it.' : '')}${answerBlock(c)}` };
    }
    if (st === 'closed') {
      const why = c.closedReason === 'allwrong' ? 'Everyone missed it' : "Time's up";
      return { key: 'closed:' + c.closedReason + ':' + me.lockedOut, html: `${head('&#8987;', why, 'Waiting for the host to show the answer.')}${me.lockedOut && res ? resultLine(res) : ''}` };
    }
    if (st === 'answering') {
      if (me.isActive) return { key: 'active', html: `<div class="emoji" aria-hidden="true">&#127908;</div><h1>You're up!</h1><p>Answer out loud now.</p>${questionBlock(c)}`, win: true };
      return { key: 'other:' + c.activeTeamId, html: `${head('&#129763;', teamName(c.activeTeamId) + ' buzzed in', 'They are answering now.')}${timerHtml()}`, timer: c.timer };
    }
    if (st === 'question') {
      if (s.mode === 'manual') return { key: 'manual-q:' + c.id + ':' + me.lockedOut, html: `${head('&#129300;', me.lockedOut ? 'Not this time' : 'Question open', me.lockedOut ? 'Other teams can still answer.' : 'Tell the host your answer.')}${questionBlock(c)}${choicesBlock(c)}${timerHtml()}`, timer: c.timer };
      if (me.lockedOut) return { key: 'locked', html: `${head('&#128274;', 'Locked out', 'Not this time. Other teams can still buzz.')}${res ? resultLine(res) : ''}${timerHtml()}`, timer: c.timer };
      return { key: 'buzz:' + c.id + ':' + (me.canBuzz ? 1 : 0), html: `${timerHtml()}${choicesBlock(c)}<div class="buzz-area"><button class="btn btn-buzz ${me.canBuzz ? '' : 'is-locked'} ${c.type === 'choice' ? 'is-compact' : ''}" type="button" id="buzz" ${me.canBuzz ? '' : 'disabled'}>${me.canBuzz ? 'BUZZ' : 'Wait'}</button></div>`, timer: c.timer, buzz: true };
    }
  }
  // board (or anything unexpected)
  if (me.isPicker) return { key: 'board-pick', html: `${head('&#128073;', 'Your pick!', 'Choose the next question on the big screen.')}` };
  const p = teamById(s.pickerId);
  return { key: 'board:' + s.pickerId, html: head('&#128250;', 'Eyes on the big screen', p ? teamName(p.id) + ' picks next.' : 'Waiting for the next question.') };
}

// ---------------------------------------------------------------- render
let curTimer = null;
function render(s) {
  S = s;
  if (!s.me) return gone('removed');
  const me = s.me;
  if (s.game) { try { applyTheme(s.game); } catch {} }

  // footer
  $('foot-avatar').innerHTML = teamAvatarHtml({ name: me.name, avatarUrl: me.avatarUrl }, 40);
  $('foot-name').textContent = me.name;
  const sc = $('foot-score');
  const newScore = num(me.score);
  if (sc.textContent !== newScore) { sc.textContent = newScore; sc.classList.remove('bump'); void sc.offsetWidth; sc.classList.add('bump'); }

  const p = pick(s);
  if (p.key !== screenKey) {
    screenKey = p.key;
    const wrap = document.createElement('div');
    wrap.className = 'screen' + (p.buzz ? '' : '');
    wrap.innerHTML = p.html;
    if (p.win) wrap.classList.add('is-win');
    main.replaceChildren(wrap);
    if (p.pad) {
      const cur = p.pad.kind === 'dd' ? me.wager : (me.final && me.final.wager);
      wagerText = cur != null ? String(cur) : '';
      updateWagerDisplay();
    }
    const ta = $('final-ans');
    if (ta) { ta.value = answerDraft || (me.final && me.final.answer) || ''; ta.addEventListener('input', () => { answerDraft = ta.value; }); }
    if (p.win) { try { navigator.vibrate && navigator.vibrate([30, 40, 30]); } catch {} }
    const area = main.querySelector('.buzz-area'); if (area && p.win) area.classList.add('is-win');
  } else if (p.pad) {
    // Same wager screen: keep what is being typed, but refresh the range (score may have changed)
    // and show that the wager is locked in.
    const cur = p.pad.kind === 'dd' ? me.wager : (me.final && me.final.wager);
    const rg = main.querySelector('[data-wager-range]');
    const txt = wagerRangeText(p.pad.min, p.pad.max, cur);
    if (rg && rg.textContent !== txt) rg.textContent = txt;
    const btn = main.querySelector('[data-submit-wager]');
    const label = cur != null ? 'Update' : 'Lock in';
    if (btn && btn.textContent !== label) btn.textContent = label;
    updateWagerDisplay();
  }
  // Host added time to a card that had run out: tell the teams that can still buzz.
  if (prev && prev.card && s.card && prev.card.id === s.card.id && prev.card.stage === 'closed' && prev.card.closedReason === 'timeup'
      && s.card.stage === 'question' && me.canBuzz) {
    toast('Time added - buzz now', { kind: 'info', ms: 2500 });
  }
  curTimer = p.timer ? (s.card && s.card.timer ? s.card.timer : (s.final && s.final.timer)) : null;
  tickTimer();
  sounds(prev, s);
  prev = s;
}

function tickTimer() {
  const bar = main.querySelector('[data-timer-bar]');
  const txt = main.querySelector('[data-timer-text]');
  if (!bar || !curTimer) return;
  const ms = timerRemainingMs(curTimer);
  const f = timerFraction(curTimer);
  bar.style.setProperty('--fraction', String(f));
  bar.classList.toggle('is-low', ms != null && ms < 10000);
  if (txt) txt.textContent = curTimer.unlimited ? '' : (curTimer.paused || curTimer.hostPaused ? 'Paused ' : '') + formatClock(ms);
}
setInterval(tickTimer, 200);

// ---------------------------------------------------------------- sounds
function sounds(a, b) {
  if (!a) return;
  const ac = a.card, bc = b.card;
  try {
    if (bc && ac && ac.id === bc.id) {
      if (bc.stage === 'answering' && ac.stage !== 'answering' && !(b.me && b.me.isActive)) sfx.buzz();
      const r = b.me && b.me.cardResult, o = a.me && a.me.cardResult;
      if (r && (!o || o.delta !== r.delta)) (r.correct ? sfx.correct() : sfx.wrong());
      if (bc.closedReason === 'timeup' && ac.closedReason !== 'timeup') sfx.timeup();
      if (bc.revealed && !ac.revealed) sfx.reveal();
    }
    const fr = b.me && b.me.final && b.me.final.result, fo = a.me && a.me.final && a.me.final.result;
    if (fr && !fo) (fr.correct ? sfx.correct() : sfx.wrong());
    if (b.phase === 'results' && a.phase !== 'results') sfx.fanfare();
  } catch {}
}

// ---------------------------------------------------------------- wagers
function range() {
  const me = S && S.me; if (!me) return [0, 0];
  if (S.phase === 'final') return [me.final ? me.final.wagerMin : 0, me.final ? me.final.wagerMax : 0];
  return [me.wagerMin || 0, me.wagerMax || 0];
}
function updateWagerDisplay() {
  const d = main.querySelector('[data-wager-display]');
  if (!d) return;
  const [lo, hi] = range();
  d.textContent = wagerText === '' ? '0' : String(Number(wagerText));
  const v = Number(wagerText || 0);
  d.classList.toggle('is-bad', wagerText !== '' && (v < lo || v > hi));
}
function setWagerValue(v) { wagerText = String(Math.max(0, Math.round(v))); updateWagerDisplay(); }

main.addEventListener('click', async (ev) => {
  const t = ev.target.closest('button');
  if (!t) return;
  if (t.dataset.digit !== undefined) {
    if (wagerText.length < 8) wagerText = (wagerText === '0' ? '' : wagerText) + t.dataset.digit;
    updateWagerDisplay();
  } else if (t.hasAttribute('data-back')) {
    wagerText = wagerText.slice(0, -1); updateWagerDisplay();
  } else if (t.dataset.quick) {
    const [lo, hi] = range();
    setWagerValue(t.dataset.quick === 'min' ? lo : t.dataset.quick === 'max' ? hi : Math.min(hi, Math.max(lo, Math.round((lo + hi) / 2))));
  } else if (t.hasAttribute('data-submit-wager')) {
    const [lo, hi] = range();
    const v = Number(wagerText || 0);
    if (!Number.isFinite(v) || v < lo || v > hi) {
      toast(v < lo ? 'Enter at least ' + num(lo) : 'Enter ' + num(hi) + ' or less', { kind: 'error' });
      return;
    }
    t.disabled = true;
    const r = await act({ type: 'wager', amount: v });
    t.disabled = false;
    if (r) { toast('Wager locked in: ' + num(v), { kind: 'success' }); try { sfx.tick(); } catch {} }
  } else if (t.hasAttribute('data-submit-ans')) {
    const ta = $('final-ans');
    const text = ta ? ta.value.trim() : '';
    t.disabled = true;
    const r = await act({ type: 'finalAnswer', text });
    t.disabled = false;
    const st = main.querySelector('[data-ans-status]');
    if (r && st) st.textContent = 'Answer sent. You can still change it.';
  }
});

// ---------------------------------------------------------------- buzz (pointerdown = lowest latency)
let buzzing = false;
main.addEventListener('pointerdown', async (ev) => {
  const b = ev.target.closest('#buzz');
  if (!b || b.disabled || buzzing) return;
  ev.preventDefault();
  buzzing = true;
  b.classList.add('is-pressed');
  try { navigator.vibrate && navigator.vibrate(40); } catch {}
  try { sfx.buzz(); } catch {}
  // Name the question this press is for: a press that arrives late never counts on another one.
  const card = S && S.card;
  const action = { type: 'buzz' };
  if (card) { action.cardId = card.id; action.buzzSeq = card.buzzSeq; }
  try { await playerAction(code, creds, action); } // { first: false, teamAnswering: true }: a teammate was first, fine
  catch (e) {
    if (e.status === 403) gone('unknown-player');
    else if (blip(e)) toast('Reconnecting to the game. Buzz again in a moment.', { kind: 'info', ms: 2200 });
    else if (e.status === 409 && e.message === 'That question has closed') toast(e.message, { kind: 'info', ms: 2200 });
    else if (e.message) toast(e.message, { kind: 'error', ms: 2200 });
  }
  b.classList.remove('is-pressed');
  setTimeout(() => { buzzing = false; }, 250);
});
document.addEventListener('pointerup', () => { const b = document.getElementById('buzz'); if (b) b.classList.remove('is-pressed'); });

// ---------------------------------------------------------------- footer buttons
function syncMute() { const b = $('mute-btn'); b.textContent = sfx.muted ? 'Muted' : 'Sound'; b.setAttribute('aria-label', sfx.muted ? 'Sound off' : 'Sound on'); }
$('mute-btn').addEventListener('click', () => { sfx.toggleMute(); syncMute(); });
syncMute();
$('leave-btn').addEventListener('click', async () => {
  const ok = await confirmDialog('Leave this game? You can rejoin with the code, but you will start as a new team.', { title: 'Leave game', okLabel: 'Leave', danger: true });
  if (!ok) return;
  clearPlayer(code);
  location.href = '/join';
});

// ---------------------------------------------------------------- wake lock
let lock = null;
async function wake() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible' && !lock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; }); } } catch { lock = null; }
}
document.addEventListener('visibilitychange', wake);
document.addEventListener('pointerdown', wake, { once: true });
wake();

// ---------------------------------------------------------------- connect
if (creds && creds.playerId) {
  const banner = $('banner');
  main.innerHTML = '<div class="screen"><div class="spinner" style="margin:auto"></div></div>';
  sub = subscribe(playerEventsUrl(code, creds.playerId, creds.token, creds.gid), render, (status, info) => {
    banner.classList.toggle('is-on', status === 'reconnecting');
    if (status === 'fatal') {
      const st = info && info.status;
      gone((info && info.reason) || (st === 403 ? 'unknown-player' : st === 410 ? 'expired' : 'not-found'));
    }
  });
}

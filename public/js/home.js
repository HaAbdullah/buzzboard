import { api, authStatus, serverInfo, wordmarkHtml, markSvg, escapeHtml, toast, confirmDialog } from '/js/common.js';

const $ = (id) => document.getElementById(id);
$('brand').innerHTML = wordmarkHtml({ size: 28 });

function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

function when(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const diff = Date.now() - d.getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + ' min ago';
  if (mins < 60 * 24) return plural(Math.round(mins / 60), 'hour', 'hours') + ' ago';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}

function gameCard(g, i) {
  const id = encodeURIComponent(g.id);
  const filled = Number(g.filledCount) || 0;
  const total = Number(g.cardCount) || 0;
  return `<article class="card game-card" style="--i:${i}" data-id="${escapeHtml(g.id)}" data-title="${escapeHtml(g.title)}">
    <div class="row gap-2"><span class="theme-tag ${g.theme === 'winter' ? 'winter' : ''}" title="${g.theme === 'winter' ? 'Winter theme' : 'Night stage theme'}"></span><h3 class="grow">${escapeHtml(g.title)}</h3></div>
    <div class="game-meta">
      <span class="badge">${plural(Number(g.roundCount) || 0, 'round', 'rounds')}</span>
      <span class="badge">${filled} of ${plural(total, 'card', 'cards')} filled</span>
      ${g.hasFinal ? '<span class="badge">Final round</span>' : ''}
      <span>Edited ${escapeHtml(when(g.updatedAt))}</span>
    </div>
    <div class="game-actions">
      <a class="btn btn-primary btn-play" href="/host/${id}">Play</a>
      <a class="btn btn-sm" href="/creator/${id}">Edit</a>
      <a class="btn btn-sm" href="/print/${id}">Print answers</a>
    </div>
    <div class="game-more">
      <button type="button" data-act="dup">Duplicate</button>
      <button type="button" class="danger" data-act="del">Delete</button>
    </div>
  </article>`;
}

function emptyState() {
  return `<div class="empty">${markSvg()}<h3>No games yet</h3><p>Make your first board and it will show up here.</p>
    <button class="btn btn-primary btn-lg" type="button" data-act="new">Create your first game</button></div>`;
}

async function load() {
  try {
    const games = await api('/api/games');
    const list = Array.isArray(games) ? games : [];
    $('games-count').textContent = list.length ? plural(list.length, 'game', 'games') : '';
    $('games').innerHTML = list.length ? list.map(gameCard).join('') : emptyState();
  } catch (e) {
    $('games').innerHTML = `<div class="empty"><h3>Could not load your games</h3><p>${escapeHtml(e.message || 'Check that the server is running.')}</p><button class="btn" type="button" data-act="retry">Try again</button></div>`;
  }
}

let busy = false;
async function createGame() {
  if (busy) return;
  busy = true;
  try {
    const g = await api('/api/games', { method: 'POST', body: {} });
    location.href = '/creator/' + encodeURIComponent(g.id);
  } catch (e) {
    toast(e.message || 'Could not create the game', { kind: 'error' });
    busy = false;
  }
}

$('new-game').addEventListener('click', createGame);
$('games').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  if (act === 'new') return createGame();
  if (act === 'retry') return load();
  if (act === 'reload') return location.reload();
  const card = btn.closest('.game-card');
  if (!card) return;
  const id = card.dataset.id;
  if (act === 'dup') {
    btn.disabled = true;
    try {
      await api('/api/games/' + encodeURIComponent(id) + '/duplicate', { method: 'POST', body: {} });
      toast('Game duplicated', { kind: 'success' });
      await load();
    } catch (e) { toast(e.message, { kind: 'error' }); btn.disabled = false; }
  } else if (act === 'del') {
    const ok = await confirmDialog('Delete "' + card.dataset.title + '"? This cannot be undone.', { title: 'Delete game', okLabel: 'Delete', danger: true });
    if (!ok) return;
    try {
      await api('/api/games/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('Game deleted', { kind: 'success' });
      await load();
    } catch (e) { toast(e.message, { kind: 'error' }); }
  }
});

serverInfo().then((info) => {
  if (info && info.hosted) {
    // On the hosted site phones use this same address; show it without the scheme.
    $('lan').innerHTML = 'Phones join at <strong>' + escapeHtml(location.host) + '/join</strong>';
    return;
  }
  // preferredUrl falls back to localhost when there is no network - phones cannot use that.
  const url = (info && Array.isArray(info.lanUrls) && info.lanUrls[0]) || '';
  if (url) $('lan').innerHTML = 'Phones join at <strong>' + escapeHtml(url.replace(/\/$/, '')) + '/join</strong>';
  else if (info) $('lan').textContent = 'Connect to Wi-Fi or a hotspot so phones can join.';
});

$('sign-out').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST', body: {}, authRedirect: false }); } catch {}
  location.reload();
});

// Hosted site: strangers see the hero, "Join a game" and "Host sign in" - never the games list.
// The games list and "New game" start hidden and are only shown once the server says so.
authStatus().then((st) => {
  if (st.hosted === null) {
    // Could not ask the server: offer sign in and a retry, never the host tools.
    $('sign-in').classList.remove('hidden');
    $('games-section').classList.remove('hidden');
    $('games').innerHTML = `<div class="empty"><h3>Could not reach the server</h3><p>${escapeHtml(st.error || '')}</p><button class="btn" type="button" data-act="reload">Try again</button></div>`;
    return;
  }
  if (st.hosted && !st.authed) {
    $('sign-in').classList.remove('hidden');
    return;
  }
  if (st.hosted) $('account').classList.remove('hidden');
  $('new-game').classList.remove('hidden');
  $('games-section').classList.remove('hidden');
  load();
});

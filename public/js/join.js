import { api, loadPlayer, savePlayer, clearPlayer, wordmarkHtml, avatarSvg, escapeHtml, sfx } from '/js/common.js';

const $ = (id) => document.getElementById(id);
$('brand').innerHTML = wordmarkHtml({ size: 26 });

const state = { code: '', title: '', avatar: null, busy: false };
const boxes = [...document.querySelectorAll('.code-box')];
const input = $('code-input');
const stepIds = ['code', 'photo', 'name'];

function show(step) {
  stepIds.forEach((s, i) => {
    $('step-' + s).classList.toggle('is-on', s === step);
    $('steps').children[i].className = stepIds.indexOf(step) === i ? 'on' : (i < stepIds.indexOf(step) ? 'done' : '');
  });
  if (step === 'code') setTimeout(() => input.focus(), 50);
  if (step === 'name') { renderPhoto(); setTimeout(() => $('name-input').focus(), 120); }
  if (step === 'photo') renderPhoto();
}

function renderPhoto() {
  const html = state.avatar
    ? `<img alt="Your team picture" src="${state.avatar}">`
    : `<span class="avatar-svg" style="display:block;width:100%;height:100%">${avatarSvg(($('name-input').value || state.code || 'team'))}</span>`;
  $('photo-now').innerHTML = html;
  $('photo-final').innerHTML = html;
}

function drawBoxes() {
  const v = input.value;
  boxes.forEach((b, i) => {
    const had = b.textContent;
    b.textContent = v[i] || '';
    b.classList.toggle('is-filled', !!v[i] && had !== v[i]);
    b.classList.toggle('is-cur', document.activeElement === input && i === Math.min(v.length, 3));
  });
}

function codeError(msg) {
  $('code-error').textContent = msg || '';
  if (msg) {
    const el = $('code-boxes');
    el.classList.remove('is-bad'); void el.offsetWidth; el.classList.add('is-bad');
    if (navigator.vibrate) try { navigator.vibrate(60); } catch {}
  }
}

// Hosted (blob mode): the server answered "reconnecting" for longer than api() keeps retrying (~6 s). From
// here a wrong code and a host screen that is reconnecting or closed look the same, so say both.
const BLIP_MSG = "Can't find that game right now. Check the code, or ask the host to check their screen, then try again.";
const isBlip = (e) => e && e.status === 503 && e.data && e.data.retry === true;

function hideResume() { const r = $('resume'); r.classList.add('hidden'); r.innerHTML = ''; }

// This phone already has a team in this game: offer to carry on or start over as a new team.
function offerResume(code, name) {
  const r = $('resume');
  r.innerHTML = `<p>You already joined <span class="game-name">${escapeHtml(state.title)}</span> as <b>${escapeHtml(name)}</b>.</p>
    <div class="stack gap-2 mt-2">
      <a class="btn btn-primary btn-lg btn-block" id="resume-go" href="/play/${encodeURIComponent(code)}">Continue as ${escapeHtml(name)}</a>
      <button class="btn btn-block" type="button" id="resume-new">Join as a new team</button>
    </div>`;
  r.classList.remove('hidden');
  $('resume-new').addEventListener('click', () => { hideResume(); goToPhoto(); });
}

function goToPhoto() {
  $('game-name1').textContent = $('game-name2').textContent = state.title;
  sfx.unlock && sfx.unlock();
  show('photo');
}

async function checkCode(code) {
  if (state.busy) return;
  state.busy = true;
  codeError('');
  hideResume();
  // Blob mode can take a few seconds to find the game: show that something is happening.
  const checking = setTimeout(() => { if (state.busy) $('code-error').textContent = 'Checking...'; }, 700);
  try {
    const saved = loadPlayer(code);
    const qs = saved && saved.playerId && saved.token
      ? '?playerId=' + encodeURIComponent(saved.playerId) + '&token=' + encodeURIComponent(saved.token)
        + (saved.gid ? '&gid=' + encodeURIComponent(saved.gid) : '') : '';
    const info = await api('/api/sessions/' + encodeURIComponent(code) + qs);
    clearTimeout(checking); codeError('');
    if (!info || !info.exists) {
      if (saved) clearPlayer(code);
      codeError('We could not find a game with that code. Check the big screen and try again.');
      return;
    }
    if (info.mode === 'manual') { codeError('That game does not use phones. Ask the host to let you in.'); return; }
    state.code = code; state.title = info.title || 'this game';
    if (saved) {
      // The code may belong to a newer game now, or the team may have been removed: only offer what still works.
      if (info.player && info.player.valid) { offerResume(code, info.player.name || saved.name || 'your team'); return; }
      clearPlayer(code);
    }
    goToPhoto();
  } catch (e) {
    clearTimeout(checking);
    codeError(e.status === 0 ? 'Cannot reach the game. Check your Wi-Fi and try again.'
      : isBlip(e) ? BLIP_MSG : (e.message || 'Something went wrong. Try again.'));
  } finally { clearTimeout(checking); state.busy = false; }
}

input.addEventListener('input', () => {
  input.value = input.value.replace(/\D/g, '').slice(0, 4);
  codeError('');
  if (input.value.length < 4) hideResume();
  drawBoxes();
  if (input.value.length === 4) { input.blur(); checkCode(input.value); }
});
input.addEventListener('focus', drawBoxes);
input.addEventListener('blur', drawBoxes);
$('step-code').addEventListener('click', (ev) => { if (!state.busy && !ev.target.closest('#resume')) input.focus(); });

// ---- photo handling: centre-crop to 160x160 JPEG, keep data URL < 60 KB
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That picture could not be opened. Try another one.')); };
    img.src = url;
  });
}
function cropToDataUrl(img) {
  const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const side = Math.min(w, h);
  const sx = (w - side) / 2, sy = (h - side) / 2;
  for (const size of [160, 128, 96]) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    for (const q of [0.8, 0.65, 0.5, 0.35]) {
      const url = c.toDataURL('image/jpeg', q);
      if (url.length < 60000) return url;
    }
  }
  return null;
}
async function onFile(ev) {
  const f = ev.target.files && ev.target.files[0];
  ev.target.value = '';
  if (!f) return;
  try {
    const img = await loadImage(f);
    const url = cropToDataUrl(img);
    if (!url) throw new Error('That picture is too big. Try another one.');
    state.avatar = url;
    show('name');
  } catch (e) {
    const el = document.createElement('p');
    el.textContent = e.message; el.className = 'form-error';
    $('step-photo').insertBefore(el, $('skip-photo'));
    setTimeout(() => el.remove(), 4000);
  }
}
$('file-camera').addEventListener('change', onFile);
$('file-upload').addEventListener('change', onFile);
$('skip-photo').addEventListener('click', () => { state.avatar = null; show('name'); });
document.querySelectorAll('[data-back]').forEach((b) => b.addEventListener('click', () => {
  if (b.dataset.back === 'code') { input.value = ''; drawBoxes(); }
  show(b.dataset.back);
}));
$('name-input').addEventListener('input', () => { if (!state.avatar) renderPhoto(); $('name-error').textContent = ''; });

$('name-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (state.busy) return;
  const name = $('name-input').value.replace(/\s+/g, ' ').trim();
  if (!name) { $('name-error').textContent = 'Please enter a team name.'; return; }
  state.busy = true;
  const btn = $('join-submit'); btn.disabled = true; btn.textContent = 'Joining...';
  try {
    const r = await api('/api/sessions/' + encodeURIComponent(state.code) + '/join', { method: 'POST', body: { name, avatar: state.avatar } });
    savePlayer(state.code, { playerId: r.playerId, token: r.token, name: r.name, gid: r.gid || undefined });
    location.href = '/play/' + state.code;
  } catch (e) {
    $('name-error').textContent = e.status === 404 ? 'That game just ended. Check the code and try again.'
      : isBlip(e) ? BLIP_MSG : (e.message || 'Could not join. Try again.');
    btn.disabled = false; btn.textContent = 'Join the game'; state.busy = false;
  }
});

// ---- start: prefill code from ?code= or /join/1234
(function init() {
  const q = new URLSearchParams(location.search).get('code');
  const m = location.pathname.match(/^\/join\/(\d{4})\/?$/);
  const pre = ((q || (m && m[1]) || '') + '').replace(/\D/g, '').slice(0, 4);
  drawBoxes();
  if (pre.length === 4) { input.value = pre; drawBoxes(); checkCode(pre); }
  else if (pre) { input.value = pre; drawBoxes(); }
})();

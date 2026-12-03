// Host sign in for the hosted site (/login?next=/creator/abc).
// Modes: first run ("Set a host passcode"), sign in, and ?mode=change ("Change passcode").
import { api, authStatus, wordmarkHtml } from '/js/common.js';

const $ = (id) => document.getElementById(id);
$('brand').innerHTML = wordmarkHtml({ size: 30 });

const params = new URLSearchParams(location.search);

// Only same-origin paths: "/x", never "//evil.example" or "/\evil" or "javascript:".
function safeNext(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  if (/[\u0000-\u001f\\]/.test(raw)) return '/';
  try {
    const u = new URL(raw, location.origin);
    if (u.origin !== location.origin || u.pathname.startsWith('/login')) return '/';
    return u.pathname + u.search + u.hash;
  } catch { return '/'; }
}
const next = safeNext(params.get('next'));

let mode = 'login';
function show(el, on) { $(el).classList.toggle('hidden', !on); }

function setMode(m) {
  mode = m;
  const texts = {
    setup: ['Set a host passcode', 'This site is new. Choose the passcode you will use to make and host games. Players never need it.', 'Save passcode'],
    login: ['Host sign in', 'Enter the host passcode to make, edit and host games. Players only need the game code.', 'Sign in'],
    change: ['Change passcode', 'Other signed-in browsers will need the new passcode.', 'Change passcode'],
  }[m];
  $('title').textContent = texts[0];
  $('intro').textContent = texts[1];
  $('submit').textContent = texts[2];
  document.title = texts[0] + ' - Buzzboard';
  show('f-current', m === 'change');
  show('f-confirm', m !== 'login');
  show('pass-hint', m !== 'login');
  $('pass-label').textContent = m === 'change' ? 'New passcode' : 'Host passcode';
  $('pass').autocomplete = m === 'login' ? 'current-password' : 'new-password';
  show('form', true);
  (m === 'change' ? $('current') : $('pass')).focus();
}

function error(msg) { $('error').textContent = msg || ''; }

async function boot() {
  const st = await authStatus();
  if (st.hosted === null) {
    $('title').textContent = 'Could not reach the server';
    $('intro').innerHTML = '';
    $('intro').append(st.error || '', ' ');
    const again = document.createElement('a');
    again.href = location.pathname + location.search;
    again.textContent = 'Try again';
    $('intro').append(again);
    return;
  }
  if (!st.hosted) {
    $('title').textContent = 'No passcode needed';
    $('intro').innerHTML = 'Buzzboard on your own computer is open to everyone on it. <a href="/">Go to my games</a>';
    return;
  }
  if (!st.claimed) return setMode('setup');
  if (params.get('mode') === 'change') {
    if (!st.authed) return setMode('login');
    return setMode('change');
  }
  if (st.authed) { location.replace(next); return; }
  setMode('login');
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  error('');
  const pass = $('pass').value;
  if (mode !== 'login') {
    if ([...pass].length < 8) { error('Use at least 8 characters'); $('pass').focus(); return; }
    if (pass !== $('confirm').value) { error("The two passcodes don't match"); $('confirm').focus(); return; }
  } else if (!pass) { error('Enter the passcode'); $('pass').focus(); return; }
  const btn = $('submit');
  btn.disabled = true;
  try {
    if (mode === 'setup') await api('/api/auth/setup', { method: 'POST', body: { passcode: pass }, authRedirect: false });
    else if (mode === 'login') await api('/api/auth/login', { method: 'POST', body: { passcode: pass }, authRedirect: false });
    else await api('/api/auth/change', { method: 'POST', body: { current: $('current').value, next: pass }, authRedirect: false });
    location.replace(mode === 'change' && !params.get('next') ? '/' : next);
  } catch (err) {
    if (err.status === 409 && mode === 'setup') { setMode('login'); error('A passcode was just set. Sign in with it.'); }
    else error(err.message || 'Something went wrong');
    btn.disabled = false;
  }
});

boot();

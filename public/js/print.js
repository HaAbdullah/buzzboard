import { api, escapeHtml, sanitizeRich, richToText, isCardEmpty } from '/js/common.js';

const id = decodeURIComponent((location.pathname.split('/')[2] || ''));
const sheet = document.getElementById('sheet');
document.getElementById('print-btn').addEventListener('click', () => window.print());

const tl = (s) => (!s ? 'No limit' : s >= 60 && s % 60 === 0 ? (s / 60) + ' min' : s + ' s');
const rich = (h) => sanitizeRich(h || '');

function mediaNote(m) {
  if (!m || !m.url) return '';
  const yt = /youtu\.?be/i.test(m.url);
  const kind = m.kind === 'image' ? 'Image' : m.kind === 'video' ? 'Video' : 'Music';
  return kind + (yt ? ' (YouTube)' : ' (file)');
}
function answerHtml(c) {
  let out = rich(c.answer);
  if (c.type === 'choice' && Array.isArray(c.choices) && c.choices.length) {
    out = (out ? out + '<br>' : '') + '<strong>Correct: ' + escapeHtml(String.fromCharCode(65 + (c.correctChoice || 0))) + '. ' + escapeHtml(c.choices[c.correctChoice] || '') + '</strong>';
  }
  if (c.answerImage) out += (out ? '<br>' : '') + '<em>(answer picture attached)</em>';
  return out || '<em>-</em>';
}
function questionHtml(c) {
  let out = rich(c.question) || '<em>(no text)</em>';
  if (c.type === 'choice' && Array.isArray(c.choices) && c.choices.length) {
    out += '<ol class="choices" type="A">' + c.choices.map((ch, i) => `<li class="${i === c.correctChoice ? 'ok' : ''}">${escapeHtml(ch)}</li>`).join('') + '</ol>';
  }
  return out;
}

function render(g) {
  document.title = (g.title || 'Game') + ' - answer sheet';
  let h = `<h1>${escapeHtml(g.title)}</h1><div class="sub">Answer sheet</div>`;
  (g.rounds || []).forEach((r, ri) => {
    const step = Number(r.pointStep) || 0;
    h += `<h2>${escapeHtml(r.name || 'Round ' + (ri + 1))}</h2>`;
    (r.categories || []).forEach((cat) => {
      h += `<h3>${escapeHtml(cat.name || 'Untitled category')}</h3><table><thead><tr><th>Points</th><th>Question</th><th>Answer</th><th>Time</th><th>Notes</th></tr></thead><tbody>`;
      (cat.cards || []).forEach((c, i) => {
        const pts = (i + 1) * step;
        if (!c || isCardEmpty(c)) { h += `<tr class="empty-row"><td class="pts">${pts}</td><td colspan="4">Empty card</td></tr>`; return; }
        const notes = [c.dailyDouble ? '<span class="dd">DAILY DOUBLE</span>' : '', escapeHtml(mediaNote(c.media))].filter(Boolean).join(' ');
        h += `<tr><td class="pts">${pts}</td><td>${questionHtml(c)}</td><td>${answerHtml(c)}</td><td class="tl">${tl(c.timeLimit)}</td><td class="notes">${notes}</td></tr>`;
      });
      h += '</tbody></table>';
    });
  });
  const f = g.final;
  if (f && (richToText(f.question) || f.media)) {
    h += `<section class="final"><h2>Final round: ${escapeHtml(f.category || 'Final')}</h2><table><thead><tr><th>Question</th><th>Answer</th><th>Time</th><th>Notes</th></tr></thead><tbody><tr><td>${rich(f.question) || '<em>(no text)</em>'}</td><td>${rich(f.answer) || '<em>-</em>'}${f.answerImage ? '<br><em>(answer picture attached)</em>' : ''}</td><td class="tl">${tl(f.timeLimit)}</td><td class="notes">${escapeHtml(mediaNote(f.media))}</td></tr></tbody></table></section>`;
  }
  sheet.innerHTML = h;
}

api('/api/games/' + encodeURIComponent(id)).then(render).catch((e) => {
  sheet.innerHTML = `<h1>Could not load this game</h1><p>${escapeHtml(e.message || 'Not found')}</p><p><a href="/">Back to home</a></p>`;
});

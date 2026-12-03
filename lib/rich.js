'use strict';
// Rich-text subset used for card questions and answers.
// Allowed tags: b, i, sup, sub, br (no attributes). strong->b, em->i.
// </p> and </div> become <br> (so contenteditable output survives).
// Every other tag is removed (its text is kept). Stray < and > are escaped.
// Tags are balanced: stray closers are dropped, unclosed tags are closed at the end.
// public/js/common.js contains an identical browser copy (sanitizeRich) - keep them in sync.

const ALIAS = { strong: 'b', em: 'i' };
const INLINE = new Set(['b', 'i', 'sup', 'sub']);
const DROP_WITH_CONTENT = new Set(['script', 'style', 'template', 'noscript', 'iframe', 'object', 'textarea', 'title']);

function sanitizeRich(input) {
  if (input === null || input === undefined) return '';
  let html = String(input);
  // Remove comments and content of dangerous containers entirely.
  html = html.replace(/<!--[\s\S]*?(-->|$)/g, '');
  for (const tag of DROP_WITH_CONTENT) {
    html = html.replace(new RegExp('<' + tag + '\\b[\\s\\S]*?(<\\/' + tag + '\\s*>|$)', 'gi'), '');
  }
  const out = [];
  const stack = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^<>]*>/g;
  let last = 0;
  let m;
  const text = (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  while ((m = re.exec(html))) {
    out.push(text(html.slice(last, m.index)));
    last = re.lastIndex;
    const closing = m[1] === '/';
    let tag = m[2].toLowerCase();
    tag = ALIAS[tag] || tag;
    if (tag === 'br') { out.push('<br>'); continue; }
    if ((tag === 'p' || tag === 'div') && closing) { out.push('<br>'); continue; }
    if (!INLINE.has(tag)) continue;
    if (!closing) {
      if (stack.length >= 12) continue;
      stack.push(tag);
      out.push('<' + tag + '>');
    } else {
      const idx = stack.lastIndexOf(tag);
      if (idx === -1) continue;
      // close everything above it, then it
      while (stack.length > idx) out.push('</' + stack.pop() + '>');
    }
  }
  out.push(text(html.slice(last)));
  while (stack.length) out.push('</' + stack.pop() + '>');
  let result = out.join('');
  result = result.replace(/(<br>\s*)+$/g, '').replace(/^(\s*<br>)+/g, '');
  return result.trim();
}

// Plain text version (for "is this empty" checks and summaries).
function richToText(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

module.exports = { sanitizeRich, richToText };

'use strict';
// Server-Sent Events helpers shared by the local and the hosted live-session managers.

const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  Connection: 'keep-alive',
};

function setupSocket(req) {
  try { if (req.socket) { req.socket.setTimeout(0); req.socket.setNoDelay(true); } } catch {}
}

// Start a stream: headers, an initial comment (so proxies flush right away) and the retry hint.
function sseOpen(req, res, retryMs) {
  res.writeHead(200, STREAM_HEADERS);
  res.write(': open\n\n');
  res.write('retry: ' + retryMs + '\n\n');
  if (typeof res.flushHeaders === 'function') { try { res.flushHeaders(); } catch {} }
  setupSocket(req);
}

function sseWrite(res, event, data) {
  try { res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch {}
}

function sseComment(res, text) {
  try { res.write(': ' + text + '\n\n'); } catch {}
}

// reason: 'not-found' | 'bad-key' | 'unknown-player' | 'removed' | 'expired' | 'bad-request'
function sseFatal(res, status, message, reason) {
  if (!res.headersSent) res.writeHead(200, STREAM_HEADERS);
  try {
    res.write('event: fatal\ndata: ' + JSON.stringify({ status, error: message, reason }) + '\n\n');
    res.end();
  } catch {}
}

// Planned end of a stream (serverless time limit): the browser reconnects at once, silently.
function sseBye(res) {
  try { res.write('event: bye\ndata: {}\n\n'); res.end(); } catch {}
}

function sseEnd(res) { try { res.end(); } catch {} }

module.exports = { STREAM_HEADERS, sseOpen, sseWrite, sseComment, sseFatal, sseBye, sseEnd };

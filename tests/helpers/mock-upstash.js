'use strict';
// In-process mock of the Upstash Redis REST API, for tests and local smoke runs. Zero dependencies.
// Implements exactly the commands Buzzboard uses: GET, SET (NX|XX, EX|PX), DEL, INCR, EXPIRE, MGET,
// SADD, SREM, SMEMBERS, plus POST /pipeline. TTLs and NX/XX behave like Redis.
//   const m = await startMockUpstash({ port: 0, token: 'test' }); ... m.url ... await m.close();
// Standalone:  node tests/helpers/mock-upstash.js <port> <token>

const http = require('http');

function createState() {
  const data = new Map(); // key -> { v: string | Set, exp: ms | 0 }
  const now = () => Date.now();
  function live(k) {
    const e = data.get(k);
    if (!e) return null;
    if (e.exp && e.exp <= now()) { data.delete(k); return null; }
    return e;
  }
  const str = (e) => {
    if (e && typeof e.v !== 'string') throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
    return e ? e.v : null;
  };
  function exec(args) {
    if (!Array.isArray(args) || !args.length) throw new Error('ERR empty command');
    const cmd = String(args[0]).toUpperCase();
    const a = args.slice(1).map(String);
    switch (cmd) {
      case 'GET': return str(live(a[0]));
      case 'MGET': return a.map((k) => { const e = live(k); return e && typeof e.v === 'string' ? e.v : null; });
      case 'SET': {
        const [k, v] = a;
        let nx = false, xx = false, exp = 0;
        for (let i = 2; i < a.length; i++) {
          const o = a[i].toUpperCase();
          if (o === 'NX') nx = true;
          else if (o === 'XX') xx = true;
          else if (o === 'EX') exp = now() + Number(a[++i]) * 1000;
          else if (o === 'PX') exp = now() + Number(a[++i]);
          else throw new Error('ERR syntax error');
        }
        const cur = live(k);
        if (nx && cur) return null;
        if (xx && !cur) return null;
        data.set(k, { v, exp });
        return 'OK';
      }
      case 'DEL': { let n = 0; for (const k of a) { if (live(k)) { data.delete(k); n++; } } return n; }
      case 'INCR': {
        const e = live(a[0]);
        const n = (e ? Number(str(e)) : 0) + 1;
        if (!Number.isInteger(n)) throw new Error('ERR value is not an integer or out of range');
        data.set(a[0], { v: String(n), exp: e ? e.exp : 0 });
        return n;
      }
      case 'EXPIRE': {
        const e = live(a[0]);
        if (!e) return 0;
        e.exp = now() + Number(a[1]) * 1000;
        return 1;
      }
      case 'SADD': {
        let e = live(a[0]);
        if (!e) { e = { v: new Set(), exp: 0 }; data.set(a[0], e); }
        if (!(e.v instanceof Set)) throw new Error('WRONGTYPE');
        let n = 0; for (const m of a.slice(1)) if (!e.v.has(m)) { e.v.add(m); n++; }
        return n;
      }
      case 'SREM': {
        const e = live(a[0]);
        if (!e) return 0;
        let n = 0; for (const m of a.slice(1)) if (e.v.delete(m)) n++;
        if (e.v.size === 0) data.delete(a[0]);
        return n;
      }
      case 'SMEMBERS': { const e = live(a[0]); return e ? [...e.v] : []; }
      default: throw new Error("ERR unknown command '" + cmd + "'");
    }
  }
  return { data, exec };
}

function startMockUpstash({ port = 0, token = 'test-token', host = '127.0.0.1' } = {}) {
  const state = createState();
  const stats = { requests: 0, commands: 0, byCommand: {} };
  const count = (args) => {
    stats.commands++;
    const c = String(args[0] || '').toUpperCase();
    stats.byCommand[c] = (stats.byCommand[c] || 0) + 1;
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const reply = (status, body) => {
        const b = Buffer.from(JSON.stringify(body));
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length });
        res.end(b);
      };
      if (req.headers.authorization !== 'Bearer ' + token) return reply(401, { error: 'Unauthorized' });
      if (req.method !== 'POST') return reply(405, { error: 'POST only' });
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, { error: 'ERR bad JSON' }); }
      stats.requests++;
      const path = req.url.split('?')[0].replace(/\/+$/, '');
      if (path === '/pipeline') {
        if (!Array.isArray(body)) return reply(400, { error: 'ERR pipeline body must be an array' });
        const out = body.map((args) => {
          count(args);
          try { return { result: state.exec(args) }; } catch (e) { return { error: e.message }; }
        });
        return reply(200, out);
      }
      if (path === '') {
        count(body);
        try { return reply(200, { result: state.exec(body) }); } catch (e) { return reply(400, { error: e.message }); }
      }
      return reply(404, { error: 'Not found' });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const p = server.address().port;
      resolve({
        url: 'http://' + host + ':' + p, token, port: p, state, stats, server,
        close: () => new Promise((r) => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); }),
      });
    });
  });
}

module.exports = { startMockUpstash, createState };

if (require.main === module) {
  const port = Number(process.argv[2] || 3933);
  const token = process.argv[3] || 'test-token';
  startMockUpstash({ port, token }).then((m) => console.log('Mock Upstash REST on ' + m.url + ' (token ' + token + ')'));
}

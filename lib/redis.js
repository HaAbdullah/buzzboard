'use strict';
// Minimal Upstash Redis REST client. Zero dependencies (global fetch, Node >= 18).
//   const r = createRedis({ url, token });
//   await r.cmd('SET', 'k', 'v', 'NX', 'PX', 4000)   -> result ('OK' | null | number | string | array)
//   await r.pipeline([['GET', 'a'], ['INCR', 'b']])   -> [result, result]  (throws if any command failed)
//   r.with({ timeoutMs, retry, deadline }).cmd(...)    -> same, with per-call limits:
//       timeoutMs  per attempt (default: the client's timeoutMs)
//       retry      false = never retry (for commands whose lost answer must be handled by the caller)
//       deadline   epoch ms: no attempt starts after it, and no attempt runs past it
// Wire format: POST <url> with body ["CMD","arg",...] -> {result} | {error}
//              POST <url>/pipeline with body [[...],[...]] -> [{result}|{error}, ...]
// A request is retried once on a network error or a 5xx answer (unless retry is false).

class RedisError extends Error {
  constructor(message, status) { super(message); this.status = status || 503; this.redis = true; }
}

function credentialsFromEnv(env = process.env) {
  if (env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN) return { url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN };
  if (env.KV_REST_API_URL && env.KV_REST_API_TOKEN) return { url: env.KV_REST_API_URL, token: env.KV_REST_API_TOKEN };
  return null;
}

const MIN_ATTEMPT_MS = 100;

function createRedis({ url, token, fetchImpl, timeoutMs = 8000 } = {}) {
  if (!url || !token) throw new Error('Redis REST url and token are required');
  const base = String(url).replace(/\/+$/, '');
  const doFetch = fetchImpl || globalThis.fetch;
  const stats = { requests: 0, commands: 0 };

  const enc = (args) => args.map((a) => (typeof a === 'string' ? a : String(a)));

  async function post(path, body, commandCount, opt = {}) {
    const attempts = opt.retry === false ? 1 : 2;
    const perAttempt = opt.timeoutMs || timeoutMs;
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      let limit = perAttempt;
      if (opt.deadline) {
        limit = Math.min(limit, opt.deadline - Date.now());
        if (limit < MIN_ATTEMPT_MS) { lastErr = lastErr || new RedisError('The database took too long'); break; }
      }
      stats.requests++;
      if (attempt === 0) stats.commands += commandCount;
      let res;
      try {
        res = await doFetch(base + path, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(limit),
        });
      } catch (e) {
        lastErr = new RedisError('The database could not be reached');
        continue; // network error / timeout: retry once
      }
      if (res.status >= 500) {
        lastErr = new RedisError('The database is not answering (' + res.status + ')');
        try { await res.arrayBuffer(); } catch {}
        continue;
      }
      let data;
      try { data = await res.json(); } catch { throw new RedisError('The database sent a bad answer'); }
      if (!res.ok && !Array.isArray(data)) throw new RedisError('Database error: ' + ((data && data.error) || res.status), res.status === 401 ? 500 : 503);
      return data;
    }
    throw lastErr;
  }

  function client(opt) {
    async function cmd(...args) {
      const data = await post('', enc(args), 1, opt);
      if (data && data.error) throw new RedisError('Database error: ' + data.error);
      return data ? data.result : null;
    }

    async function pipeline(commands) {
      if (!commands.length) return [];
      const data = await post('/pipeline', commands.map(enc), commands.length, opt);
      if (!Array.isArray(data)) throw new RedisError('The database sent a bad answer');
      return data.map((d) => {
        if (d && d.error) throw new RedisError('Database error: ' + d.error);
        return d ? d.result : null;
      });
    }
    return { cmd, pipeline };
  }

  const main = client(undefined);
  return { cmd: main.cmd, pipeline: main.pipeline, with: (opt) => client(opt || {}), stats };
}

module.exports = { createRedis, credentialsFromEnv, RedisError };

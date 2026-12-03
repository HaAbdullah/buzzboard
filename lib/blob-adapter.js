'use strict';
// Tiny storage adapter used by blob mode (lib/blob-store.js). Two implementations, same interface:
//   getText(path)                   -> string | null
//   getTextEtag(path)               -> { text, etag } | null       (fresh read, never from a CDN cache)
//   putText(path, str, { ifMatch, mustNotExist })                  -> { etag }
//        ifMatch: write only if the current ETag matches; mustNotExist: write only if there is no blob yet.
//        Either condition failing throws an error with .conflict = true.
//   putBytes(path, buf, contentType) -> { etag }
//   getBytes(path)                  -> { buf, contentType } | null
//   del(path)                       -> void
//
// createVercelBlobAdapter({ token })  the real thing: a PRIVATE Vercel Blob store through @vercel/blob.
//                                     The package is required lazily, on the first call, so local mode
//                                     and the tests never need node_modules.
// createMemoryBlobAdapter()           in-memory fake with the same ETag semantics (tests, local smoke runs).

class BlobConflictError extends Error {
  constructor(message = 'The blob changed in the meantime') { super(message); this.conflict = true; }
}

function createVercelBlobAdapter({ token, sdk: injected } = {}) {
  if (!token) throw new Error('A Blob read-write token is required');
  let mod = injected || null;
  const sdk = () => mod || (mod = require('@vercel/blob'));
  const stats = { simple: 0, advanced: 0 };

  async function read(path, useCache) {
    stats.simple++;
    const r = await sdk().get(path, { access: 'private', token, useCache });
    if (!r || r.statusCode !== 200 || !r.stream) return null;
    const buf = Buffer.from(await new Response(r.stream).arrayBuffer());
    return { buf, etag: (r.blob && r.blob.etag) || null, contentType: (r.blob && r.blob.contentType) || '' };
  }

  async function write(path, body, contentType, { ifMatch, mustNotExist, maxAge } = {}) {
    const opts = {
      access: 'private', token, addRandomSuffix: false, allowOverwrite: !mustNotExist, contentType,
      cacheControlMaxAge: maxAge || 60,
    };
    if (ifMatch) opts.ifMatch = ifMatch;
    stats.advanced++;
    try {
      const r = await sdk().put(path, body, opts);
      return { etag: (r && r.etag) || null };
    } catch (e) {
      const m = sdk();
      if (m.BlobPreconditionFailedError && e instanceof m.BlobPreconditionFailedError) throw new BlobConflictError();
      if (mustNotExist && m.BlobError && e instanceof m.BlobError) {
        // The SDK does not name the "already exists" error: look whether the blob is there now.
        let there = null;
        try { there = await read(path, false); } catch { /* keep the original error */ }
        if (there) throw new BlobConflictError();
      }
      throw e;
    }
  }

  return {
    kind: 'vercel-blob', stats,
    async getTextEtag(path) {
      const r = await read(path, false); // useCache:false = read the latest version from origin storage
      return r ? { text: r.buf.toString('utf8'), etag: r.etag } : null;
    },
    async getText(path) {
      const r = await read(path, false);
      return r ? r.buf.toString('utf8') : null;
    },
    putText(path, str, opts = {}) {
      return write(path, str, 'application/json; charset=utf-8', opts);
    },
    putBytes(path, buf, contentType) {
      return write(path, buf, contentType, { maxAge: 31536000 });
    },
    async getBytes(path) {
      const r = await read(path, true); // upload names are random and never reused: cached copies are fine
      return r ? { buf: r.buf, contentType: r.contentType } : null;
    },
    async del(path) {
      stats.advanced++;
      await sdk().del(path, { token });
    },
  };
}

// In-memory fake. Every call yields to the event loop first (like a network round trip), so concurrent
// read-modify-write sequences really interleave in tests. latencyMs adds a real delay.
function createMemoryBlobAdapter({ latencyMs = 0 } = {}) {
  const files = new Map(); // path -> { buf, contentType, etag }
  const stats = { simple: 0, advanced: 0, puts: 0, gets: 0, conflicts: 0 };
  let n = 0;
  const pause = () => new Promise((r) => (latencyMs > 0 ? setTimeout(r, latencyMs) : setImmediate(r)));
  const etagOf = () => '"' + (++n).toString(36) + '-' + Date.now().toString(36) + '"';

  async function put(path, buf, contentType, { ifMatch, mustNotExist } = {}) {
    await pause();
    stats.advanced++; stats.puts++;
    const cur = files.get(path);
    if (mustNotExist && cur) { stats.conflicts++; throw new BlobConflictError(); }
    if (ifMatch && (!cur || cur.etag !== ifMatch)) { stats.conflicts++; throw new BlobConflictError(); }
    const etag = etagOf();
    files.set(path, { buf: Buffer.from(buf), contentType, etag });
    return { etag };
  }
  async function get(path) {
    await pause();
    stats.simple++; stats.gets++;
    return files.get(path) || null;
  }

  return {
    kind: 'memory', files, stats,
    async getTextEtag(path) { const f = await get(path); return f ? { text: f.buf.toString('utf8'), etag: f.etag } : null; },
    async getText(path) { const f = await get(path); return f ? f.buf.toString('utf8') : null; },
    putText(path, str, opts = {}) { return put(path, Buffer.from(String(str), 'utf8'), 'application/json; charset=utf-8', opts); },
    putBytes(path, buf, contentType) { return put(path, buf, contentType); },
    async getBytes(path) { const f = await get(path); return f ? { buf: f.buf, contentType: f.contentType } : null; },
    async del(path) { await pause(); stats.advanced++; files.delete(path); },
  };
}

module.exports = { createVercelBlobAdapter, createMemoryBlobAdapter, BlobConflictError };

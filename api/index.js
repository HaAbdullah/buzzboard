'use strict';
// Vercel serverless entry (Node 22, Fluid compute). Every /api/* and /uploads/* request is rewritten
// here by vercel.json; static pages are served by Vercel straight from public/.
// The app is created once per instance and reused across invocations: live sessions, the upload cache
// and the host passcode cache live in module scope.
// Storage, chosen from the environment by createApp():
//   blob mode  - BLOB_READ_WRITE_TOKEN (added by Vercel when a Blob store is connected to the project)
//   redis mode - UPSTASH_REDIS_REST_URL + _TOKEN or KV_REST_API_URL + _TOKEN (wins when both are set)

const { createApp } = require('../server');
const { credentialsFromEnv } = require('../lib/redis');

let app = null;

module.exports = (req, res) => {
  if (!app) {
    if (!credentialsFromEnv() && !process.env.BLOB_READ_WRITE_TOKEN) {
      console.error('[buzzboard] No storage: connect a Vercel Blob store (sets BLOB_READ_WRITE_TOKEN), or set Redis REST credentials.');
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'This site is not set up yet: the storage is missing.' }));
    }
    app = createApp({ port: 0 });
  }
  return app.handler(req, res);
};

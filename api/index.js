'use strict';
// Vercel serverless entry (Node 22, Fluid compute). Every /api/* and /uploads/* request is rewritten
// here by vercel.json; static pages are served by Vercel straight from public/.
// The app is created once per instance and reused across invocations: live sessions, the upload cache
// and the host passcode cache live in module scope.
// app.start() (which listens on a port) is never called here, so the live layer's loops are started
// explicitly: the 250 ms timer tick (a question's clock running out) and the 15 s stream heartbeat. Blob mode
// also applies a due timer on every request, in case the platform pauses the instance between requests.
// Storage, chosen from the environment by createApp():
//   blob mode  - BLOB_READ_WRITE_TOKEN (added by Vercel when a Blob store is connected to the project)
//   redis mode - UPSTASH_REDIS_REST_URL + _TOKEN or KV_REST_API_URL + _TOKEN (wins when both are set)

const { createApp, blobFromEnv } = require('../server');
const { credentialsFromEnv } = require('../lib/redis');

let app = null;

const handler = (req, res) => {
  if (!app) {
    if (!credentialsFromEnv() && !blobFromEnv()) {
      console.error('[buzzboard] No storage: connect a Vercel Blob store (sets BLOB_READ_WRITE_TOKEN), or set Redis REST credentials.');
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'This site is not set up yet: the storage is missing.' }));
    }
    app = createApp({ port: 0 });
    app.live.start(); // idempotent; its intervals are unref'd
  }
  return app.handler(req, res);
};

module.exports = handler;
// Tests: the app this instance created (null before the first request).
module.exports.currentApp = () => app;

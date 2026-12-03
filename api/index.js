'use strict';
// Vercel serverless entry (Node 22, Fluid compute). Every /api/* and /uploads/* request is rewritten
// here by vercel.json; static pages are served by Vercel straight from public/.
// The app is created once per instance and reused across invocations: the live-session hubs and the
// host passcode cache live in module scope. Needs Redis REST credentials in the environment.

const { createApp } = require('../server');
const { credentialsFromEnv } = require('../lib/redis');

let app = null;

module.exports = (req, res) => {
  if (!app) {
    const creds = credentialsFromEnv();
    if (!creds) {
      console.error('[buzzboard] No Redis credentials: set UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_URL + KV_REST_API_TOKEN).');
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'This site is not set up yet: the database is missing.' }));
    }
    app = createApp({ port: 0, redis: creds });
  }
  return app.handler(req, res);
};

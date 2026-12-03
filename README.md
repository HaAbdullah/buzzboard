# Buzzboard

Build trivia boards, then play them live. Teams buzz in from their phones, or the host keeps score by hand.
Everything runs on your own computer. Nothing to install from npm, nothing sent to the internet.
The same code can also run as a public website on Vercel (see "Hosting on Vercel" below).

## Run it

You need **Node.js 18 or newer** (nodejs.org). (`package.json` pins Node 22 for Vercel; locally 18+ works.)

- **Windows:** double-click `start.bat`. It starts the server and opens http://localhost:3000.
- **Any OS:** `node server.js` (or `npm start`), then open http://localhost:3000.

Options (environment variables):

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on (all network interfaces, 0.0.0.0) |
| `BUZZBOARD_DATA` | `./data` | Folder for games (`games/`) and uploaded media (`uploads/`) |

Stop the server with Ctrl+C (or close the window).

## How phones join

1. Open a game and press **Play**. Choose **Phones** mode.
2. The lobby shows a QR code, a join link like `http://192.168.1.20:3000/join` and a 4-digit code.
3. Players scan the QR (or open the link and type the code), pick a team name and an optional photo.
4. Phones that refresh or drop out reconnect automatically and keep their score.

**Same network required.** Phones must be on the same Wi-Fi as the computer running Buzzboard.
If the office Wi-Fi blocks devices from talking to each other, turn on a phone hotspot,
connect the computer to it, and have everyone join that hotspot. The server prints every address it can be
reached at when it starts. On Windows, allow Node.js through the firewall when asked (Private networks).

**No phones?** Choose **Manual** mode: add team names on the host screen and click which team answered.

## Hosting on Vercel

The same code runs on Vercel (Hobby plan is enough: Fluid compute, Node 22 functions) with all data in
[Upstash Redis](https://upstash.com) over its REST API. Still zero npm dependencies.

1. Create an Upstash Redis database (the Vercel Marketplace "Upstash for Redis" integration works and adds the
   variables for you).
2. Import this folder as a Vercel project. Framework preset: **Other**, no build command. `vercel.json` does the rest:
   pages are served straight from `public/`, every `/api/*` and `/uploads/*` request goes to the single function
   `api/index.js` (max duration 300 s), and `data/games/` is bundled into that function.
3. Set the environment variables below, deploy, open the site and choose a **host passcode** (first visit only).

| Variable | Needed | What it does |
| --- | --- | --- |
| `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` | yes (or the next row) | Redis REST endpoint and token |
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | alternative | same, under the names the Vercel integration uses |
| `BUZZBOARD_PREFIX` | no (default `bb`) | prefix for every Redis key, so several sites can share one database |
| `BUZZBOARD_POLL_MS` | no (default `400`) | how often an instance with open live streams checks Redis for changes (200-5000) |
| `TRUST_PROXY` | no | `1` = believe `X-Forwarded-For` for the sign-in rate limit. Automatic on Vercel; set it only when running hosted mode with `node server.js` behind a proxy that overwrites that header |
| `NODEJS_HELPERS` | no | `vercel.json` already sets `0` in `build.env` (the Node builder reads it when it wraps the function). The app also works with the helpers on, so adding it as a project variable is optional |

Hosted mode switches on by itself whenever a Redis URL + token pair is present, also for `node server.js`.
Run that way without a proxy in front, the sign-in rate limit counts by the connecting address (it ignores
`X-Forwarded-For` unless `TRUST_PROXY=1`).

**Host passcode.** On the hosted site, making/editing/deleting games, uploading files and starting a game need the
host passcode. The **first person to open the site sets it** (`/login`), so open your new deployment yourself right
away. Signing in sets an HttpOnly cookie for 30 days. Change it from the home page ("Change passcode"); that signs
out every other browser. Players never need it: joining, buzzing and the phone pages work with just the game code.
Ten sign-in attempts per 10 minutes per IP address. Forgot the passcode? Delete the `bb:auth` key in the Upstash
console (use your prefix) and set a new one. On your own computer there is no passcode.

**What is stored where (hosted)**

| Data | Where | Lifetime |
| --- | --- | --- |
| Games | Redis `bb:game:<id>` + set `bb:games` | until deleted. The games in `data/games/` are imported once, on first use (`bb:seeded` is set only after the import succeeded; a failed import is retried on the next request) |
| Uploaded images/audio/video | Redis `bb:upload:<name>` (base64) | forever (games point at them) |
| Live games | Redis `bb:sess:<code>` + version `bb:sessv:<code>` | 6 hours after the last change |
| Team photos | Redis `bb:avatar:<code>:<team>` | 6 hours |
| "Phone is connected" | Redis `bb:seen:<code>:<team>` | 40 seconds, refreshed while connected |
| Host passcode (scrypt hash + cookie secret) | Redis `bb:auth` | until changed |

**Limits**

- Uploads are capped at **4 MB** on the hosted site (Vercel refuses request bodies over 4.5 MB). The editor says
  so before uploading. For longer clips use a YouTube link. Locally the cap stays 25 MB.
- Upstash's free tier allows 500,000 commands a month and 256 MB of data. An idle site uses no commands.
  While a game is live, **each** server instance holding open streams for it polls one key every 400 ms
  (2.5 commands/s, about 9,000 an hour), slowing to once a second after 30 s without any change while no
  question is open (lobby, board). On top of that: presence keys (about 0.7 commands/s for 10 phones), 2-3
  commands per stream every 4 minutes (planned reconnect) and about 7 commands per action (buzz, judge, join);
  actions waiting for the session lock retry with backoff (20 to 100 ms).
  Measured with 10 phones and the host, nothing happening: about 3 commands/s with all streams on one
  instance, about 5.7/s when Vercel spreads them over two instances (each extra instance adds its own poll).
  Rough guide: a 2-hour game is 20,000-45,000 commands, so the free tier fits about 10-20 games a month.
  Set `BUZZBOARD_POLL_MS=800` to halve the polling, or move to pay-as-you-go for regular use.
  Uploaded media counts against the 256 MB of storage (base64 adds a third).
- Live updates use Server-Sent Events. Each stream ends itself after 4 minutes (before Vercel's 5 minute limit)
  and the browser reconnects at once, without any visible "reconnecting". Changes made through another server
  instance reach the screens within about half a second.

## Tests

```
node --test
```

Tests use a temporary data folder and never touch `data/games`. `tests/hosted.test.js` runs the hosted mode
against an in-process mock of the Upstash REST API (`tests/helpers/mock-upstash.js`), with two app instances
sharing it to simulate two serverless instances. To try hosted mode by hand:

```
node tests/helpers/mock-upstash.js 3933 dev-token
UPSTASH_REDIS_REST_URL=http://127.0.0.1:3933 UPSTASH_REDIS_REST_TOKEN=dev-token PORT=3932 node server.js
```

## File layout

```
server.js               HTTP server + request handler (createApp): static files, JSON API, live updates (SSE)
api/index.js            Vercel function: the same handler, hosted mode
vercel.json             Vercel routes, function settings and headers
lib/store.js            game files in data/games/*.json (validation, repair, atomic saves) + shared pure helpers
lib/session.js          live game rules (pure state machine, no I/O)
lib/rich.js             safe rich-text subset (b, i, sup, sub, br)
lib/live-local.js       live games in memory (local mode)
lib/live-hosted.js      live games in Redis with one polling loop per game per instance (hosted mode)
lib/hosted-store.js     Redis storage: games, uploads, sessions, locks, photos, passcode
lib/redis.js            tiny Upstash REST client (fetch)
lib/auth.js             host passcode (scrypt) and signed cookie
lib/sse.js              Server-Sent Events helpers
public/                 browser pages (no build step)
  index.html            game list          -> /
  creator.html          board editor       -> /creator/<gameId>
  host.html             big screen + host  -> /host/<gameId>
  join.html             phone join         -> /join  (or /join?code=1234)
  play.html             phone buzzer       -> /play/<code>
  print.html            printable sheet    -> /print/<gameId>
  login.html            host sign in       -> /login  (hosted site only)
  js/common.js          shared helpers (api, live updates, sounds, avatars, QR, media, confetti)
  css/base.css          design tokens, components, themes
  vendor/qrcode.js      QR code generator (MIT, Kazuhiko Arase)
data/games/             saved games (one JSON file each)
data/uploads/           uploaded images, audio and video
tests/                  node:test suites
PROTOCOL.md             API + live-game contract for page developers
```

Locally, live games are kept in memory only. Restarting the server ends any game in progress (saved boards are safe).
On the hosted site live games are in Redis and survive deploys.

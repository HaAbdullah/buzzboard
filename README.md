# Buzzboard

Build trivia boards, then play them live. Teams buzz in from their phones, or the host keeps score by hand.
Everything runs on your own computer. Nothing to install from npm, nothing sent to the internet.
The same code can also run as a public website on Vercel with a private Vercel Blob store (see "Hosting on Vercel" below).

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

The same code runs on Vercel (Hobby plan is enough: Fluid compute, Node 22 functions). The default setup uses
only Vercel's own pieces: a **private Vercel Blob store** for saved data, and the memory of the running
function for live games. No database, no third-party service.

1. Import this folder as a Vercel project. Framework preset: **Other**, no build command. `vercel.json` does the rest:
   pages are served straight from `public/`, every `/api/*` and `/uploads/*` request goes to the single function
   `api/index.js` (max duration 300 s), and `data/games/` is bundled into that function.
2. In the project, open **Storage**, create a **Blob** store with access **Private**, and connect it to the project.
   Vercel then adds `BLOB_READ_WRITE_TOKEN` to the environment by itself. Redeploy if the project was deployed before.
3. Open the site and choose a **host passcode** (first visit only).

The only npm dependency is `@vercel/blob`, and it is loaded only in this mode: `node server.js` on your own
computer still needs nothing from npm.

| Variable | Needed | What it does |
| --- | --- | --- |
| `BLOB_READ_WRITE_TOKEN` | yes (Vercel sets it) | private Blob store for games, uploads and the passcode. Also the secret behind the host cookie and the signed game snapshots |
| `TRUST_PROXY` | no | `1` = believe `X-Forwarded-For` for the sign-in rate limit. Automatic on Vercel |
| `NODEJS_HELPERS` | no | `vercel.json` already sets `0` in `build.env`; the app also works with the helpers on |

**Host passcode.** On the hosted site, making/editing/deleting games, uploading files and starting a game need the
host passcode. The **first person to open the site sets it** (`/login`), so open your new deployment yourself right
away. Signing in sets an HttpOnly cookie for 30 days. Change it from the home page ("Change passcode"); that signs
out every other browser (an instance that checked the passcode in the last minute may still accept an old cookie
for up to 60 seconds). Players never need it: joining, buzzing and the phone pages work with just the game code.
Ten sign-in attempts per 10 minutes per IP address, counted per server instance. Forgot the passcode? In the Blob
store browser, download `bb/data.json`, set `"auth": null`, upload it again under the same name, then set a new one.
On your own computer there is no passcode.

**What is stored where (Blob mode)**

| Data | Where | Lifetime |
| --- | --- | --- |
| Games | `bb/data.json` in the Blob store (`games`) | until deleted. The games in `data/games/` are imported on first use (they are written together with the first change) |
| Host passcode (scrypt hash and salt) | `bb/data.json` (`auth`) | until changed |
| Uploaded images/audio/video | `bb/uploads/<random name>` in the Blob store | forever (games point at them). Served through the function and then cached by Vercel's edge for a year |
| Live games | memory of one function instance, **backed up by the host screen** | while the host screen keeps it; an instance forgets a game 6 hours after its last use |
| Team photos | the same instance's memory, plus the host screen's backup | with the live game |

**Live games: the host screen is the backup.** A live game is not written to storage at all. It lives in the memory
of the server instance that the host screen is connected to, and that instance is the only one allowed to change it.
After every change, the host screen receives a signed copy of the whole game (scores, used tiles, who picks, the
phones' team passes, timers) and keeps it in memory and in the browser's storage. Vercel normally runs one warm
instance for everyone, but it may start a second one, send requests to either, or recycle one at any time. When the
host screen reaches an instance that does not have the game (or has an older copy), that instance asks for the copy,
the host screen sends it back and play continues, usually within a second. Phones and buttons that hit the "wrong"
instance in the meantime are quietly retried, so a buzz still lands. Nothing a phone or the host sees changes; at
most "Reconnecting…" shows for a moment.

What that means in practice:
- **Keep the host screen open while you play.** If the host closes the laptop or the tab, phones show
  "Reconnecting…" (no actions are accepted without a host screen). Open the host page again (same browser) and press
  **Resume game in progress**: the game comes back from that browser's copy, even if the server forgot it meanwhile.
  A running question timer continues from where it was (the time spent away still counts). Phones keep checking
  every few hundred milliseconds for a minute; after that, while no host screen is there, less and less often (up to
  every 15 seconds), so they may take a few seconds to catch up when the host comes back; a phone left open for
  30 minutes without a host (3 minutes after the results) stops and says the game has ended. The browser's copy is kept for 6 hours, like the server's.
- **Use one host screen per game.** Two host tabs on different instances take the game from each other.
- Clearing the browser's site data or switching to another computer while the game is not on any server ends the
  game: after about 15 seconds of looking for it the host page says "This game has ended on the server" and offers
  to start a new one. (If an instance still has the game, the host screen finds it and carries on.)
- If an instance holding the game dies at the very moment a phone buzzes, that one buzz can be lost (the host's copy
  is from just before it). Scores and everything the host screen already showed are never lost.

**Limits**

- Uploads are capped at **4 MB** on the hosted site (Vercel refuses request bodies over 4.5 MB). For longer clips use a
  YouTube link. Locally the cap stays 25 MB. Blob Hobby storage is 1 GB.
- **Blob writes are the budget.** Hobby includes 2,000 "advanced" operations (writes) and 10,000 "simple" operations
  (reads) a month. Live games use **none**. Every editor save is one write plus one read, every upload one write;
  loading the game list or a game is one read; the first time an upload is shown it is one read (then Vercel's edge
  cache serves it). The editor therefore saves 20 seconds after you stop typing (at the latest 2 minutes after the
  first unsaved change), and never sooner than 60 seconds after its previous save, so 30 minutes of editing cost at
  most about 30 writes. It always saves at once when you press **Save now** (or Ctrl+S), Play, Preview, Print or Back,
  or leave the page. The editor shows "Unsaved changes" while a save is waiting. Checking the passcode cookie reuses
  the read of `bb/data.json` that the save does anyway.
- **When the monthly Blob limit is reached** Vercel blocks the store. The site then answers "Storage limit reached for
  this month" (editing, uploads and signing in stop until the limit resets; games already running keep working), and
  the editor stops retrying on its own: your changes stay in the open page, and Save now tries again. After three
  failed saves in a row for any other reason it stops retrying as well (on the hosted Blob site). Browsing the store in the Vercel dashboard also
  counts as operations.
- `bb/data.json` holds every game, so each read downloads all of them; fine for dozens of games.
- Upload addresses carry a short signature, so requests for made-up file names are turned away without a Blob read
  (anyone could otherwise use up the monthly read budget).
- Switching to another window does not save in Blob mode, and neither does switching tabs within 60 seconds of the
  last save (the timer still saves; leaving the page sends one last save, once). The Save now button is shown only
  on the Blob site (or after a failed save), where saves wait that long. If you
  get signed out while editing, the editor keeps your changes and asks you to sign in again in a new tab; saving
  carries on when you come back.
- Live updates use Server-Sent Events. Each stream ends itself after 4 minutes (before Vercel's 5 minute limit) and the
  browser reconnects at once, without any visible "reconnecting". The host page also sends a tiny "ping" every 3
  seconds (and a quick burst of them whenever it moves to another instance) so a stale instance hears about a newer
  one within about a second. An instance that hears nothing from the host for 30 seconds stops changing the game
  until the host shows up again, so two instances can never both run the game for long. The phones stay connected
  meanwhile (a host laptop that sleeps for a couple of minutes does not send them away) and carry on the moment the
  host is back. A host click made while the host screen reconnects waits for it (up to 8 seconds), and a click the
  old instance already confirmed is handed to the new one, so a confirmed score change is never rolled back.
- Question timers are run by the server (a 250 ms loop, plus a check before every action), so a buzz that arrives
  after the clock ran out is refused. A buzz also names the question it was pressed for: a press that arrives late
  (a slow network, a retry) never counts on the next question. A press that cannot reach the game within about
  1.5 seconds is dropped ("Buzz again in a moment"). A second phone of the team that is already answering just gets
  no error.
- Game codes are only unique within one instance; with two instances a clash is possible but very unlikely.
  The two games then keep out of each other's way (phones carry a game id, and a restore never replaces another game
  that had a host screen in the last 10 minutes).
- Only someone with the host key can make a server instance give up a game: the "newer instance took over" signals
  phones pass on are signed by the server, so knowing the code is not enough to disrupt a game.

### Alternative: Redis mode

The older hosted mode keeps everything (also live games) in [Upstash Redis](https://upstash.com) over its REST API.
It switches on by itself whenever a Redis URL + token pair is present, and wins over Blob mode when both are set.

| Variable | What it does |
| --- | --- |
| `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` | Redis REST endpoint and token |
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | same, under the names the Vercel integration uses |
| `BUZZBOARD_PREFIX` | prefix for every Redis key (default `bb`), so several sites can share one database |
| `BUZZBOARD_POLL_MS` | how often an instance with open live streams checks Redis for changes (200-5000, default 400) |

In Redis mode live games are in Redis (`bb:sess:<code>`, 6 hours after the last change) and every instance polls it,
so the host screen is not needed as a backup and a game survives deploys. Forgot the passcode there? Delete the
`bb:auth` key in the Upstash console. Upstash's free tier allows 500,000 commands a month; a 2-hour game is roughly
20,000-45,000 commands (each instance holding open streams polls one key every 400 ms, about 7 commands per action).

## Tests

```
node --test
```

Tests use a temporary data folder and never touch `data/games`. `tests/blob.test.js` runs Blob mode with several
app instances that share only an in-memory fake Blob store, a test "router" that sends every request to a random
instance, and test clients that follow the browser's retry / restore rules (instances are even killed mid-game).
`tests/hosted.test.js` runs Redis mode against an in-process mock of the Upstash REST API
(`tests/helpers/mock-upstash.js`).

To try Blob mode by hand without a Blob store (testing only: in-memory, lost on exit, ignored on Vercel):

```
BUZZBOARD_FAKE_BLOB=1 PORT=3932 node server.js
```

Redis mode by hand:

```
node tests/helpers/mock-upstash.js 3933 dev-token
UPSTASH_REDIS_REST_URL=http://127.0.0.1:3933 UPSTASH_REDIS_REST_TOKEN=dev-token PORT=3932 node server.js
```

## File layout

```
server.js               HTTP server + request handler (createApp): static files, JSON API, live updates (SSE)
api/index.js            Vercel function: the same handler, Blob mode (or Redis mode)
vercel.json             Vercel routes, function settings and headers
lib/store.js            game files in data/games/*.json (validation, repair, atomic saves) + shared pure helpers
lib/session.js          live game rules (pure state machine, no I/O)
lib/rich.js             safe rich-text subset (b, i, sup, sub, br)
lib/live-local.js       live games in memory (local mode)
lib/live-blob.js        live games in instance memory with host-held signed snapshots (Blob mode)
lib/blob-store.js       Blob storage: games + passcode in bb/data.json, uploads (Blob mode)
lib/blob-adapter.js     @vercel/blob wrapper (private store, ETag writes) + in-memory fake for tests
lib/live-hosted.js      live games in Redis with one polling loop per game per instance (Redis mode)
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
On the Blob-mode site live games live in function memory with the host screen as their backup (see above); in Redis
mode they are in Redis and survive deploys.

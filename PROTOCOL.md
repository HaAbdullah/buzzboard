# Buzzboard protocol (the contract for page builders)

This file is the single source of truth for the pages `index.html`, `creator.html`, `host.html`,
`join.html`, `play.html` and `print.html`. The server (`server.js`), the rules (`lib/session.js`),
storage (`lib/store.js`), `public/js/common.js` and `public/css/base.css` implement exactly what is written here.

Contents

1. Ground rules
2. Pages and routes
3. Game data model
4. REST API (games, uploads, info, host passcode)
5. Live sessions: REST + Server-Sent Events
6. Host actions
7. Player actions
8. The view objects (host view / player view), field by field
9. Phases and stages (state diagrams)
10. Errors
11. Recipes (what each page should do)
12. `common.js` reference
13. `base.css` reference
14. Changelog

Three deployments run the same code: **local** (`node server.js`: files + memory, no passcode) and two **hosted**
ones with a host passcode (see README "Hosting on Vercel"): **blob** (Vercel Blob for saved data, live games in
function memory backed up by the host screen - the default on Vercel) and **redis** (Upstash Redis for everything).
Differences are marked *(hosted)* (both), *(blob)* or *(redis)*.

---

## 1. Ground rules

- No external requests from our pages: no CDN, no web fonts, no analytics. The only exception is a
  YouTube embed when a card's media URL is a YouTube URL (`mediaElement()` handles it).
- Browser code is vanilla ES modules: `<script type="module">import { ... } from '/js/common.js';</script>`.
- Every page links `/css/base.css` and puts a theme class on `<body>` (`theme-default` or `theme-winter`).
  Use `applyTheme(game)` from common.js once you have the game.
- Pages that show a QR code must also load `<script src="/vendor/qrcode.js"></script>` (classic script,
  before your module) - it defines the global `qrcode` used by `qrSvg()`.
- User-facing text: plain, friendly, sentence case ("Start game", not "START GAME").
- Never write the names of other trivia products anywhere. The product is "Buzzboard".
- All times are milliseconds since epoch on the **server** clock. Use `serverTime()` / `timerRemainingMs()`
  from common.js; `subscribe()` keeps the clock offset updated from `serverNow`.
- The server is authoritative. Pages never compute scores; they send actions and render the next `state`.

## 2. Pages and routes

| URL | File served | Notes |
| --- | --- | --- |
| `/` | `public/index.html` | game list / home |
| `/creator/<gameId>` | `public/creator.html` | read the id from `location.pathname.split('/')[2]` |
| `/host/<gameId>` | `public/host.html` | big screen + host controls |
| `/join` , `/join?code=1234` , `/join/1234` | `public/join.html` | phone join form (prefill code from query or path) |
| `/play/<code>` | `public/play.html` | phone buzzer for a joined team |
| `/print/<gameId>` | `public/print.html` | printable answer sheet |
| `/login` , `/login?next=/creator/abc` , `/login?mode=change` | `public/login.html` | *(hosted)* set / enter / change the host passcode; returns to `next` (same-origin paths only) |
| `/uploads/<file>` | `data/uploads/<file>` *(hosted: Redis)* | uploaded media; supports HTTP Range (needed for iOS audio/video). *(hosted)* `Cache-Control: public, max-age=31536000, immutable` |
| anything else | `public/<path>` | static file, correct MIME type, `no-cache` for html/js/css |

Static paths containing `..`, backslashes, `:` or NUL return 404. Missing files return 404 (plain text).
*(hosted)* Vercel serves `public/` itself; `vercel.json` maps the pretty URLs above to the html files and sends
`/api/*` and `/uploads/*` to the function. Pages must only use absolute paths to files that exist in `public/`.

## 3. Game data model

Stored as `data/games/<id>.json`. Every read and write goes through `normalizeGame()`, so the API always returns
a complete, repaired game. You may send partial/messy data to `PUT`; you get back the repaired version - **always
replace your local copy with the response.**

```jsonc
{
  "id": "party-night-3f9a1c",          // ^[a-z0-9-]{1,64}$ ; assigned by the server on create
  "title": "Party night",               // 1..120 chars; blank -> "Untitled game"
  "theme": "default",                   // "default" | "winter" (anything else -> "default")
  "background": null,                   // null | "/uploads/..." | "http(s)://..." image URL; overrides the theme scene
  "createdAt": "2026-12-02T10:00:00.000Z",
  "updatedAt": "2026-12-02T10:05:00.000Z", // set by the server on every save
  "rounds": [                           // 1..10 rounds (an empty list is repaired to 1 blank round)
    {
      "id": "r-1a2b3c4d5e",
      "name": "Round 1",                // 1..60 chars; blank -> "Round 1" / "Double round" / "Round N"
      "pointStep": 100,                 // integer >= 1. Card value = (rowIndex + 1) * pointStep
      "categories": [                   // 1..8 columns
        {
          "id": "g-...",
          "name": "Animals",            // 0..80 chars (may be blank in the editor)
          "cards": [ /* Card x rows */ ] // rows = 1..8; EVERY category in a round has the same number of cards
        }
      ]
    }
  ],
  "final": null                         // or a Final object (see below)
}
```

Row repair rule: the round's row count is the **largest** card count among its categories (clamped 1..8);
shorter categories are padded with blank cards. To remove a row, remove that index from **every** category.

**Card**

```jsonc
{
  "id": "k-...",                 // unique within the game; generated when missing/duplicate
  "question": "Who says <i>moo</i>?", // rich text subset: <b> <i> <sup> <sub> <br> only, no attributes, max 5000 chars
  "type": "regular",             // "regular" | "choice"
  "choices": [],                 // up to 4 strings (max 200 chars). type "choice" -> padded to at least 2
  "correctChoice": 0,            // index into choices (clamped)
  "media": null,                 // null | { "kind": "image"|"video"|"music", "url": "..." }
  "answer": "A cow",             // rich text subset (same rules as question)
  "answerImage": null,           // null | "/uploads/..." | "http(s)://..."
  "timeLimit": 60,               // seconds: one of 10, 20, 30, 60, 120, 180, 0 (0 = no limit). Anything else -> 60
  "dailyDouble": false
}
```

Media URL rules (invalid media becomes `null`):

| kind | allowed url |
| --- | --- |
| `image` | `/uploads/<file>` or any `http(s)://` URL |
| `video` | `/uploads/<file>` (mp4/webm) or a YouTube URL |
| `music` | `/uploads/<file>` (audio) or a YouTube URL - **audio only**: YouTube plays in a hidden 1px player |

A card is **empty** when its question has no visible text and it has no media (`isCardEmpty(card)`).
Empty cards are blank, disabled tiles in play (`empty: true` in the views).

**Final** (optional)

```jsonc
{ "category": "Space", "question": "...rich...", "media": null, "answer": "...rich...", "answerImage": null, "timeLimit": 60 }
```
Set `final` to `null` to remove the final round.

Defaults for a new game (`POST /api/games`): 2 rounds - "Round 1" (pointStep 100) and "Double round" (pointStep 200),
each 5 categories x 5 rows, theme "default", final null. A new round added in the editor should use
`{ name: "Round N", pointStep: 100 * N, categories: [...5 x 5 blank...] }` - you can send cards as `{}` and the server fills them in.

## 4. REST API

All API responses are JSON (`Content-Type: application/json`, `Cache-Control: no-store`).
Request bodies are JSON (`Content-Type: application/json`) unless noted. Max body: 2 MB for games, 256 KB for other JSON.
Every error is `{ "error": "Friendly message" }` with a proper status code (section 10).

### `GET /api/info`
```json
{ "name": "Buzzboard", "hosted": false, "maxUploadBytes": 26214400, "port": 3000,
  "lanUrls": ["http://192.168.1.20:3000"], "preferredUrl": "http://192.168.1.20:3000" }
```
`lanUrls` = non-internal IPv4 addresses (192.168.x first, then 10.x, then 172.16-31.x). `preferredUrl` is the first,
or `http://localhost:<port>` when there is no network.
*(hosted)* `{ "hosted": true, "maxUploadBytes": 4194304, "port": null, "lanUrls": [], "preferredUrl": "https://<public host>" }`
(origin from `X-Forwarded-Proto` + `X-Forwarded-Host`). Use `serverInfo()` / `maxUploadBytes()` from common.js.
Every mode also sends `"mode": "local" | "blob" | "redis"` and the editor's autosave pacing
`"saveDebounceMs"` (wait after the last edit), `"saveMaxWaitMs"` (cap after the first unsaved edit, 0 = none) and
`"saveMinGapMs"` (no automatic save sooner than this after the last successful one, 0 = none):
700 / 0 / 0, *(blob)* 20000 / 120000 / 60000 (every save is a Blob write from a 2,000-a-month budget). Saves the user
asks for (Save now, Ctrl+S, Play, Preview, Print, Back, leaving the page) are never held back.

### Host passcode *(hosted)*
On the hosted site these need the host cookie: every `/api/games*` call, `POST /api/uploads`, `POST /api/sessions`.
Without it they answer **`401 { "error": "Sign in with the host passcode first", "auth": true }`**; `api()` then
goes to `/login?next=<current page>`. Everything a phone uses (join, play, player stream/actions,
`GET /api/sessions/:code`, avatars, `/uploads/*`) never needs it. Host streams/actions keep using the `hostKey`.
Locally there is no passcode and nothing returns 401.

| call | body | answer |
| --- | --- | --- |
| `GET /api/auth` | - | `{ "hosted": true, "claimed": bool, "authed": bool }` (local: `{ "hosted": false, "claimed": false, "authed": true }`) |
| `POST /api/auth/setup` | `{ "passcode": "8-64 chars" }` | first run only (first claim wins): `200 { ok, authed: true }` + cookie; `409` when already set; `400` bad length |
| `POST /api/auth/login` | `{ "passcode" }` | `200` + cookie; `403` wrong passcode; `409` none set yet |
| `POST /api/auth/logout` | `{}` | `200`, clears the cookie |
| `POST /api/auth/change` | `{ "current", "next" }` | `200` + new cookie; `403` wrong current. Rotates the cookie secret: other browsers are signed out |

Cookie `bb_host` = `base64url(expiry).HMAC-SHA256(secret, base64url(expiry))`; `HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000` (30 days).
setup/login/change share a limit of 10 attempts per 10 minutes per client IP (first `X-Forwarded-For` hop) -> `429`.
Locally the `POST /api/auth/*` calls answer 404.

### `GET /api/games` -> `200 [GameSummary]` (newest `updatedAt` first)
```json
[{ "id": "...", "title": "...", "theme": "winter", "background": null, "createdAt": "...", "updatedAt": "...",
   "roundCount": 2, "cardCount": 32, "filledCount": 30, "hasFinal": false }]
```

### `POST /api/games` -> `201 Game`
Body: `{}` or `{ "title": "My quiz" }` -> new blank game with defaults.
Body with `rounds` (a full game, e.g. an import) -> saved as a new game with a fresh id.

### `GET /api/games/:id` -> `200 Game` | 400 invalid id | 404

### `PUT /api/games/:id` -> `200 Game` (normalised; `updatedAt` refreshed, `createdAt` kept) | 400 | 404 | 413
Body: the whole game object. The `id` in the URL wins.

### `DELETE /api/games/:id` -> `200 { "ok": true }` | 404

### `POST /api/games/:id/duplicate` -> `201 Game`
New id, title `"<title> (copy)"`.

### `POST /api/uploads` -> `201 { "url": "/uploads/lq2x0a-3f9c0e1d2b4a5c6d.png" }`
Body: the **raw file bytes** (not JSON, not multipart). `Content-Type` must be one of:

| Content-Type | saved as |
| --- | --- |
| image/png, image/jpeg (image/jpg), image/gif, image/webp | .png .jpg .gif .webp |
| audio/mpeg (audio/mp3), audio/wav (audio/x-wav, audio/wave), audio/ogg, audio/mp4 (audio/x-m4a), audio/aac, audio/webm | .mp3 .wav .ogg .m4a .aac .weba |
| video/mp4, video/webm | .mp4 .webm |

SVG is **not** accepted. Max 25 MB (`413`); *(hosted)* max **4 MB** (`413 "Files can be up to 4 MB on the hosted site"`,
Vercel refuses bodies over 4.5 MB). Wrong type -> `415`. Empty -> `400`. The client filename is ignored.
*(blob)* Names carry a short server tag: `/uploads/lq2x0a-3f9c0e1d2b4a5c6d-0a1b2c3d4e5f.png` (12 hex = HMAC of the part
before it, keyed from the Blob token). `GET /uploads/<name>` with a missing or wrong tag is `404` at once, without a
Blob read; 404s carry `CDN-Cache-Control: public, max-age=60`, and each instance remembers misses for 5 minutes.
Use `uploadFile(file)` from common.js: it checks `maxUploadBytes` from `/api/info` before sending.

## 5. Live sessions

Sessions live in server memory only (lost on restart). Codes are 4 digits (1000-9999), unique among live sessions.
A session expires after 6 hours without activity (clients get a `fatal` event with status 410).
*(hosted)* Sessions live in Redis (6 hour TTL, refreshed on every change) and are shared by all server instances;
`joinUrl` is fixed when the session is created, from the public origin of that request.

*(blob)* Sessions live in the memory of one server instance; the host screen keeps a signed backup.
See **"Blob mode: host authority"** at the end of this section - every page that talks to a live game must follow it
(common.js does it for you).

### `POST /api/sessions` -> `201 { "code": "4821", "hostKey": "32 hex chars" }`
Body: `{ "gameId": "...", "mode": "phones" | "manual" }`. The game is **snapshotted** - edits made in the
editor afterwards do not affect the running session (start a new session to pick them up).
Errors: 400 bad id/mode, 404 game not found.

Store the result with `saveHostSession(gameId, { code, hostKey, mode })` so a host page refresh can reconnect
(check it with `GET /api/sessions/:code` first; if `exists` is false, clear it).
*(blob)* The answer also has `snapshot` (signed, see below) and `game` (the session's board, for restores).

### `GET /api/sessions/:code` -> `200`
```json
{ "exists": true, "code": "4821", "title": "Party night", "theme": "winter", "phase": "lobby", "mode": "phones", "teamCount": 3 }
```
or `200 { "exists": false }` when there is no such live session (note: 200, not 404). *(blob)* An existing session's
answer also has `"epoch"` and `"esig"` (section 5).

Optional credential check: `GET /api/sessions/:code?playerId=<id>&token=<token>` adds
`"player": { "valid": true, "name": "Owls" }` or `"player": { "valid": false }` (only when the session exists).
The join page uses it before offering "Continue as <name>" (the 4-digit code may belong to a newer game by now).

### `GET /api/sessions/:code/events?role=host&key=<hostKey>`
### `GET /api/sessions/:code/events?role=player&playerId=<id>&token=<token>`
Server-Sent Events stream. Use `subscribe(url, onState, onStatus)` from common.js.

- `event: state` - `data` is the full view (section 8) for this role. Sent immediately on connect and after
  **every** change (actions, joins, (dis)connects, timer expiry). Always replace your whole state with it.
- `event: fatal` - `data` = `{ "status": 403|404|410|400, "error": "...", "reason": "..." }`, then the stream ends. Do not reconnect.
  Switch on `reason`, not on the wording of `error`:
  - 404 `not-found`: no such session (ended / server restarted / wrong code)
  - 403 `bad-key`: wrong host key; 403 `unknown-player`: unknown player/token (team removed earlier or never existed)
  - 410 `removed`: team removed by the host; 410 `expired`: session expired
  - 400 `bad-request`: `role` missing or wrong
- `event: bye` - `data` = `{}`, then the stream ends. A planned end, not an error: reconnect **at once and silently**
  (`subscribe()` does). *(hosted)* every stream says `bye` after 240 s (Vercel stops functions at 300 s).
- `: ping` comment every 15 s (keeps proxies and phones awake; ignore). The stream starts with a `: open` comment.
- `retry: 2000` (*(hosted)* `retry: 1000`) is sent so browsers reconnect after network blips. (`subscribe()` does not
  rely on it: after any stream error it closes the EventSource and reconnects itself, with fresh query parameters.)
- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- A player is `connected: true` while at least one of its streams is open. *(hosted)* across instances this is
  tracked with a 40 s presence key, so another instance's view can lag by up to ~5 s.

### `POST /api/sessions/:code/join` -> `201 { "playerId": "t3", "token": "32 hex", "name": "Owls 2" }`
Body: `{ "name": "Owls", "avatar": null | "data:image/(png|jpeg|webp|gif);base64,..." }`
- name: trimmed, inner whitespace collapsed, 1-24 characters; duplicates (case-insensitive) get a suffix `" 2"`, `" 3"`...
  The response `name` is the final name.
- avatar: data URL string <= 80 KB (81920 chars) or null. Resize/compress on the phone first (e.g. canvas 160x160 JPEG q=0.8).
- Allowed in **any** phase (latecomers join with 0 points). The first team to join becomes the picker.
- Errors: 404 no session, 409 `"This game doesn't use phones"` (manual mode), 409 game full (40 teams), 400 bad name/photo, 413 photo too big.

Save with `savePlayer(code, { playerId, token, name })`, then go to `/play/<code>`.
*(blob)* The answer also has `"gid"` (16 characters, names this game behind the 4-digit code): keep it with the
credentials (`savePlayer(code, { playerId, token, name, gid })`) and send it on the phone stream (`&gid=`), on
`/player` POSTs (`"gid"`) and on the join page's `GET /api/sessions/:code?playerId=..&token=..&gid=..` check.

### `GET /api/sessions/:code/avatars/:teamId` -> image bytes
Team photos are **not** inlined in state; views give `avatarUrl` (`/api/sessions/4821/avatars/t3?v=1`) or null.

### `POST /api/sessions/:code/host` -> `200 { "ok": true, "state": HostView, ...extra }`
Body: `{ "key": "<hostKey>", "type": "<action>", ...fields }` (section 6). Use `hostAction(code, key, action)`.
Errors: 403 bad key, 404 no session, 400/404/409 from the rules.

### `POST /api/sessions/:code/player` -> `200 { "ok": true, "state": PlayerView, ...extra }`
Body: `{ "playerId": "t3", "token": "...", "type": "<action>", ...fields }` (section 7). Use `playerAction(code, creds, action)`.
Errors: 403 bad credentials, 404 no session, 400/409 from the rules.

The `state` in the POST response is a convenience; the same state also arrives on the SSE stream.
Buzz order is **server arrival order**. A buzz carries the card it was pressed for (section 7), and *(blob)* is retried
fast (0-25 ms for the first 5 tries) for at most about 1.5 s, so a wrong route costs little and a late press is dropped.

### Blob mode: host authority *(blob)*

A live game exists in the memory of server instances only. Vercel may run more than one instance, route any request
to any of them and recycle them at any time, so:

- **Authority.** Only the instance that currently holds an open **host** event stream for a game ("attached") applies
  changes (host and player actions, joins, presence) and serves phone streams and `GET /api/sessions/:code`. Every
  other instance answers quickly with **`503 { "error": "Reconnecting…", "retry": true }`**, and event streams get one
  `event: retry` (`data: {}`, or `{ "away": true }` from an instance that holds the game while its host is not proven
  there right now) and end. Send the same request again after 120-350 ms (`api()` does, up to 25 times; buzzes 0-10 ms
  for the first 5 tries, then 30-80 ms, for at most 1.5 s); reconnect a stream after 150-400 ms (`subscribe()` does). `GET .../avatars/:teamId` is served by any instance that
  has the photo, else the same 503.
- **rev / epoch.** `rev` counts changes, `epoch` counts host attachments. Both views carry `rev`, `epoch` and
  `esig` (the server's 22-character tag for that epoch of that game). Clients remember the highest `epoch` they have
  seen, with its `esig`, and send both with **every** live request: as `"epoch"` / `"esig"` in POST bodies, as
  `?epoch=&esig=` on event streams and `GET /api/sessions/:code`. An attached instance that sees a higher epoch than
  its own knows another instance took over: it steps down at once (its host and phone streams get `bye`) and answers
  `retry`. **Only a proven epoch counts:** one whose `esig` is right, or one sent with the host key (host stream,
  `/restore`, `/ping`). Anything else is ignored, so knowing the code (or joining as a team) is not enough to knock
  the live instance over. No change is ever applied by an instance that is not attached.
- **Game id.** Codes are unique per instance only. A phone request whose `gid` does not match the game an instance
  holds under that code gets `retry` (stream) / `503 retry` (POST, status check), never `403 unknown-player`.
- **Host stream:** `GET /api/sessions/:code/events?role=host&key=<hostKey>&epoch=<highest seen>&rev=<snapshot.rev>&sepoch=<snapshot.epoch>&ghash=<gameHash held>`.
  The instance attaches when it has the game with the right key and its copy is at least as new as the host's
  snapshot, comparing `(epoch, rev)` in that order; the new epoch is `max(own, epoch) + 1`. Otherwise it sends one
  `event: need-snapshot`, `data: { "haveRev": n | null, "haveEpoch": n | null }`, and ends the stream (never `fatal`).
  The host page then POSTs `/restore` and reconnects. On attach the host gets, in this order: `event: game`
  `{ "hash", "game" }` (only when `ghash` differs), one `event: avatar` per team photo
  `{ "teamId", "v", "dataUrl", "sig" }` (again for every new or changed photo later), then `state`.
- **Host states carry the backup.** Every host view (stream and POST answers) has `snapshot`, `attachId`, `base`,
  `rev`, `epoch`, `esig`. `base = { "epoch", "rev" }` is the copy this attachment was built from (before the attach
  raised the epoch). Players never get `snapshot`, `attachId`, `base`, team tokens or the host key.
  `snapshot = { "v": 1, "code", "rev", "epoch", "esig", "at", "gameHash", "state", "sig" }`: `state` is the full internal
  session without the board and without photos (photos are `"stored"`/null): host key, team tokens, scores, used
  tiles, picker, card and final state; a running timer is `{ "running": true, "remainingMs", "endsAt": null }`.
  `at` is the server time it was made, `gameHash` = sha256 of the board's canonical JSON, `sig` = HMAC-SHA256 (key
  derived from the Blob token) of the canonical JSON (sorted keys) of everything else. Treat it as opaque: keep the
  newest by `(epoch, rev)`, store it, send it back unchanged.
- **Order host states by `(epoch, rev)`, not `version`** (a restored copy counts versions anew). Never show a state
  older than the one shown; one from a lower epoch, or from another `attachId` at the same epoch, means the stream
  reached a stale copy: reconnect at once (`subscribe().reconnect()`), with fresh parameters.
- **Stream URLs are rebuilt on every connect.** After any stream error the page closes its EventSource and reconnects
  itself (never the browser's own reconnect, which reuses the old URL). As a second guard, an instance remembers the
  newest `(epoch, rev)` the host has proven to hold (from `/ping` `sepoch` + `rev`, host stream params; a `/restore`
  sets it to the snapshot sent) and answers `need-snapshot` instead of attaching while its own copy is older than that.
  (A host stream without `rev`, i.e. a screen with no backup at all, may still attach to any copy.)
- **`POST /api/sessions/:code/restore`** `{ "key", "epoch", "snapshot", "game", "avatars": [avatar events] }`
  (body up to 4.4 MB) -> `200 { "ok": true, "adopted": bool, "rev", "epoch", "esig" }`. The instance checks the signature,
  that `snapshot.state.hostKey` is `key` and that `game` matches `gameHash` (it may be left out when the instance
  already has that board), and adopts the snapshot when it does not have the game or its copy is older by
  `(epoch, rev)`. Running timers are re-based: `endsAt = now + remainingMs - (now - at)`. Phones show as
  disconnected until they reconnect. Idempotent. Errors: `403` bad signature / key, `400` snapshot for another code
  or board missing (another instance may still have the board: not final), `410` snapshot older than 6 hours (the game
  has ended; drop the backup), `413` too big (send again without photos), `503 retry` when the same code holds a
  different game on that instance that had a host stream in the last 10 minutes (an older, abandoned one is replaced).
- **Host actions name their attachment.** The host page sends `"aid"` (the `attachId` of the state on screen) with
  every host action, read again for every retry. An attached instance answers a host action whose `aid` is not its own
  with `503 retry` (the screen moved on to another attachment: this one is stale, even at the same epoch); one with its
  own `aid` and the right key renews its lease like a ping. While the host stream is reconnecting (no state from the
  current stream yet) the page holds actions back (up to 8 s, then "Reconnecting to the game. Try again in a
  moment."), so a click does not land on the instance the screen is leaving.
- **Rebase.** A click already on its way can still reach the old instance and be acknowledged there (`(e1, r6)`) while
  the screen re-attaches elsewhere from `(e1, r5)` (new epoch `e2`). The page keeps the newest snapshot per epoch; when
  a host state's `base` has the same epoch as a snapshot it holds with a higher `rev`, it sends that snapshot once per
  attachment: `POST /restore { "key", "epoch", "snapshot", "rebase": { "aid" } }`. Only the instance attached with
  that `aid` takes it (anywhere else: `503 retry`, so `api()` asks again): it replaces its state with the snapshot
  (phones connected there stay connected), sets `base` to the snapshot's `(epoch, rev)`, counts one more `rev` and
  sends it to every screen: `200 { "ok": true, "adopted": true, "rebased": true, "rev", "epoch", "esig" }` (or
  `adopted: false` when there is nothing newer). Changes the new attachment applied in between (a few hundred ms at
  most) give way to the acknowledged host change.
- **`POST /api/sessions/:code/ping`** `{ "key", "epoch", "esig", "sepoch", "rev", "aid" }` (`sepoch`/`rev` = the held
  snapshot's epoch and rev) every 3 s from the host page (any instance may get it; do not retry) ->
  `200 { "ok": true, "known": bool, "attached": bool, "epoch", "rev" }` or `{ "ok": true, "demoted": true }`. A higher
  `epoch` makes an attached instance step down (its host and phone streams get `bye` at once); a lower one is just
  answered; the same epoch with a different `aid` (the `attachId` of the host's latest state) makes an instance that
  attached more than 5 s ago step down. A ping with the instance's own `epoch` and `aid` renews its lease (below).
  `403` bad key. **Bursts:** whenever the host's known epoch goes up (it attached somewhere new), and on a `prove`
  event, the page sends 4 pings at once, in the same tick (separate requests reach different instances; timers are
  throttled in background tabs, event handlers are not), then pings every second for 15 s. An old authority whose host stream died without it noticing is fenced within about a second that way.
- **Lease.** An attached instance needs proof that the host is with it: a ping with its own `epoch` and `aid`, a host
  action with the key and its `aid`, a rebase, or a new attach. From 15 s without proof it sends its host streams
  `event: prove` (`data: { "aid", "epoch" }`, every 2 s; the page answers with a ping burst), so a host that is
  there but slow to ping (background tab: timers once a minute) keeps the lease. After 30 s without proof (10 ping
  intervals) the lease is out: changes and new phone streams get `503 retry` / `event: retry` `{ "away": true }` until
  the host proves itself again, but the phone streams already open stay open (heartbeats go on): a host laptop that
  sleeps for two minutes must not send every phone away, and the phones see the next change the moment the host is
  back. The open phone streams get `event: away` `{ "away": true }` when the lease goes out and `{ "away": false }` when
  the host proves itself again; in between the phone page asks `GET /api/sessions/:code?gid=&epoch=&esig=` every
  ~5 s, and when an answer names a higher `epoch` than its stream's (another instance serves the game: the host's
  pings never reach this one) it reconnects with that proven epoch. After 2 more minutes without proof the instance
  gives the game up here (every stream gets `bye`; it keeps its copy). This bounds a split brain where all routing
  avoids the old instance.
- **Timers on demand.** Besides the 250 ms loop, an attached instance applies a due timer expiry before every change,
  stream attach, status check and ping, so a buzz after `endsAt` always gets `409`.
- **Phones away from the authority.** When the last host stream on an instance ends (dropped, or its planned 240 s
  end) the instance stops being the authority at once and ends its phone streams with `bye` 1.5 s later, unless the
  host stream is back on it by then (a reload or planned reconnect usually is, within a second), so the phones find
  the instance the host reattaches to. A step-down (higher proven epoch, newer snapshot elsewhere) sends them away at
  once. An action answer with a higher `epoch` than the page's stream makes `subscribe()` reconnect that stream (it
  is on an instance that lost the game; the new URL's proven epoch also makes that instance step down).
  It keeps its copy (the host can come back to it at once) and forgets it after 6 hours without use.
- **Back-off.** `retry` and `need-snapshot` are answered quickly. While a `state` arrived in the last 60 s a client
  tries again after 150-400 ms every time (a miss is usually just a request routed to another instance); only after
  that does it back off: doubling up to 5 s, and up to 15 s after 2 minutes without a state, except that a `retry`
  `{ "away": true }` in the last 30 s keeps the wait at 1-2 s for up to 10 minutes without a state (the host is just
  away; the page is back within a second or two of it). A phone stops
  (`fatal`, reason `expired`) after 30 minutes of only `retry` answers, or 3 minutes once the game showed its results.
  The host screen never stops on its own. After a successful `/restore` the host reconnects within 200 ms.
- **Host page refresh.** The host page keeps `{ snap, aid }`, the board and the photos in localStorage
  (`buzzboard.snap.<code>`, `buzzboard.snapgame.<code>`, `buzzboard.snapav.<code>`; photos are dropped first when
  storage is full, and when even the snapshot does not fit the old one is removed, because resuming from an older
  copy would roll the game back). On load, a saved snapshot younger than 6 hours is enough to offer "Resume game in
  progress" without asking the server; backups of codes this browser no longer hosts, or older than 6 hours, are
  deleted. One instance without the game proves nothing (routing is random): only after `need-snapshot` answers the
  page cannot serve (no snapshot, or `400` from `/restore`) keep coming for 15 s and 10 tries does the page show "This
  game has ended on the server" with "Start a new game". The saved host key is kept until a new game is started.

## 6. Host actions

All are `POST /api/sessions/:code/host` with `{ key, type, ...fields }`. "Phase" = `state.phase`.

| type | fields | allowed when | effect |
| --- | --- | --- | --- |
| `start` | `skipIntro?: bool` | phase `lobby` (0 teams is fine) | phase -> `intro` (or `board` if skipIntro) |
| `skipIntro` | - | phase `intro` | phase -> `board` |
| `setRound` | `roundIndex` | any | `roundIndex` = shown round tab (an open card keeps its own round) |
| `openCard` | `roundIndex, categoryIndex, rowIndex` | phase `board` | phase -> `card`. Regular card: stage `question`, timer starts, buzzing opens (phones). Daily double: stage `wager`, `ddTeamId` = picker (or first team), timer not started. Also sets `roundIndex`. 404 bad indexes, 409 empty / already used / card already open |
| `closeCard` | `markUsed?: bool` (default true) | phase `card` | tile marked used (unless markUsed:false), card -> null, phase -> `board` |
| `unuseCard` | `cardId` | any | removes the used mark (undo); 404 if not used |
| `timerPause` | - | card or final open, timed | pauses; sets `timer.hostPaused` (stays paused after a wrong answer) |
| `timerResume` | - | same | clears hostPaused; starts the clock if the stage is `question`. If no time is left, the card closes (`closed`/`timeup`) or the final moves to `judging` |
| `timerAdd` | `seconds` (integer, non-zero, -600..600; UI uses +10 / -10) | same | adjusts remaining time (never below 0). +seconds on a card closed by time-up reopens it (stage `question`). -seconds that leave 0 on a stopped clock in stage `question` close the card (`timeup`) / move the final to `judging` at once; a running clock expires on the next tick |
| `peek` | `on?: bool` (omit to toggle) | card open | host-only `card.peek` flag ("View answer"). Phones never see it |
| `reveal` | - | card open | official reveal: stage -> `revealed`, `revealed: true`, timer stops, buzzing closes; answer now in player views |
| `clearBuzz` | - | card stage `answering` | cancels the current buzz without scoring; back to `question`, timer resumes (or `closed`/`timeup` if no time is left) |
| `judge` | `correct: bool`, `teamId?` | card open | see rules below |
| `setDailyDoubleTeam` | `teamId` | daily double not yet judged | changes the answering team; in stage `wager` the wager resets to null |
| `setWager` | `amount`, `teamId?` | daily double (stages wager/question, not judged) **or** final (stages wager/question) | Daily double: host override, any integer 0..10,000,000 (bounds not enforced); `teamId` also switches the DD team. Final: `teamId` required, bounds 0..max(score,0) enforced (400) |
| `showQuestion` | - | daily double stage `wager` | stage -> `question`, timer starts. 409 `"Waiting for a wager"` if the DD team has no wager yet (with 0 teams the wager is 0) |
| `setPicker` | `teamId` | any | `pickerId` = team |
| `addTeam` | `name`, `avatar?` | any (both modes) | adds a team (`kind: "manual"`); response has `teamId`. First team becomes picker |
| `renameTeam` | `teamId, name` | any | renames (deduplicated) |
| `setScore` | `teamId, score` | any | sets score (integer) |
| `adjustScore` | `teamId, delta` | any | adds delta (integer, may be negative) |
| `removeTeam` | `teamId` | any | removes the team; its phone gets `fatal` 410 `removed`. If it was answering, buzzing reopens (same rules as a wrong answer: `closed`/`allwrong` if every remaining team is locked out, `closed`/`timeup` if no time is left). If the remaining teams of an open regular card are all locked out, the card closes as `allwrong`. If it was picker, picker -> first remaining team |
| `setMuted` | `muted: bool` | any | shared `muted` flag in views (host page should mirror it with `sfx.setMuted`) |
| `startFinal` | - | phase `board`, game has a final | phase -> `final`, final stage `category` |
| `finalNext` | - | phase `final` | category -> wager (participants = all current teams) -> question (missing wagers = 0, timer starts) -> judging (judge order computed) -> results (phase `results`) |
| `finalJudge` | `teamId, correct: bool` | final stage `judging` | +/- that team's wager. Judging the same team again replaces the earlier call (undo + redo) |
| `finalReveal` | - | final stage `judging` | `final.revealed: true` -> answer visible to phones |
| `endGame` | - | any | closes any card (not marked used), phase -> `results` |

**Judge rules (regular card)**
- Stage `answering` (someone buzzed): judges the active team. `teamId` optional; if given it must be the active team.
- Stage `question` or `closed`: `teamId` **required** (manual mode, or host override in phones mode). Team must not be locked out.
- Correct: `+card.value`, that team becomes picker, stage -> `revealed` (answer shown), timer stops, `activeTeamId` = team.
- Wrong: `-card.value`, team added to `lockedOut`. If every team is locked out -> stage `closed`, `closedReason: "allwrong"`.
  Else if the card was `closed` (time up) it stays closed (host may still judge other teams). Else stage -> `question` and
  the timer resumes (unless host-paused; if no time is left -> `closed`/`timeup`).
- A locked-out team cannot be judged again on that card (409).

**Judge rules (daily double)** - stage must be `question` or `closed`, judged exactly once, team = `ddTeamId`.
Correct: `+wager`, stage `revealed`, picker = team. Wrong: `-wager`, stage `closed`, `closedReason: "wrong"`
(use `reveal` to show the answer).

Scores are clamped to +/-10,000,000. Scores may go negative.

## 7. Player actions

`POST /api/sessions/:code/player` with `{ playerId, token, type, ...fields }`.

| type | fields | allowed when | effect / errors |
| --- | --- | --- | --- |
| `buzz` | `cardId`, `buzzSeq` (from the `card` on screen when pressed; send both) | phones mode, phase `card`, regular card, stage `question`, team not locked out | stage -> `answering`, `activeTeamId` = team, timer pauses. Response `{ ok, first: true }`. Your own team is already answering (a teammate's phone was first): `200 { ok, first: false, teamAnswering: true, noop: true }`, nothing changes - not an error. Errors (409): `"That question has closed"` (`cardId` is not the open card, or `buzzSeq` is not the card's current one: the press was for an earlier question or an earlier round of buzzing; a missing field counts as a match), `"Too late - another team buzzed first"`, `"You already answered this one"`, `"Buzzing is closed"`, `"No question is open"`, `"This is a daily double - no buzzing"`, `"Buzzers are off in this game"` |
| `wager` | `amount` (integer or numeric string) | daily double stage `wager` and you are `ddTeamId` | bounds `5 .. max(your score, highest tile value in that round)` -> 400 otherwise. May be changed until the host shows the question |
| `wager` | `amount` | phase `final`, final stage `wager`, you are a participant | bounds `0 .. max(your score, 0)`; may be changed until the stage moves on |
| `finalAnswer` | `text` (string, trimmed, max 200 chars) | final stage `question`, participant, time left | stores/overwrites your answer (optional for players) |

"Highest tile value in the round" = `rows * pointStep` of the round the card belongs to.

## 8. Views

Both roles receive the same top-level shape. Host-only fields are marked **H**, player-only **P**.

```jsonc
{
  "role": "host",                // "host" | "player"
  "serverNow": 1764669600000,    // server clock at send time (subscribe() syncs the clock from it)
  "code": "4821",
  "mode": "phones",              // "phones" | "manual"
  "phase": "board",              // "lobby" | "intro" | "board" | "card" | "final" | "results"
  "version": 42,                 // increases on every change
  "muted": false,                // host's shared mute flag
  "title": "Party night",
  "game": GameView,
  "roundIndex": 0,               // round tab currently shown on the big screen
  "teams": [TeamView],           // join order
  "pickerId": "t1",              // team that picks next (null when no teams)
  "leaderboard": [{ "teamId": "t2", "rank": 1, "score": 900 }], // sorted by score desc; ties share a rank
  "card": CardView | null,       // non-null only in phase "card"
  "final": FinalView | null,     // non-null once the final started (also in phase "results" after a final)
  "joinUrl": "http://192.168.1.20:3000/join?code=4821", // H - put this in the QR code
  "lanUrls": ["http://192.168.1.20:3000"],              // H
  "me": MeView | null            // P - null if your team was removed
}
```

**GameView**
```jsonc
{
  "id": "...", "title": "...", "theme": "winter", "background": null,
  "hasFinal": true,
  "final": { /* full Final object */ },     // H only (players: null)
  "rounds": [{
    "id": "...", "name": "Round 1", "pointStep": 100, "rows": 5,
    "categories": [{
      "id": "...", "name": "Animals",
      "cards": [{
        "id": "...", "value": 100, "empty": false, "used": false,
        // H only (players never get these): question, type, choices, correctChoice, media, answer, answerImage, timeLimit, dailyDouble
      }]
    }]
  }]
}
```

**TeamView**
```jsonc
{ "id": "t1", "name": "Owls", "avatarUrl": "/api/sessions/4821/avatars/t1?v=1" /* or null */, "score": 300,
  "kind": "phone" /* | "manual" */, "connected": true /* null for manual teams */, "joinedAt": 1764669000000 }
```
Render avatars with `teamAvatarHtml(team, size)` (photo or generated face).

**CardView** (phase `card`)
```jsonc
{
  "id": "k-...", "roundIndex": 0, "categoryIndex": 2, "rowIndex": 1,
  "categoryName": "Animals", "value": 200,
  "stage": "question",          // "wager" | "question" | "answering" | "closed" | "revealed"
  "closedReason": null,         // stage "closed": "timeup" | "allwrong" | "wrong" (daily double missed); else null
  "dailyDouble": false,
  "ddTeamId": null,             // daily double: the answering team
  "wager": null,                // daily double wager (null until set)
  "wagerMin": null, "wagerMax": null, // daily double bounds for ddTeamId (5 .. max(score, highest tile)); null otherwise
  "question": "rich html",      // null for players during stage "wager"
  "type": "regular",            // null for players during stage "wager"
  "choices": [],                // [] for players during stage "wager"
  "media": null,                // null for players during stage "wager"
  "timeLimit": 60,
  "timer": TimerView,
  "buzzOpen": true,             // phones mode && regular card && stage "question"
  "activeTeamId": null,         // team that buzzed (stage answering) / answered correctly (stage revealed)
  "buzzedAt": null,             // server ms of the winning buzz
  "lockedOut": ["t2"],          // teams that answered wrong on this card
  "results": [{ "teamId": "t2", "correct": false, "delta": -200 }], // judging history for this card
  "revealed": false,
  "answer": "rich html",        // H always; P only when revealed (else null)
  "answerImage": null,          // same rule as answer
  "correctChoice": null,        // choice cards: H always; P only when revealed. null for regular cards
  "peek": false,                // H: "View answer" toggle. Always false for players
  "openedAt": 1764669600000,    // use to restart the typewriter effect when a new card opens
  "buzzSeq": 1                  // goes up every time buzzing (re)opens on this card (wrong answer, cleared buzz,
                                // +time after time-up); send it with a buzz, with the card id
}
```

**TimerView**
```jsonc
{ "running": true, "endsAt": 1764669660000 /* null when not running */, "remainingMs": 60000 /* null when unlimited */,
  "durationMs": 60000, "unlimited": false, "paused": false /* stopped with time left */, "hostPaused": false }
```
Display with `timerRemainingMs(timer)` / `timerFraction(timer)` / `formatClock(ms)` inside a `requestAnimationFrame`
or 100-250 ms interval. Expiry is decided by the server (250 ms tick) and arrives as a new state.

**FinalView** (phase `final`, and `results` after a final)
```jsonc
{
  "stage": "wager",              // "category" | "wager" | "question" | "judging" | "results"
  "category": "Space",
  "question": null,              // P: null until stage question; H: always
  "media": null,                 // same rule as question
  "timeLimit": 60,
  "timer": TimerView,
  "participants": ["t1","t2"],   // teams at the moment wagers opened (later joiners are not in the final)
  "wagers": { "t1": 300 },       // H: all. P: own + already-judged teams
  "wagerSubmitted": ["t1"],      // who has a wager (everyone after stage question)
  "answers": { "t1": "pluto" },  // H: all. P: own + already-judged teams
  "answerSubmitted": ["t1"],
  "maxWagers": { "t1": 500, "t2": 0 },
  "judgeOrder": ["t2","t1"],     // ascending score at the start of judging (reveal in this order)
  "judged": { "t2": { "correct": true, "delta": 0 } },
  "revealed": false,
  "answer": null,                // H always; P after finalReveal
  "answerImage": null
}
```

**MeView** (player only)
```jsonc
{
  "id": "t1", "name": "Owls", "score": 300, "avatarUrl": null,
  "isPicker": true,
  "canBuzz": false,              // show the big buzzer as enabled
  "isActive": false,             // you buzzed first / you are answering
  "lockedOut": false,            // you already answered this card wrong
  "cardResult": null,            // { teamId, correct, delta } for you on this card
  "isDailyDoubleTeam": false,
  "canWager": false,             // show the wager form (daily double or final)
  "wagerMin": null, "wagerMax": null, "wager": null,
  "final": null | {
    "participant": true, "wager": 300, "answer": "pluto",
    "canWager": false, "wagerMin": 0, "wagerMax": 500,
    "canAnswer": true,           // show the answer box
    "result": null | { "correct": true, "delta": 300 }
  }
}
```

## 9. Phases and stages

```
phase:  lobby --start--> intro --skipIntro--> board <--closeCard-- card
                                    |  ^          |--openCard-->  |
                                    |  '---------------------------'
                                    |--startFinal--> final --finalNext (from judging)--> results
        endGame (any phase) --> results
```

Card stages (regular, phones mode):
```
question --buzz--> answering --judge correct--> revealed
   ^                  |--judge wrong--> question (others) | closed/allwrong (nobody left)
   |                  '--clearBuzz--> question
   '--timer 0--> closed/timeup --timerAdd +s--> question
any stage --reveal--> revealed
```
Invariant: a regular card is never left in `question` with 0 seconds left on a timed clock, or with every team
locked out - every path back to `question` (wrong answer, clearBuzz, removing the answering team, timerResume)
closes it instead (`timeup` / `allwrong`).
Manual mode: stays in `question` (or `closed` at time-up) until the host judges a team correct (-> revealed);
wrong answers lock teams out. Buzzing is never open in manual mode.

Daily double: `wager --showQuestion--> question --judge--> revealed (correct) | closed/wrong`; timer 0 -> `closed/timeup` (host can still judge).

Final: `category -> wager -> question -> judging -> results`. The timer reaching 0 in `question` moves to `judging` automatically.

**Intro** is just a title card on the big screen (phase `intro`); it has no timer - the host page may auto-advance
by sending `skipIntro` after its animation.

## 10. Errors

| status | when |
| --- | --- |
| 400 | invalid JSON / missing or bad fields / unknown action / bad game id / wager out of range |
| 401 | *(hosted)* host-only call without the passcode cookie: `{ "error", "auth": true }` (section 4) |
| 403 | wrong host key, wrong player token, wrong passcode |
| 404 | game, session, team or card not found; unknown API route |
| 405 | wrong HTTP method |
| 409 | action not allowed right now (wrong phase/stage, too late to buzz, card used/empty, manual-mode join...) |
| 410 | (SSE `fatal` only) team removed or session expired |
| 413 | body too big (game > 2 MB, upload > 25 MB *(hosted: 4 MB)*, photo > 80 KB) |
| 415 | upload type not allowed |
| 429 | *(hosted)* too many passcode attempts (10 per 10 minutes) |
| 500 | unexpected server error (`"Something went wrong on the server"`) |
| 503 | *(redis)* database unreachable, or the game was busy for 3 s (try again). *(blob)* `{ error: "Reconnecting…", retry: true }`: this server instance does not hold the live game right now - send the request again (`api()` does); also storage busy after a write conflict. *(blob)* `{ error, storage: "limit" }` = the Blob store refuses work (monthly limit reached / store suspended: "Storage limit reached for this month..."), `{ error, storage: "busy" }` = Blob rate limit; do not retry in a loop (the editor stops automatic retries) |

Body is always `{ "error": "Friendly sentence-case message" }` - safe to show in a `toast(err.message, {kind:'error'})`.
`api()` throws `ApiError` with `.status` and `.message`.

## 11. Recipes

**Host page** (`/host/<gameId>`)
1. `const game = await api('/api/games/' + id)`; `applyTheme(game)`. Ask for mode (phones / manual), or reuse
   `loadHostSession(id)` if `GET /api/sessions/<code>` says `exists`.
2. `POST /api/sessions` -> `saveHostSession(id, {code, hostKey, mode})`.
3. `subscribe(hostEventsUrl(code, hostKey), render, status)`. Lobby: `qrSvg(state.joinUrl)`, the code, and teams.
4. Every button sends `hostAction(code, hostKey, {type: ...})`; render only from `state`.
5. Sounds: compare previous and new state, e.g. `card.stage` becomes `answering` -> `sfx.buzz()`; a new `results`
   entry with `correct` -> `sfx.correct()` / `sfx.wrong()`; `closedReason` becomes `timeup` -> `sfx.timeup()`;
   `revealed` turns true -> `sfx.reveal()`; phase becomes `results` -> `sfx.fanfare()` + `confetti()`.
6. "Play again" = `POST /api/sessions` again with the same game (new code). "Back to editor" = `/creator/<gameId>`.

**Join page** (`/join`) - read `code` from `?code=` or `/join/<code>`; `GET /api/sessions/<code>` to validate
(show the title); if `loadPlayer(code)` exists, validate it with `?playerId=&token=` and, when `player.valid`, offer
"Continue as <name>" -> `/play/<code>` and "Join as a new team"; otherwise `clearPlayer(code)` and join normally.
`POST /join` -> `savePlayer(code, ...)` -> `location = '/play/' + code`.

**Play page** (`/play/<code>`) - `creds = loadPlayer(code)` (none -> `/join?code=<code>`). A buzz sends the
`card.id` and `card.buzzSeq` of the state on screen; `teamAnswering` answers are not errors.
`subscribe(playerEventsUrl(code, creds.playerId, creds.token, creds.gid), render, onStatus)`; on `fatal`:
`clearPlayer(code)` and show a friendly message (by `reason`) with a "Join again" link (`/join?code=<code>` when the game is still running). Buzz button -> `playerAction(code, creds, {type:'buzz'})`.
Use `me.canBuzz / isActive / lockedOut / canWager / final.canAnswer` to choose the screen. Vibrate on buzz win if available.

**Creator** - load with `GET`, edit locally, autosave with debounced `PUT` paced by `saveDebounceMs` / `saveMaxWaitMs` /
`saveMinGapMs` from `/api/info` (replace local copy with the response). Show "Unsaved changes" while a save waits and
offer "Save now". *(blob)* After 3 failed automatic saves in a row (or at once on `503 { storage: "limit" }`) stop retrying
by yourself; the edits stay in the page and the next save the user asks for tries again.
Media: `uploadFile(file)` then set `card.media = { kind, url }`. Use `TIME_LIMITS` for the time select.

**Print** - `GET /api/games/:id`, render rounds/categories/cards with answers. base.css has `@media print` resets.

## 12. common.js reference

```js
import {
  api, ApiError, uploadFile, serverInfo, maxUploadBytes, uploadLimitText, authStatus, loginUrl,
  subscribe, hostEventsUrl, playerEventsUrl, hostAction, playerAction, liveEpoch, liveEsig, noteLiveState, noteLiveEpoch,
  syncClock, serverTime, timerRemainingMs, timerFraction, formatClock,
  savePlayer, loadPlayer, clearPlayer, saveHostSession, loadHostSession, clearHostSession,
  escapeHtml, sanitizeRich, renderRich, richToText, isCardEmpty, formatPoints,
  avatarSvg, teamAvatarHtml, qrSvg, sfx, youtubeId, mediaElement, applyTheme,
  wordmarkHtml, markSvg, confetti, toast, openModal, confirmDialog, toggleFullscreen,
  TIME_LIMITS, DEFAULT_TIME_LIMIT, THEMES, MAX_COLUMNS, MAX_ROWS,
} from '/js/common.js';
```

| export | signature / returns | notes |
| --- | --- | --- |
| `api(path, {method, body, authRedirect = true, retry = true, fastRetry = false, maxRetryMs = 0})` | `Promise<json>` | JSON in/out; throws `ApiError(status, message, data)`; status 0 = network error. On `401 {auth:true}` goes to `/login?next=...` (unless `authRedirect: false`). For `/api/sessions/...` a `503 {retry:true}` is sent again after 120-350 ms, up to 25 tries (*(blob)*; never happens elsewhere). `fastRetry`: the first 5 waits are 0-25 ms; `maxRetryMs`: no retry once that long has passed since the first try (`playerAction` uses both for buzzes: 1500 ms) |
| `uploadFile(file)` | `Promise<"/uploads/...">` | raw upload with the file's MIME type; checks `maxUploadBytes()` client-side first (25 MB, hosted 4 MB) |
| `serverInfo()` | `Promise<info \| null>` | `GET /api/info`, once per page |
| `maxUploadBytes()` / `uploadLimitText()` | number / `"4 MB"` | from the last `serverInfo()` (default 25 MB) |
| `authStatus()` | `Promise<{hosted, claimed, authed}>` | `GET /api/auth`; never redirects |
| `loginUrl(next?)` | string | `/login?next=<current page>` |
| `subscribe(url, onState, onStatus, opts?)` | `{ close(), reconnect(), live(), whenLive(ms) }` | onStatus(`'connecting'` (first connect) / `'open'` (a state arrived after a gap) / `'reconnecting'` (only after 3 s without a state) / `'fatal'`, info). Auto-reconnects (backoff to 10 s, and on tab becoming visible); after any stream error it closes the EventSource and reconnects itself, so `opts.params()` is always read again (the browser's own reconnect would reuse the old URL). Silent reconnects: `bye` at once, `retry` with back-off (150-400 ms while a state arrived in the last 60 s or for the first 6, then up to 5 s, 15 s after 2 min without a state; 1-2 s for up to 10 min while `retry` says `away`), `need-snapshot` after `await opts.onNeedSnapshot(data)` (`true` = restored, reconnect within 200 ms; `'again'` = reconnect with back-off; `false` = nothing to restore -> `fatal` with `reason: 'no-snapshot'`, status 410). `opts.giveUpMs` (default 30 min, 3 min after a `results` state; 0 = never): only `retry` for that long -> `fatal` `expired`. `opts.params()` = query parameters added on every (re)connect (default: `epoch` + `esig` = highest seen for that code, *(blob)* only). `opts.events = { name: fn(data) }` for other events (`game`, `avatar`, `prove`). Stops after `fatal`. Calls `syncClock` and `noteLiveState`. `live()` = the current stream has delivered a state; `whenLive(ms)` resolves `true` once it has (`false` after `ms`). An action answer (`hostAction` / `playerAction`) with a higher epoch than the stream's states reconnects the stream *(blob)* |
| `hostEventsUrl(code, key)` / `playerEventsUrl(code, playerId, token, gid?)` | string | SSE URLs (`gid` *(blob)*, from the `/join` answer) |
| `hostAction(code, key, action)` | `Promise<{ok, state, ...}>` | adds `epoch`, `esig` *(blob)* |
| `playerAction(code, {playerId, token, gid?}, action)` | `Promise<{ok, state, ...}>` | adds `epoch`, `esig`, `gid` *(blob)*. For `buzz` send `cardId` + `buzzSeq`; retried fast, for at most 1.5 s |
| `liveEpoch(code)` / `liveEsig(code)` / `noteLiveState(view)` / `noteLiveEpoch(code, n, esig)` | number / string or null | highest epoch seen per game code and its tag (null outside blob mode) |
| `serverTime()` | ms | `Date.now()` corrected by the last `serverNow` |
| `timerRemainingMs(timer)` | ms or null | null = unlimited |
| `timerFraction(timer)` | 0..1 | 1 when unlimited |
| `formatClock(ms)` | `"1:05"` | `"∞"` for null |
| `savePlayer/loadPlayer/clearPlayer(code[, creds])` | | localStorage `buzzboard.player.<code>` |
| `saveHostSession/loadHostSession/clearHostSession(gameId[, info])` | | localStorage `buzzboard.host.<gameId>` |
| `escapeHtml(s)` | string | for every untrusted string you put in innerHTML (team names!) |
| `sanitizeRich(html)` / `renderRich(el, html)` | | same rules as the server (b,i,sup,sub,br) |
| `richToText(html)` | string | |
| `isCardEmpty(card)` | bool | |
| `formatPoints(n)` | `"1,200"`, `"−200"` | |
| `avatarSvg(seed)` | SVG string | deterministic friendly face |
| `teamAvatarHtml(team, size?)` | `<span class="avatar">` string | photo if `team.avatarUrl`, else face from `team.name` |
| `qrSvg(text, {margin, dark, light, ecLevel, title})` | SVG string (`class="qr"`) | needs `/vendor/qrcode.js` loaded |
| `sfx` | object | `sfx.buzz() .correct() .wrong() .tick() .timeup() .reveal() .fanfare()`, `sfx.play(name)`, `sfx.muted`, `sfx.setMuted(bool)`, `sfx.toggleMute()`, `sfx.onMuteChange(cb)`, `sfx.unlock()`. WebAudio-synthesised; mute persisted in localStorage `buzzboard.muted`. Audio unlocks on first click/keypress |
| `youtubeId(url)` | id or null | |
| `mediaElement(media, {autoplay, audioOnly, controls})` | DOM node or null | image -> `<img>`; upload video -> `<video>`; YouTube video -> iframe (youtube-nocookie); music (or audioOnly) -> `.media-music` box with `<audio>` or a hidden YouTube player + Play/Pause button. Every node has `node.stopMedia()` - call it when the card closes. Audio/video nodes also have `node.replayMedia()`: restarts from the start and returns the seconds rewound (null for YouTube, which can't report it) |
| `applyTheme(game, el=body)` | | sets `theme-default`/`theme-winter` and `has-custom-bg` + `--custom-bg` |
| `wordmarkHtml({size})` / `markSvg()` | string | brand |
| `confetti(target?, {count, duration, colors})` | `stop()` | target = canvas, container (position it relatively) or nothing (full screen). No-op with reduced motion |
| `toast(message, {kind:'info'|'success'|'error', ms})` | element | |
| `openModal({title, body, actions:[{label, value, kind}], dismissible})` | `Promise<value|null>` | body = text or Node |
| `confirmDialog(message, {title, okLabel, cancelLabel, danger})` | `Promise<bool>` | |
| `toggleFullscreen(el?)` | | |
| `TIME_LIMITS` | `[10,20,30,60,120,180,0]` | label 0 as "No limit" |
| `THEMES` | `[{id:'default', name:'Night stage'}, {id:'winter', name:'Winter'}]` | |

Example:

```js
import { api, subscribe, hostEventsUrl, hostAction, qrSvg, escapeHtml, teamAvatarHtml, formatPoints, applyTheme, toast } from '/js/common.js';
const { code, hostKey } = await api('/api/sessions', { method: 'POST', body: { gameId, mode: 'phones' } });
subscribe(hostEventsUrl(code, hostKey), (s) => {
  applyTheme(s.game);
  qrBox.innerHTML = qrSvg(s.joinUrl);
  teamList.innerHTML = s.teams.map((t) => `<span class="chip">${teamAvatarHtml(t, 28)} ${escapeHtml(t.name)} <span class="points">${formatPoints(t.score)}</span></span>`).join('');
}, (status, info) => { if (status === 'fatal') toast(info.error, { kind: 'error' }); });
startBtn.onclick = () => hostAction(code, hostKey, { type: 'start' }).catch((e) => toast(e.message, { kind: 'error' }));
```

## 13. base.css reference

The full class list with one-line descriptions is the comment at the top of `public/css/base.css`. Summary:

- **Tokens** (`:root`): `--ink #141633`, `--ink-2 #23265a`, `--amber #ffb627`, `--coral #ff5d73`, `--mint #2fd6a0`,
  `--paper #fbf9ff`, `--berry`, `--on-stage`, `--on-stage-soft`, `--text`, `--text-soft`, radii `--radius-sm 10px`,
  `--radius 16px`, `--radius-lg 24px`, `--press 3px`, `--font`, `--font-num`, `--ease-pop`.
- **Themes**: `body.theme-default`, `body.theme-winter` (snow, pines, lights, ground; berry `.category-head` with
  snow caps), `body.has-custom-bg`. Scene layers use `body::before/::after` - do not use those pseudo-elements on
  `<body>` yourself and do not give `<body>` a transform/opacity/z-index.
- **Buttons**: `.btn` + `.btn-primary | .btn-secondary | .btn-success | .btn-danger | .btn-ghost`, sizes `.btn-sm | .btn-lg | .btn-xl`,
  `.btn-icon`, `.btn-block`, phone buzzer `.btn-buzz` (+ `.is-active`, `.is-locked`).
- **Forms**: `.field`, `.field-label`, `.field-hint`, `.field-error`, `.input`, `.select`, `.textarea`, `.input-code`, `.checkbox`, `.segmented`.
- **Surfaces**: `.card` (paper, dark text), `.panel` (dark translucent), `.divider`.
- **Chips etc.**: `.chip` (+ `.chip-active | .chip-correct | .chip-wrong | .chip-muted | .chip-offline`), `.badge` (+ `.badge-dd | .badge-live`),
  `.avatar` (`--avatar-size`), `.points`.
- **Board**: `.board` (`style="--cols:5"`), `.category-head`, `.tile` (+ `.tile-used | .tile-empty | .tile-dd`), `.round-tabs` / `.round-tab.is-on`.
- **Timer**: `.timer-bar` (`style="--fraction:.4"`, `.is-low`), `.timer-text`.
- **Media**: `.media`, `.media-image`, `.media-video`, `.media-youtube`, `.media-music`, `.media-hidden-player`, `.qr`.
- **Overlays**: `.modal-backdrop`, `.modal`, `.toast-stack`, `.toast`, `.confetti-canvas`, `.spinner`, `.status-pill` (`.is-ok|.is-warn|.is-bad`).
- **Utilities**: `.stack`, `.row`, `.row-wrap`, `.row-between`, `.gap-0..4`, `.grow`, `.center`, `.text-center`, `.muted`, `.small`, `.big`,
  `.huge`, `.bold`, `.mt-1..4`, `.mb-1..4`, `.p-2..4`, `.hidden`, `.invisible`, `.sr-only`, `.truncate`, `.nowrap`, `.scroll-y`,
  `.full-height`, `.w-100`, `.anim-pop`, `.anim-fade`, `.anim-shake`, `.anim-pulse`, layout `.page`, `.page-narrow`, `.topbar`,
  brand `.wordmark`.

```html
<body class="theme-winter">
  <header class="topbar"><span id="brand"></span><button class="btn btn-ghost btn-sm">Mute</button></header>
  <main class="page">
    <div class="board" style="--cols:4">
      <div class="category-head">Animals</div> ...
      <button class="tile">100</button> <button class="tile tile-used" disabled></button> ...
    </div>
    <div class="timer-bar is-low" style="--fraction:.2"></div>
  </main>
</body>
```

## 14. Changelog

**Blob mode hardening**
- The Vercel entry (`api/index.js`) starts the live loops (250 ms timer tick, 15 s heartbeat); blob mode also applies a
  due timer before every change, attach, status check and ping. A buzz after a question's time ran out gets `409`.
- `subscribe()` reconnects by itself after any stream error, with fresh parameters (no stale `epoch`/`rev`/`sepoch`).
  Retries stay at 150-400 ms while a state arrived in the last 60 s. The host page orders states by `(epoch, rev)`
  and reconnects when a stream serves an older copy.
- *(blob)* An instance never attaches a host stream while its copy is older than a snapshot the host proved to hold
  (`/ping` gains `sepoch`). New lease: no ping with the instance's own `aid` for 30 s -> `retry` until proven again,
  new host-stream event `prove`. The host page bursts pings when its epoch goes up or on `prove`.
- *(blob)* When the last host stream on an instance ends, its phones get `bye` at once (not after 5 s).
- *(blob, round 2)* `GET /api/sessions/:code` answers also carry `epoch` and `esig`; new phone stream event `away`.
- *(blob, round 2)* Phones get that `bye` 1.5 s after the host stream ended, and only if it is not back by then. A
  lease-out keeps the open phone streams and answers new ones `retry { away: true }` (pages then poll every 1-2 s);
  the instance gives the game up 2 minutes later. `prove` is sent from half the lease on; host actions carry `aid`
  (proof for the lease; another attachment's `aid` -> `503 retry`) and wait while the host stream reconnects. Host
  states gain `base`; `/restore` gains `rebase: { aid }`. Ping bursts go out in one tick. Buzz retries: 0-10 ms, then
  30-80 ms, for up to 1.5 s. An action answer with a newer epoch reconnects the page's stream.
- Buzz: `cardId` + `buzzSeq` (new card view field) -> `409 "That question has closed"` on mismatch; a teammate's
  buzz while the own team answers -> `200 { first: false, teamAnswering: true }`. Buzz POSTs retry fast (0-25 ms x 5)
  and for at most 1.5 s (`api()` options `fastRetry`, `maxRetryMs`).
- *(blob)* Editor pacing 20 s debounce / 2 min cap / 60 s minimum gap (`saveMinGapMs` in `/api/info`), "Unsaved
  changes" + "Save now"; automatic retries stop after 3 failures or a storage-limit answer. Blob quota / suspension /
  rate-limit errors answer `503 { error, storage: "limit" | "busy" }`. Passcode checks reuse the data.json read of the
  same request (no extra Blob read per save).

**Blob mode (Vercel Blob + host-authority live games)**
- New third mode, *(blob)*: on when `BLOB_READ_WRITE_TOKEN` is set and no Redis credentials are (Redis wins).
  Games and the passcode in one private blob `bb/data.json` (conditional writes), uploads in `bb/uploads/`, live games
  in function memory. Same endpoints and passcode UX as Redis mode; the cookie key is derived from the Blob token
  and the passcode salt (changing the passcode signs everyone out).
- `GET /api/info` gains `mode`, `saveDebounceMs`, `saveMaxWaitMs` (all modes; blob 5000 / 20000, others 700 / 0).
  The editor follows them and still saves at once on Play / Preview / Print / Back / leaving the page.
- *(blob)* `POST /api/sessions` also answers `snapshot` and `game`.
- *(blob)* New `POST /api/sessions/:code/restore` and `POST /api/sessions/:code/ping`; new answer
  `503 { error: "Reconnecting…", retry: true }` on every live endpoint of an instance that does not hold the game.
- *(blob)* New stream events: `retry` (reconnect with back-off: 150-400 ms at first, up to 5 s / 15 s), `need-snapshot`
  (host only: restore, then reconnect), `game` and `avatar` (host only). New stream query parameters `epoch` and
  `esig` (both roles), `gid` (player), `rev`, `sepoch`, `ghash` (host).
- *(blob)* Views gain `rev`, `epoch` and `esig`; host views also `snapshot` and `attachId` (never sent to phones).
  Clients send the highest `epoch` seen and its `esig` with every live request (`"epoch"`/`"esig"` in bodies,
  `?epoch=&esig=` on GETs and streams). Only a tagged epoch (or one sent with the host key) makes an instance step down.
- *(blob)* `POST /join` also answers `gid`; phones send it back (`gid`) so two games with the same code on different
  instances answer `retry` instead of "team is gone". `/restore` answers `esig` too, refuses snapshots older than 6 h
  (`410`) and replaces a different game with the same code only after 10 minutes without its host.
- *(blob)* `/uploads/*` also sends `CDN-Cache-Control: public, max-age=31536000, immutable`. Upload names carry a
  12-hex server tag; untagged / wrongly tagged names are `404` without a Blob read (404s: `CDN-Cache-Control:
  public, max-age=60`).
- *(blob)* Editor: no save on window blur; a `401` while saving keeps the edits and asks to sign in again in a new tab
  (saving resumes when the window gets focus back) instead of jumping to `/login`.
- common.js: `api()` retries `retry: true` answers on `/api/sessions/...`; `subscribe()` gets `opts`
  (`params`, `onNeedSnapshot`, `events`), handles `retry` / `need-snapshot`, reports `'reconnecting'` only after 3 s
  without a state and `'connecting'` only for the first connect, never leaves an older EventSource open, takes
  `opts.giveUpMs`, and returns `reconnect()` too; new `liveEpoch`, `liveEsig`, `noteLiveState`, `noteLiveEpoch(code, n, esig)`;
  `playerEventsUrl(code, playerId, token, gid?)`; team photos that fail with a blob-mode game are retried a few times.
  None of this changes anything in local or Redis mode (they never send `retry`, `epoch` or snapshots).

**Hosted mode (Vercel + Upstash Redis)**
- New: `GET /api/auth`, `POST /api/auth/setup | login | logout | change` and the `401 { error, auth: true }` answer
  for host-only calls on the hosted site (section 4, "Host passcode"). New page `/login`.
- `GET /api/info` gains `hosted` and `maxUploadBytes`; hosted: `lanUrls: []`, `port: null`, `preferredUrl` = public origin.
- Uploads: hosted cap 4 MB; hosted `/uploads/*` are cached as immutable.
- Event streams: new `bye` event (reconnect at once, silently); first line is a `: open` comment; hosted `retry: 1000`;
  `Cache-Control: no-cache, no-transform`.
- common.js: `serverInfo`, `maxUploadBytes`, `uploadLimitText`, `authStatus`, `loginUrl`; `api()` redirects to
  `/login` on `401 {auth:true}`; `subscribe()` handles `bye`.
- Hosted mode applies a due timer expiry right before every action (it has no always-on tick loop), so there a buzz
  that arrives after the clock ran out is refused. Local mode keeps its 250 ms tick and does not do this.
- Hosted: an action that cannot finish its database writes safely within the session lock answers
  `503 { error: "The game is busy right now. Try again." }` and changes nothing.
- Local mode is unchanged apart from the additive fields above and the stream headers / `: open` comment.

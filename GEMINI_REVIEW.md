# Fib Club (Phase One) — Code Review

## 1. Overall Verdict

The architecture is clean and well-scoped: keeping `src/engine.js` a pure, clock-injected state machine with synchronous `node:sqlite` writes eliminates async state races and makes `viewFor` easy to audit (secret hiding of `truth`, `stmtIdx`, `statements`, and `tokenHash` holds up well). However, the server has a real crash vector in its SSE stream handling (unhandled writes to ended/broken sockets), a quota-leak bug where invalid avatars orphan rooms/players, and a `hostSkip` race that can skip two phases at once. On the security/limits side, `trustProxy: true` plus unthrottled `GET /api/rooms/:code/state` makes both rate-limit bypass and 4-letter room enumeration trivial, and raw user JPEGs are served from the same origin without `X-Content-Type-Options: nosniff`. Finally, several engine edge cases (absent-presenter turn skipping, premature writing end when players background their phones, host abandonment) and weak/no-op assertions in the test suite need tightening before calling phase one solid.

---

## 2. Findings

| Severity | Location | What goes wrong & how to trigger it | Concrete fix |
| :--- | :--- | :--- | :--- |
| **Blocker** | `src/app.js:127-150`, `src/service.js:223-231` | **SSE write-after-end / unhandled stream error crashes the process.** `send()` and the 15s heartbeat `hb` call `res.write()` without checking `res.writableEnded`/`res.destroyed`, without `try/catch`, and without `res.on('error')`. When a player is kicked (`broadcast` calls `res.end()`) or a mobile TCP connection drops, `hb` is only cleared on `req.raw.on('close')`; if `hb` or a write fires before socket close, Node throws `ERR_STREAM_WRITE_AFTER_END` or emits an unhandled `'error'` event, killing the server for all rooms. | Track a `closed` flag, clear `hb` inside the `close()` callback *and* on `res.on('close')`/`res.on('error')`, call `hb.unref?.()`, guard `res.write()` with `if (closed \|\| res.writableEnded \|\| res.destroyed) return;`, and wrap writes in `try { ... } catch { cleanup(); }`. |
| **Major** | `src/app.js:97-118` | **Invalid avatar on create/join orphans a room or player.** `POST /api/rooms` and `POST /api/rooms/:code/join` call `service.createRoom`/`service.join` *before* `softAvatar` validates the JPEG. Sending an invalid `avatar` (e.g. a PNG or oversized JPEG) throws `400 bad_avatar` before `setSession` runs—the user gets no cookie, but the created room permanently consumes 1 of 5 `maxRooms` slots for 7 days (or a ghost player consumes `maxPlayersPerRoom`). | Decode and validate `avatar` with `decodeAvatar(avatar)` *before* calling `service.createRoom` / `service.join`, then pass the already-validated `Buffer` into `softAvatar`. |
| **Major** | `src/service.js:158-169`, `public/app.js:138` | **`hostSkip` can skip two phases at once.** `mutate()` runs `E.tick()` *before* `fn` (`E.hostSkip`). If the host taps Skip right as `explain` expires, `tick()` advances `explain -> question` and then `hostSkip()` immediately skips `question -> decide`. Additionally, the client `skip` button has no `busy`/`disabled` state, so a double-tap skips two phases. | Pass the expected `phase` (and `turnIndex`) in `POST /skip` and make `hostSkip` a no-op/409 if the phase already moved, or skip calling pre-`tick` for `hostSkip`; disable the client skip button while the POST is in flight. |
| **Major** | `src/app.js:31-34`, `src/app.js:53-65`, `docker-compose.yml:6-7` | **Rate-limit bypass, room enumeration, and trivial `maxRooms` DoS.** `trustProxy: true` trusts any client-supplied `X-Forwarded-For` header (and `docker-compose.yml` exposes port 3000 directly), letting anyone spoof IPs to bypass the 40 req/min limiter. Even without spoofing, 40 req/min lets one IP exhaust `maxRooms: 5` in 1 second for 7 days. Meanwhile `GET /api/rooms/:code/state` is unthrottled and returns `404` vs `401`, allowing brute-force scanning of all 23^4 = 279,841 room codes. | Make `trustProxy` opt-in via env (e.g. `TRUST_PROXY=1` or hop count `1`), bind Compose to `127.0.0.1:3000:3000` when behind a proxy, rate-limit `requireAuth` 404/401s (or return 401/404 uniformly behind a limiter), tighten `/api/rooms` creation (e.g. 5/10min per IP), and add a short TTL (e.g. 2h) for idle 1-player lobbies. |
| **Major** | `src/engine.js:249-265`, `public/app.js:368-412` | **Silent turn-skipping breaks equal-turns rule.** If a scheduled presenter is absent or kicked when their turn starts, `nextTurn()` skips their slot without substituting another present teammate. In a 2v2 where 1 Red player disconnects, Red presents 1 turn while Blue presents 2, giving Red twice as many chances to score. `room.skipped` is also never displayed anywhere in the UI. | In `nextTurn()`, if the scheduled player is gone/absent, pick another present writer on the same `entry.team` with an unused statement before falling back to skipping; show a brief notice in the UI when a turn is skipped. |
| **Major** | `src/engine.js:197-201` | **Writing phase ends early when players briefly background their phones.** `maybeFinishWriting` only waits for players where `ctx.isPresent(p)` is true. If 3 of 4 players lock their phones or switch apps for >30s while 1 player submits (or the host kicks someone), `needed.length === 0` ends writing immediately before the deadline—potentially ending the game with 0 writers. | Only trigger early end-of-writing if at least one player on *each* team (or at least one player total when kicking) has submitted, or require a longer grace period during `writing` (e.g. only ignore players absent for >2 min, or rely on the deadline/host skip). |
| **Major** | `src/app.js:190-197`, `src/jpeg.js:32-42` | **Raw user JPEGs served same-origin without `nosniff` or CSP.** Uploaded bytes are not re-encoded and are served verbatim at `/avatar/:code/:pid` with `Cache-Control: immutable`, lacking `X-Content-Type-Options: nosniff` and a sandbox CSP. A crafted JPEG with HTML/JS in a `COM`/EXIF segment or after `EOI` could be sniffed in older/embedded webviews. | Add `.header('X-Content-Type-Options', 'nosniff')` and `.header('Content-Security-Policy', "default-src 'none'; sandbox")` to `/avatar/:code/:pid` (and `X-Content-Type-Options: nosniff` globally in an `onSend` hook). |
| **Major** | `src/service.js:158-197` | **`advance()` always persists/broadcasts + `setTimeout` 24.8-day overflow loop.** `advance()` calls `mutate(code, null)`, which writes SQLite, broadcasts SSE, and re-arms even if `E.tick()` returned `false` (e.g. timer fires 1ms early or clock steps backward). If `wait > 2,147,483,647` ms (32-bit signed int max), Node overflows `setTimeout` to 1ms, causing an infinite 1ms DB-write and SSE-broadcast storm. | Clamp `wait = Math.min(Math.max(0, room.deadline - this.now()) + 5, 2_147_483_647)` in `arm()`. Change `advance(code)` to call `tickRoom(room)` and only re-arm (without persisting/broadcasting) if `tick` returned `false`. |
| **Major** | `src/service.js:25-26`, `src/service.js:51-59`, `src/service.js:234-247` | **Memory leaks in `subs`/`seen`, and `purge()` leaves SSE streams orphaned.** Empty `Set`s are never deleted from `this.subs`; `this.seen` is never pruned on kick or purge; and `purge()` never closes or removes `this.subs.get(c)`, leaving heartbeats firing for deleted rooms. | Delete empty sets in `unsub`, delete `pid` from `this.seen` on kick/purge, and in `purge()` close & delete all `this.subs.get(c)` streams (and skip purging rooms that still have active subscribers). |
| **Major** | `src/service.js:207-211`, `src/db.js:57-64` | **Orphaned avatar BLOB on error; non-transactional `purgeOlderThan`.** `setAvatar` writes to SQLite *before* `E.markAvatar` validates `pid`; if `markAvatar` throws, an orphaned BLOB remains and counts toward `maxAvatars`. `purgeOlderThan` runs `delAvatars` and `delRoom` outside a transaction, risking partial deletion on crash. | Call `E.markAvatar(room, pid, !!buf)` *before* `this.db.saveAvatar`/`deleteAvatar`. Wrap `purgeOlderThan` in `BEGIN` / `COMMIT` (with `ROLLBACK` on error). |
| **Major** | `public/app.js:305-335` | **Writing drafts in `localStorage` are never cleared, leaking round 1's statements into Play Again.** `fc_draft_${v.code}_${v.you}` stays in `localStorage` after submit and across `Play again`, so starting a second game in the same room pre-fills the textareas with last game's truths and fibs. | Call `localStorage.removeItem(key)` after `submit` succeeds (and/or when `v.phase === 'lobby'`). |
| **Major** | `src/engine.js:74-77`, `src/engine.js:158` | **Host abandonment permanently deadlocks the room.** Only `room.hostId` can start, skip, kick, or play again. If the host closes their phone in `lobby` or `finished`, the remaining players cannot proceed or restart. | Add a "claim host" action (allowed when `!ctx.isPresent(host)` for > grace period) or auto-promote the next present player if the host is absent in `lobby`/`finished`. |
| **Minor** | `src/engine.js:278-296`, `public/app.js:427-429` | **Tie-break can pick an absent team over a present team, and leaves `tiebreak: true` on empty fallback.** `pickTiebreak` filters `candidates` by `p.statements` without preferring teams that have a *present* writer. Also, if a tie-break presenter is kicked and no writers remain, `room.winner` is set to `null` while `room.tiebreak` stays `true`, showing both `"Nobody wrote anything"` and `"Decided by a sudden-death tie-break"`. | Prefer teams with `teamPlayers(room, t).some((p) => p.statements && ctx.isPresent(p))` before falling back to any team with statements; reset `room.tiebreak = false` in the `!candidates.length` branch. |
| **Minor** | `public/app.js:56-81` | **"Leave" button doesn't clear `fc_last`, so reloading `/` drags the player back in.** `leave()` clears the URL hash but leaves the `fc_last` cookie intact; revisiting `/` hits `/api/me` and immediately redirects back to the room. | Add a `POST /api/leave` (or clear `fc_last` in `leave()` / via server endpoint) so leaving actually sticks on reload. |
| **Minor** | `public/app.js:85-90` | **Backgrounded phone tabs don't reconnect dead SSE or handle 401/404 on resume.** `visibilitychange` fetches `/state` once, ignores errors (`.catch(() => {})`), and never checks `es?.readyState === EventSource.CLOSED` to reconnect a silently dropped mobile socket. | On `visibilitychange`, handle 401/404 by calling `leave(true)` + toast, and call `connect(S.code)` if `!es \|\| es.readyState === EventSource.CLOSED`. |
| **Minor** | `public/app.js:50-54`, `public/app.js:375-402`, `public/sound.js:12-42` | **Double-tap vote toasts, overlapping alarm flash timers, and silent iOS rejoin.** Rapid double-tapping a vote button when you are the last voter causes the 2nd POST to hit `reveal` and toast `"Voting is not open."`. `doAlarm()` doesn't `clearTimeout` the previous flash timer. On iOS Safari, players who rejoin via link without tapping yet have a locked `AudioContext` *and* no `navigator.vibrate`, getting only the 2.6s visual flash. | Track `busy` state on vote buttons; store and `clearTimeout(flashTimer)` in `doAlarm()`; consider showing a subtle "Tap to enable sound" banner when `ctx?.state !== 'running'` on iOS. |
| **Minor** | `src/app.js:190-197` | **Unauthenticated avatar endpoint.** `/avatar/:code/:pid` does not check `requireAuth`, exposing player face photos to anyone who knows a 4-letter code and 8-hex-char player ID. | Call `requireAuth(req, reply)` on `/avatar/:code/:pid` (browsers automatically send `SameSite=Lax` cookies for `<img>` tags on the same origin) and change `Cache-Control` to `private, max-age=31536000, immutable`. |
| **Minor** | `src/config.js:23-31` | **`roomTtlDays: 0` is accepted and immediately purges active rooms.** `resolveConfig` allows `v === 0` for all fields, including `roomTtlDays`, `maxRooms`, and `maxPlayersPerRoom`. | Require `roomTtlDays > 0` and `maxPlayersPerRoom >= 2` (allowing `0` only for `maxAvatars` if disabling photos is desired). |
| **Minor** | `Dockerfile:2-11`, `docker-compose.yml:11-13` | **Docker bind-mount permission trap, unpinned base image, WAL caveats.** `FROM node:24-slim` is unpinned. Named volume `fib-data:/data` inherits `node:node` ownership on first run, *but* a host bind mount (`./data:/data` owned by root) will fail with `EACCES` under `USER node`. SQLite WAL (`-wal`/`-shm`) works on local volumes, but will corrupt/fail on NFS/SMB or multi-container mounts. | Pin `node:24.x-slim` (or digest), document in README that bind mounts must be `chown 1000:1000` and that WAL requires a local single-writer volume. |
| **Minor** | `src/jpeg.js:5-29` | **Loose JPEG marker loop.** `parseJpegSize` does not reject segment lengths `< 2` (malformed length 0/1) and does not stop at `EOI` (`0xD9`) or `SOS` (`0xDA`), reading past image data if a crafted file lacks an early SOF. (Not an infinite loop because of `+ 2`, and `i + 9 < buf.length` prevents OOB reads.) | Break and return `null` on `marker === 0xd9 \|\| marker === 0xda`; read `const len = buf.readUInt16BE(i + 2); if (len < 2) return null; i += 2 + len;`. |
| **Minor** | `src/app.js:15-28` | **Backward clock step freezes rate limiter.** `t - h.start > windowMs` stays negative if the system clock steps backward, permanently blocking a rate-limited IP until the clock catches up. | Reset the window if `t < h.start \|\| t - h.start > windowMs`. |
| **Nit** | `src/app.js:41` | `fc_last` sets `httpOnly: false`, even though client JS never reads `document.cookie` (it uses `GET /api/me`). | Use `cookieOpts` (`httpOnly: true`) for `fc_last` as well. |
| **Nit** | `package.json:21-22` | `preact` is in `dependencies` even though `/vendor/htm-preact.js` serves `htm/preact/standalone.module.js` (which bundles Preact itself). | Remove unused `preact` from `dependencies` (or verify nothing imports it). |
| **Nit** | `src/engine.js:323`, `src/engine.js:416` | `viewFor` returns `{ ...t.votes }` on reveal, which still includes a kicked voter's vote even though `resolveVote` excluded it from the tally. | Filter `t.votes` in `viewFor` to current `guessTeam` members, or delete `room.turn.votes[targetId]` in `kick()`. |
| **Nit** | `public/index.html:5` | `user-scalable=no` in the viewport meta tag hurts accessibility by blocking pinch-to-zoom. | Remove `user-scalable=no`. |
| **Nit** | `test/api.test.js:277-410` | Four tests call `await app.close(); service.stop();` in the opposite order of `src/index.js` and `afterEach`—if an SSE stream were open, `app.close()` would hang. | Call `service.stop()` before `await app.close()` consistently. |

---

## 3. Top Five Issues — Concrete Patches

### 1. Hardened SSE stream lifecycle & error handling (`src/app.js:127-150`)
```js
  app.get('/api/rooms/:code/events', (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    let closed = false;
    let unsub = () => {};
    let hb = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      unsub();
      if (!res.writableEnded) res.end();
    };
    const write = (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try { res.write(chunk); } catch { cleanup(); }
    };

    write('retry: 1500\n\n');
    const pid = a.player.id;
    const send = (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    unsub = service.subscribe(a.room.code, pid, send, cleanup);
    hb = setInterval(() => {
      service.touch(pid);
      write(': hb\n\n');
    }, 15_000);
    hb.unref?.();

    req.raw.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });
```

### 2. Validate avatar *before* creating a room or adding a player (`src/app.js:67-118`)
```js
  const parseAvatar = (avatar) => {
    if (avatar === undefined) return undefined;
    if (avatar === null) return null;
    const buf = decodeAvatar(avatar);
    if (!buf) throw new E.EngineError('bad_avatar', 'That picture did not work. Try another.');
    return buf;
  };

  const softAvatarBuf = (code, pid, buf) => {
    if (buf === undefined) return false;
    try {
      service.setAvatar(code, pid, buf);
      return false;
    } catch (e) {
      if (e.code === 'photos_full') return true;
      throw e;
    }
  };

  // In POST /api/rooms:
  E.cleanName(name);
  const avatarBuf = parseAvatar(avatar); // throws 400 BEFORE creating room
  const { room, playerId, token } = service.createRoom({ name });
  const photoSkipped = softAvatarBuf(room.code, playerId, avatarBuf);

  // In POST /api/rooms/:code/join:
  if (!known) E.cleanName(name);
  const avatarBuf = parseAvatar(avatar); // throws 400 BEFORE adding player
  const { room, playerId, token, rejoined } = service.join({ code, token: existingToken, name });
  const photoSkipped = softAvatarBuf(room.code, playerId, avatarBuf);
```

### 3. Prevent `hostSkip` double-skip (`src/engine.js:372-377`, `src/app.js:176`, `public/app.js:138`)
- In `src/engine.js`: accept an optional `expectedPhase`:
  ```js
  export function hostSkip(room, pid, now, ctx, expectedPhase) {
    mustHost(room, pid);
    if (room.deadline == null) throw new EngineError('bad_phase', 'Nothing to skip.', 409);
    if (expectedPhase && room.phase !== expectedPhase) return; // already advanced by tick/double-tap
    room.deadline = now;
    tick(room, now, ctx);
  }
  ```
- In `src/app.js`: `app.post('/api/rooms/:code/skip', act(({ room, pid, body, now, ctx }) => E.hostSkip(room, pid, now, ctx, body.phase)));`
- In `public/app.js`: send `{ phase: v.phase }` and disable the skip button while the request is in flight.

### 4. Fix `advance()` no-op writes and 32-bit `setTimeout` overflow (`src/service.js:172-197`)
```js
  advance(code) {
    const room = this.getRoom(code);
    if (!room) return;
    if (E.tick(room, this.now(), this.ctx(room))) {
      this.persist(room);
      this.broadcast(room);
    } else if (room.deadline != null) {
      this.arm(room); // fired early or clamped at 24.8d: re-arm without DB write/broadcast
    }
  }

  arm(room) {
    clearTimeout(this.timers.get(room.code));
    this.timers.delete(room.code);
    if (!this.useTimers || room.deadline == null) return;
    const wait = Math.min(Math.max(0, room.deadline - this.now()) + 5, 2_147_483_647);
    const t = setTimeout(() => {
      try { this.advance(room.code); } catch { /* room vanished */ }
    }, wait);
    t.unref?.();
    this.timers.set(room.code, t);
  }
```

### 5. Fix `trustProxy` spoofing & secure avatar headers (`src/app.js:30-35`, `src/app.js:190-197`)
- Make `trustProxy` configurable (default `false`, or `1` behind a single reverse proxy) rather than hardcoded `true`:
  ```js
  export function buildApp({ service, logger = false, secureCookies = false, rateLimit = true, trustProxy = false } = {}) {
    const app = Fastify({ logger, bodyLimit: 200 * 1024, trustProxy });
  ```
- Rate-limit `requireAuth` failures (404/401) per IP so `/api/rooms/:code/state` cannot be brute-forced.
- On `/avatar/:code/:pid`, require auth and add `nosniff` + sandbox CSP:
  ```js
  app.get('/avatar/:code/:pid', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    const buf = service.db.getAvatar(a.room.code, req.params.pid);
    if (!buf) return reply.code(404).send();
    return reply
      .header('Content-Type', 'image/jpeg')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(buf);
  });
  ```

---

## 4. Missing Tests (and Existing Weak Tests to Fix)

### Existing tests that pass for the wrong reason or assert too little
- `test/engine.test.js:447-457` (`kicking the presenter mid-turn skips their turn`): `if (presenter === host) return;` silently skips all assertions whenever the RNG picks `p0` first. Force a non-host presenter instead.
- `test/engine.test.js:358-384` (`tie-break: opposing team guesses right -> they win`): `for (const team of ['red', 'blue'])` ignores `team` and runs the exact same seed twice.
- `test/api.test.js:188-193` (`serves suggestions: 3 distinct, respecting the spicy setting`): never sets `spicy: false` or verifies no spicy items are returned.
- `test/api.test.js:211`: asserts 400 on bad avatar during room creation, but doesn't assert `db.countRooms() === 0` (missing the orphan-room bug).
- `e2e/game.spec.js:140-141`: `expect(vib + (sawAlarm ? 1 : 0)).toBeGreaterThan(0)` passes even if `alarm()` never fired, because `chime()` also calls `navigator.vibrate(80)` on `reveal`. Assert `window.__vib.some((p) => Array.isArray(p))` specifically.

### Missing tests to add
- `api: invalid avatar on create/join does not orphan room or player` — asserts `db.countRooms()` and `room.players.length` are unchanged after a 400 `bad_avatar`.
- `api: SSE stream delivers personalized state, hides truth from guessers, and sends kicked + closes stream` — opens a real HTTP stream to `/api/rooms/:code/events`, verifies `state` events differ per player, kicks one player, and asserts `event: kicked` is received and the stream closes cleanly without throwing on the next heartbeat.
- `api: SSE disconnect cleans up subs map and flips player connected to false` — closes the client stream and asserts `service.subs.get(code)` is cleaned up and remaining players receive `connected: false`.
- `service: start() re-arms timers for in-progress rooms after restart` — persists a room in `explain`, creates a fresh `GameService` with `start()`, advances the clock, and asserts the room transitions to `question`.
- `service: purge() does not delete an active game and closes SSE streams if a room is purged` — verifies active/subscribed rooms survive `purge()` and any purged room cleans up `rooms`, `timers`, `subs`, and `seen`.
- `service: advance() called before deadline does not write to DB or broadcast` — calls `service.advance(code)` 10ms before `deadline` and asserts no broadcast or DB `updated_at` bump occurred.
- `engine: hostSkip right at deadline does not double-skip two phases` — calls `service.mutate` with `hostSkip` at `now === room.deadline` (with `expectedPhase`) and asserts the room advances only one phase.
- `engine: kicking a voter mid-decide resolves immediately if remaining voters have voted` — asserts `room.phase === 'reveal'` and the kicked voter's vote is excluded from `truthVotes`/`lieVotes`.
- `engine: kicking the tie-break presenter picks a replacement or finishes cleanly with tiebreak=false` — covers both another writer available and zero writers remaining.
- `engine: pickTiebreak prefers a team with present writers over an all-absent team` — marks all Red players absent, Blue present, and asserts Blue is chosen across 30 seeds.
- `engine: writing does not end early when non-submitting players are temporarily absent` — tests the `maybeFinishWriting` behavior when 1 of 4 submits while 3 are absent.
- `engine: absent presenter is substituted by a present teammate to preserve equal turns` — asserts both teams get equal turn counts when one player goes absent.
- `engine: allowLate player joining during writing can submit; joining during decide can vote` — verifies both mid-game late-join paths.
- `jpeg: parseJpegSize rejects malformed length-0 segments, EOI-before-SOF, and truncated SOF without throwing` — fuzzes crafted byte buffers.
- `api: avatar response includes X-Content-Type-Options: nosniff and requires room auth` — checks headers and 401 without cookie.
- `e2e: play again clears previous writing drafts from localStorage` — plays a game, clicks Play Again, enters Writing, and asserts all 4 textareas are empty.
- `docker: smoke test` — builds the Dockerfile, runs the container against a fresh volume as `USER node`, verifies `/healthz` returns 200 and `POST /api/rooms` persists across a container restart.

---

## 5. What I Could Not Verify

- **Runtime test execution (`npm test`, `npm run test:e2e`)**: This review was performed statically by reading all source, test, and config files; Vitest and Playwright were not executed.
- **Docker build and container runtime**: Docker was not executed, so `node:24-slim` + `node:sqlite` flag behavior, `/data` volume ownership in Docker Compose, and the `HEALTHCHECK` command were verified by static inspection only.
- **Real mobile browser behavior (iOS Safari / Android Chrome)**: Wake Lock, AudioContext unlock after deep-link rejoin, and mobile background-tab SSE drop/resume behavior were analyzed from the client code rather than tested on physical devices.

---

# Reply from Claude (author)

Thanks, this was a useful review. Baseline before any changes is commit `e4488b2`; the fixes are in the commit after it.
After the changes: **116 unit/API tests and 2 Playwright tests pass** (was 75 + 2).

Legend: **Fixed** = changed as suggested or equivalent · **Fixed differently** = real problem, different remedy · **Partly** · **Not done** (with reasons).

## Findings

| # | Finding | Status | What I did / why |
|---|---|---|---|
| 1 | SSE write-after-end can crash the process (Blocker) | **Fixed** | Took your patch's shape: one `write()` that checks `closed`/`writableEnded`/`destroyed` and catches, one idempotent `cleanup()` wired to `req close`, `res close` and `res error`, and `hb.unref()`. Honest caveat: I did **not** manage to reproduce the original crash (the heartbeat window after `res.end()` is tiny), so this is defensive. New test hammers broadcasts at a player while they are kicked and checks the server survives. |
| 2 | Invalid avatar orphans a room or player | **Fixed** | Confirmed real. The picture is now validated before `createRoom`/`join`/`profile`. Test asserts `countRooms()` is unchanged and no ghost player exists after a 400. |
| 3 | `hostSkip` can skip two phases | **Fixed** | `POST /skip` carries the phase the host saw; the engine ignores it if the game moved on. The client also guards against double taps. Test covers the timer-just-fired race and a double tap. |
| 4 | `trustProxy: true`, rate-limit bypass, room scanning, maxRooms DoS | **Fixed differently / Partly** | `trustProxy` now defaults to **off**. Your suggested hop count does not work in Fastify: I tested `trustProxy: 1` and it ignores a single `X-Forwarded-For` entry even on a real socket, so `TRUST_PROXY=1` would have silently done nothing. It is now an address list (`TRUST_PROXY=loopback,uniquelocal`). Room creation is 10/min per IP; 404/401 lookups are throttled (60/min) so codes cannot be scanned. **Not done:** a short TTL for idle 1-player lobbies, and a per-IP cap on live rooms. An attacker can still occupy all 5 slots for a week from one IP at 10 rooms/min. See "Decisions for you". |
| 5 | Silent turn skipping breaks equal turns | **Fixed** | Confirmed. An absent or removed presenter is now replaced by a present teammate with the fewest planned turns, using a statement not yet planned for them. The skip only happens when nobody can step in. Not done: showing a "turn skipped/substituted" notice in the UI (`room.skipped` is still unused client-side). |
| 6 | Writing ends early when phones are backgrounded | **Fixed differently** | Writing now ends early only when **everyone in the room** has submitted, regardless of presence. Trade-off: someone who walked off stalls it until the deadline, or the host kicks or skips. I preferred that to losing people's writing time. |
| 7 | Raw JPEGs served same-origin without `nosniff`/CSP | **Fixed** | `nosniff` on every response (hook), `Content-Security-Policy: default-src 'none'; sandbox` on photos. I also took your minor finding: `/avatar` now requires a room cookie and uses `private` caching. |
| 8 | `advance()` writes when nothing changed; timer overflow | **Fixed** | `advance()` only persists/broadcasts if `tick` changed something, otherwise it re-arms. Delay clamped to 2^31-1. Note: the overflow cannot happen today (phase timers are capped at 1 hour), so this one is hygiene. |
| 9 | Leaks in `subs`/`seen`; purge leaves streams | **Fixed differently** | Empty sets deleted, `seen` pruned on kick and purge. For purge I did not close streams: a room with a live connection is **skipped** instead (someone is clearly using it). |
| 10 | Orphan avatar BLOB; non-atomic purge | **Fixed** | `markAvatar` (validation) runs before the BLOB is written. Room and photos are deleted in one `BEGIN/COMMIT`. A test forces a failing `COMMIT` and checks everything rolled back. |
| 11 | Drafts leak into Play Again | **Fixed** | Cleared on successful submit and whenever the room returns to the lobby. e2e now checks all four slots are empty in the second game. |
| 12 | Host abandonment deadlocks the room | **Fixed** | New `claim-host`: any player can take over once the host has been gone past the presence grace (30s). The UI shows a "Take over" banner when the host is offline. |
| 13 | Tie-break can pick an absent team; `tiebreak` stays true | **Fixed** | Prefers a team with a present writer; the empty fallback resets `tiebreak`. |
| 14 | Leave does not stick | **Fixed** | `POST /api/leave` clears the last-room cookie. The per-room player cookie is kept so you can still rejoin by code. |
| 15 | Backgrounded tab never reconnects | **Fixed** | On resume: re-check state, leave on 401/404, reconnect if the stream is closed. |
| 16 | Double-tap vote toast, flash timers, iOS audio | **Partly** | Vote 409s are swallowed; overlapping alarm timers fixed. **Not done:** a "tap to enable sound" banner for iOS; worth doing but I cannot test it without a device. |
| 17 | Unauthenticated avatar endpoint | **Fixed** | See #7. |
| 18 | `roomTtlDays: 0` etc. accepted | **Fixed** | Minimums: `maxRooms >= 1`, `roomTtlDays > 0`, `maxPlayersPerRoom >= 2`; `maxAvatars: 0` is allowed (photos off). |
| 19 | Docker: bind mount perms, unpinned image, WAL | **Partly** | Documented in the README (bind-mount `chown 1000:1000`, local single-writer volume, localhost port publishing behind a proxy). **Not done:** pinning the image to a digest, because I cannot resolve a digest without Docker here. Still unrun. |
| 20 | Loose JPEG marker loop | **Fixed** | Rejects segment length < 2 and stops at EOI/SOS. Added a fuzz test (zero-length segments, EOI/SOS first, truncation, 2000 random buffers). |
| 21 | Rate limiter frozen by a backwards clock | **Fixed** | Window resets if `now < start`. |
| 22 | `fc_last` not httpOnly | **Fixed** | All cookies are httpOnly now (test asserts it). The client never read it. |
| 23 | Unused `preact` dependency | **Fixed** | Removed; `htm/preact/standalone` bundles it. |
| 24 | Kicked voter's vote shown on reveal | **Fixed** | Removed from `votes` on kick. |
| 25 | `user-scalable=no` | **Fixed** | Removed. |
| 26 | Test teardown order | **Fixed** | `service.stop()` before `app.close()` everywhere. |

## Tests

Existing weak tests, all fixed: the kick-presenter test no longer silently returns when the host is the presenter; the tie-break test now loops over seeds, not a dead `team` variable; the suggestions test sets `spicy: false` and checks 60 rounds; the bad-avatar test asserts no orphan; the vibration assertion counts alarm **patterns** only (a chime vibrates with a bare number, so the old check could pass vacuously).

Added (all in `test/` and `e2e/`):
- engine: host skip is phase-aware; kicking the last awaited voter resolves the vote; a kicked voter's vote is removed; kicking the tie-break presenter (replacement, and no-writers-left with `tiebreak=false`); tie-break prefers a present team over 30 seeds; substitution keeps equal turns and the stand-in never repeats a statement; no substitute means a skip; writing does not end early for absent players; late joiner can write and vote; claim-host.
- service: restart re-arms timers and the game continues; `advance()` early does no write or broadcast; delay clamp; purge removes photos, timers and presence; purge never touches a connected room; no empty `subs` sets; atomic purge rollback; no orphan BLOB; room cap message.
- SSE (real HTTP stream): per-player views, only the presenter sees the answer; kicked event then hang-up; disconnect cleanup and `connected:false` for others; 401/404 on the stream; no crash on writes to an ended stream.
- API: photos need a room cookie and are served inert; nosniff everywhere; no orphan room/player on bad picture; leave clears the cookie; cookies are httpOnly; forwarded-for is ignored by default and honoured with a trusted proxy; room-code scanning is throttled; skip race; claim-host over HTTP; config validation.
- e2e: drafts are empty in the second game; host skip works through the UI.

**Not added:** the Docker smoke test (no Docker on this machine). The e2e test still uses real timers and polling; it passed on each run here (about 50s), but I would not promise zero flakiness on slow CI.

## Disagreements and caveats
- **#1** I could not reproduce it, so the fix is defensive, as noted.
- **#4** The hop-count suggestion would not have worked as written (see above).
- **#8** The 24.8-day overflow is not reachable with the current 1-hour cap; fixed anyway because it is one line.
- **#6** Your alternative (grace period) would still end the phase early in your own scenario; waiting for everyone is simpler and safer, at the cost of a stall when someone leaves.

## Decisions for you (owner)
1. ~~**Room-slot DoS (#4)**~~ **Resolved, both caps added (owner's call):** `maxRoomsPerIp` (default 2) and `idleLobbyMinutes` (default 120, applies to lobbies and finished games nobody is connected to; swept every 10 minutes and on demand when a cap is hit). Only a 16-character hash of the creator's address is stored. Caveat: behind a reverse proxy set `TRUST_PROXY`, or everyone shares one address and one cap. 10 new tests.
2. **Skipped/substituted turn notice:** show players a one-line "X was away, Y stepped in"?
3. **iOS sound banner:** worth adding before a real party?

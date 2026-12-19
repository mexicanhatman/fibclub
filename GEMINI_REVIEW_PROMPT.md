# Prompt for Gemini: review "Fib Club" (phase one)

Copy everything below the line into Gemini, and attach or paste the project files (at minimum `src/`, `public/`, `test/`, `e2e/`, `Dockerfile`, `docker-compose.yml`, `README.md`).

---

You are a senior engineer doing a critical code review of a small, finished first version of a web game. Be specific and skeptical. I want real bugs, rule violations and test gaps, not praise. For every finding give: **severity** (blocker / major / minor / nit), **file and line or function**, **what goes wrong and how to trigger it**, and a **concrete fix**. If you are unsure, say so instead of guessing. Do not rewrite the whole project.

## What the project is

"Fib Club" is a phone-first party game (a remake of a "two truths and a lie"-style panel game, with its own name and look). Players join a room by a 4-letter code, each writes 2 truths and 2 fibs, then teams alternate presenting one statement each while the other team interrogates them and then votes truth or fib.

**Stack:** Node (>=22.13), Fastify 5, built-in `node:sqlite`, `@fastify/cookie`, `@fastify/static`, Server-Sent Events for live updates plus plain `fetch` POSTs, Preact + htm with no build step. Tests: Vitest (engine, generator, API with a fake clock) and Playwright (4 browsers playing a whole game). Docker + compose with a persistent `/data` volume. Docker has NOT been run by the author (it was not installed), so please read those files with extra care.

### Architecture
- `src/engine.js` is a pure state machine. Every function takes `now` and a ctx `{ rng, isPresent }` and mutates a room object. No I/O or timers.
- `src/service.js` wraps the engine with SQLite persistence (rooms stored as JSON documents, avatars as BLOBs), per-room timers, presence tracking, SSE broadcast, and the server limits.
- `src/app.js` is the Fastify routes and cookie handling. `src/db.js` is SQLite. `src/jpeg.js` validates avatars without an image library. `src/config.js` reads the server limits from JSON.
- `public/` is the client: `app.js` (screens), `lib.js` (API, photo resize), `sound.js` (alarms).

### Game rules that must hold
1. **Lobby:** 4-letter room code. Players have a nickname and an optional photo (client resizes to 128x128 JPEG at 85%). Auto-assigned to red/blue, balanced. Players may switch team in the lobby only. The host edits timers and settings, and must be the only one able to. Both teams need at least one player to start.
2. **Writing phase** (default 90s): each player submits exactly 2 truths and 2 fibs. Players get 3 random "start + ending" fib ideas (100 starts, 100 endings, with spicy and mild tags) and can reshuffle. The phase ends early when every present player has submitted, else at the deadline.
3. **Rounds alternate Red, Blue, Red, ...** One random statement of one player per turn. Teams of different sizes play the same number of turns; the smaller team's players present again with a different statement.
4. **A turn:** Explain (30s) -> alarm -> Question (3 min) -> alarm -> Decide (30s) -> Reveal. All durations are configurable. Only the presenter may learn whether the statement is true before the reveal. The guessing team votes truth or fib; the majority decides; a tie or no vote scores nothing; a correct call scores one point for the guessing team.
5. **End:** higher score wins. On a tie, one sudden-death tie-break: a random team presents a random statement (a fresh one where possible); if the other team guesses right, they win, otherwise the presenting team wins.
6. **Identity and rejoin:** an httpOnly cookie per room (`fc_<CODE>`) holds a random token; only its SHA-256 is stored. Closing and reopening the tab, or reloading, rejoins the same player mid-game. A stranger is refused once the game has started (unless the host enabled late joiners).
7. **Server limits** from a JSON file: max concurrent rooms (default 5, with a friendly "server's full" error), rooms and their photos deleted after a week of inactivity (default 7 days), a cap on total stored photos (new players still join, just without a picture), and a per-room player cap. These are in `src/config.js` and `src/service.js`.

## Please look hard at

1. **Engine edge cases** (`src/engine.js`): the transitions in `tick`, `endWriting`, `nextTurn`, `finishRounds`, `pickTiebreak`, `resolveVote`, `kick`. Try: the presenter or a voter being kicked or going absent mid-turn; an entire team absent; a team with no writers; one-player teams; a tie-break where the chosen team has no present players; players joining late; the host being absent; `hostSkip` in every phase; double submits and double votes; votes changing right at the deadline; very short timers (1s); time going backwards. Are scores ever double-counted? Can the game get stuck with `deadline` null in a non-final phase? Can a turn be skipped silently so that a team ends up with fewer turns than the rules say?
2. **Secret leakage** (`viewFor`): can any non-presenter learn whether the current statement is true before the reveal, by any route (state JSON, SSE, the `/avatar` route, error messages, timing, the order or index of statements)? Can anyone see other players' unplayed statements or any token hash?
3. **Cookie and rejoin security** (`src/app.js`, `src/service.js`): cookie flags, token generation and hashing, fixation, whether a cookie from one room can act in another, behaviour behind a reverse proxy (`trustProxy: true` is set), CSRF on the POST routes (SameSite=Lax only), cookie `fc_last` being readable by JavaScript, the `/api/me` route, the 404 vs 401 distinction leaking whether a room exists, and room-code guessability and brute force (4 letters from a 23-letter alphabet).
4. **SSE handling:** connection cleanup, heartbeat, memory leaks in the `subs` and `seen` maps, kicked players being disconnected, `reply.hijack()` interplay with Fastify hooks and the cookie plugin, behaviour of `app.close()` with open streams, proxy buffering, and what a client sees after a server restart.
5. **Timers and persistence:** per-room `setTimeout` correctness, rearming after restart (`start()`), the 24.8-day `setTimeout` overflow, clock drift, the `purge()` logic (an active room must never be purged; are photos always removed with their room?), and races between `mutate` calls. Is it safe that rooms are cached in memory and persisted as a single JSON blob with synchronous writes?
6. **Limits** (`maxRooms`, `maxAvatars`, `maxPlayersPerRoom`, TTL): can they be bypassed or raced (creating rooms in parallel, uploading many photos by replacing them, creating rooms just to fill the cap = easy denial of service, since the rate limiter is per IP and in memory)? Is a quota-exhaustion attack worth a mitigation given there is no login?
7. **Avatar upload** (`src/jpeg.js`, `src/app.js`): the server trusts a JPEG header and does not re-encode. Can a crafted file break the parser (infinite loop, out-of-range read), or smuggle HTML or script content that gets served from our origin with `Content-Type: image/jpeg`? Is `X-Content-Type-Options: nosniff` needed? Is the body size limit adequate?
8. **Client** (`public/`): XSS via nicknames and statements (htm escapes by default; check anything that bypasses it), the `EventSource` reconnect and kicked flow, stale state after the tab is backgrounded on a phone, draft saving in localStorage, double taps on vote and submit, and the alarm logic (it is triggered by phase transitions seen in memory; can an alarm be missed or fired twice?). Vibration is unsupported on iOS Safari; is the fallback adequate?
9. **Test gaps:** what is not covered that should be? Name specific tests I should add (especially for the engine edge cases above, `purge` while a game is running, the SSE route itself, and the Docker image). Point out any test that passes for the wrong reason or asserts too little. Note the engine tests use a seeded RNG and fake clock; the e2e test polls with real timers and may be flaky.
10. **Docker and deployment:** `Dockerfile` (Node 24-slim, `node:sqlite`, non-root user, `/data` volume permissions on first run, healthcheck), `docker-compose.yml`, and the fact that `node:sqlite` is still flagged experimental in some versions (the CMD passes `--disable-warning=ExperimentalWarning`). Is `npm ci --omit=dev` still going to include everything the server needs at runtime (the server reads `htm` from `node_modules`)? Will the SQLite WAL files cope with a volume?

## Output format

1. A short overall verdict (3 to 5 sentences).
2. A table of findings sorted by severity.
3. For the top five issues, a small code patch or a precise description of the change.
4. A list of the missing tests, each as a one-line test name plus what it asserts.
5. Anything you could not verify and why.

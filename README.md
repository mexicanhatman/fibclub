# Fib Club 🤥

A phone-first party game of tall tales. Two teams, four statements each (two truths, two fibs),
and a three-minute interrogation. Can the other team spot the porkies?

## Run it

```sh
docker compose up -d --build     # http://localhost:3000, data in the fib-data volume
# or, without Docker (Node 22.13+):
npm ci && npm start
```

Everyone opens the site on their phone. One person hosts and shares the 4-letter room code
(or the invite link). Players are auto-assigned to red/blue and can switch in the lobby.

## How a game goes

1. **Writing** (default 90s): everyone writes 2 truths + 2 fibs. A generator deals three random
   "start + ending" fib ideas (100 starts x 100 endings) which can be reshuffled and edited.
2. **Rounds** alternate Red, Blue, ... Each player gets one random statement presented per turn.
   - **Explain** (30s): the presenter sells it. They alone see whether it is true.
   - Alarm (sound, vibration where supported, full-screen flash).
   - **Question** (3 min): the other team grills them, out loud.
   - Alarm.
   - **Decide** (30s): the guessing team votes TRUTH / FIB. Majority wins; a tie or no vote scores nothing.
     A correct call scores a point.
3. **Finish**: higher score wins. A tie goes to a sudden-death tie-break: a random team's unused
   statement is presented, and if the other team guesses right they win, otherwise the presenting team wins.

Every timer is adjustable by the host in the lobby settings. Teams with different sizes play the same
number of rounds (the smaller team's players present again, with a different statement).

iOS Safari does not support vibration, so iPhones get sound and the flash only.

## Server limits (`/data/config.json`, optional)

```json
{ "maxRooms": 5, "roomTtlDays": 7, "maxPlayersPerRoom": 20, "maxAvatars": 100, "maxRoomsPerIp": 2, "idleLobbyMinutes": 120 }
```

- `maxRooms`: concurrent rooms. Past that, creating a room says "the server's full".
- `roomTtlDays`: rooms untouched for this long are deleted, along with their photos.
- `maxRoomsPerIp`: live rooms one address may host at once (a hash of the address is kept, never the address itself).
  Behind a reverse proxy set `TRUST_PROXY`, otherwise everyone shares the proxy's address and hits this cap together.
- `idleLobbyMinutes`: a lobby or finished game that nobody is connected to is deleted after this long, freeing its slot.
  Rooms with anyone connected are never swept, and a game in progress is only subject to `roomTtlDays`.
- `maxAvatars`: total stored photos. When full, people still join, just without a picture.

Environment: `PORT`, `DB_PATH`, `CONFIG_PATH`, `COOKIE_SECURE=1` (behind HTTPS), `LOG_LEVEL`, and
`TRUST_PROXY` (comma-separated address or range of your reverse proxy, e.g. `loopback,uniquelocal`; unset by
default so `X-Forwarded-For` is ignored and clients cannot spoof their IP past the rate limits).

Notes for deploying:
- A **bind mount** for `/data` must be writable by the container's `node` user (uid 1000): `chown 1000:1000 ./data`.
  The default named volume needs nothing.
- SQLite runs in WAL mode, so keep `/data` on a local disk with a single container (not NFS/SMB).
- Behind a proxy, publish the port to localhost only (`127.0.0.1:3000:3000`) so nobody can bypass it.
- Pin the base image (`node:24-slim`) to a digest if you want reproducible builds.

## Tech

Node + Fastify, built-in `node:sqlite`, Server-Sent Events for live updates, Preact + htm (no build step).
Player identity is an httpOnly cookie per room (30 days), stored hashed, so closing the tab and coming back
drops you straight back in. Game rules live in a pure, clock-injected engine (`src/engine.js`).
Photos are cropped and resized to 128x128 JPEG (85%) in the browser; the server validates and stores them as BLOBs.

## Tests

```sh
npm test            # engine, generator, API (fake clock)
npm run test:e2e    # Playwright: a full 4-player game in real browsers (npx playwright install chromium first)
```

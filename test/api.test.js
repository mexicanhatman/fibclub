import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb } from '../src/db.js';
import { GameService } from '../src/service.js';
import { buildApp } from '../src/app.js';
import { resolveConfig, loadConfig } from '../src/config.js';
import { fakeJpegUrl } from './helpers.js';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let clock, db, service, app;
const DAY = 86_400_000;

function setup(config = {}) {
  clock = 1_700_000_000_000;
  db = openDb(':memory:');
  // most tests create many rooms from one address and sit in lobbies for days of fake time, so the per-IP cap
  // and the idle-lobby expiry are lifted unless a test sets them
  service = new GameService({ db, config: { maxRoomsPerIp: 1000, idleLobbyMinutes: 1e6, ...config }, now: () => clock, timers: false, presenceGraceMs: Infinity });
  app = buildApp({ service, rateLimit: false });
}
beforeEach(() => setup());
afterEach(async () => {
  service.stop();
  await app.close();
});

/** A little browser: keeps its own cookie jar. */
function browser(ip) {
  const jar = {};
  const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const req = async (method, url, body) => {
    const res = await app.inject({ method, url, payload: body, headers: { cookie: cookieHeader() }, remoteAddress: ip });
    for (const c of res.cookies) jar[c.name] = c.value;
    let json = null;
    try { json = res.json(); } catch { /* not json */ }
    return { status: res.statusCode, json, res };
  };
  return { jar, get: (u) => req('GET', u), post: (u, b) => req('POST', u, b ?? {}) };
}

async function room(n = 4, names) {
  const host = browser();
  const created = await host.post('/api/rooms', { name: 'Host' });
  const code = created.json.code;
  const players = [host];
  for (let i = 1; i < n; i++) {
    const b = browser();
    await b.post(`/api/rooms/${code}/join`, { name: names?.[i] ?? `P${i}` });
    players.push(b);
  }
  return { code, host, players };
}

const items = (tag) => [
  { text: `${tag} t1`, truth: true }, { text: `${tag} t2`, truth: true },
  { text: `${tag} f1`, truth: false }, { text: `${tag} f2`, truth: false },
];

describe('create & join', () => {
  it('creates a room with a 4 letter code and sets an httpOnly cookie', async () => {
    const b = browser();
    const r = await b.post('/api/rooms', { name: 'Ann' });
    expect(r.status).toBe(200);
    expect(r.json.code).toMatch(/^[A-Z]{4}$/);
    const c = r.res.cookies.find((x) => x.name === `fc_${r.json.code}`);
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe('Lax');
    expect(c.maxAge).toBeGreaterThan(86400 * 7);
  });

  it('requires a nickname', async () => {
    expect((await browser().post('/api/rooms', { name: '  ' })).status).toBe(400);
    const { code } = await room(1);
    expect((await browser().post(`/api/rooms/${code}/join`, {})).status).toBe(400);
  });

  it('404s on unknown rooms; codes are case-insensitive', async () => {
    expect((await browser().post('/api/rooms/ZZZZ/join', { name: 'x' })).status).toBe(404);
    const { code, host } = await room(1);
    const b = browser();
    expect((await b.post(`/api/rooms/${code.toLowerCase()}/join`, { name: 'Lower' })).status).toBe(200);
    expect((await host.get(`/api/rooms/${code.toLowerCase()}/state`)).status).toBe(200);
  });

  it('balances teams across joiners', async () => {
    const { code, host } = await room(6);
    const s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.players).toHaveLength(6);
    expect(s.players.filter((p) => p.team === 'red')).toHaveLength(3);
  });

  it('never leaks token hashes or other secrets in state', async () => {
    const { code, host } = await room(3);
    const raw = (await host.get(`/api/rooms/${code}/state`)).res.body;
    expect(raw).not.toMatch(/tokenHash|statements/);
  });
});

describe('cookies, rejoin and auth', () => {
  it('rejoins the same player with the cookie, even with a different name', async () => {
    const { code, players } = await room(3);
    const b = players[1];
    const before = (await b.get(`/api/rooms/${code}/state`)).json;
    const again = await b.post(`/api/rooms/${code}/join`, {});
    expect(again.json.rejoined).toBe(true);
    expect(again.json.playerId).toBe(before.you);
    const after = (await b.get(`/api/rooms/${code}/state`)).json;
    expect(after.players).toHaveLength(3);
  });

  it('rejoin works mid-game, and a stranger is refused once started', async () => {
    const { code, host, players } = await room(4);
    await host.post(`/api/rooms/${code}/start`);
    const rejoin = await players[2].post(`/api/rooms/${code}/join`, {});
    expect(rejoin.status).toBe(200);
    const stranger = await browser().post(`/api/rooms/${code}/join`, { name: 'Late' });
    expect(stranger.status).toBe(409);
  });

  it('the home page can find your room via /api/me', async () => {
    const { host, code } = await room(2);
    expect((await host.get('/api/me')).json.room).toBe(code);
    expect((await browser().get('/api/me')).json.room).toBeNull();
  });

  it('401 without a valid cookie; forged cookies fail', async () => {
    const { code } = await room(2);
    const nobody = browser();
    expect((await nobody.get(`/api/rooms/${code}/state`)).status).toBe(401);
    nobody.jar[`fc_${code}`] = 'forged';
    expect((await nobody.get(`/api/rooms/${code}/state`)).status).toBe(401);
    expect((await nobody.post(`/api/rooms/${code}/team`, { team: 'red' })).status).toBe(401);
  });

  it('a cookie for one room does not work in another', async () => {
    const a = await room(2);
    const b = await room(2);
    const hostA = a.host;
    hostA.jar[`fc_${b.code}`] = hostA.jar[`fc_${a.code}`];
    expect((await hostA.get(`/api/rooms/${b.code}/state`)).status).toBe(401);
  });

  it('the state survives a server restart (db reload)', async () => {
    const { code, host } = await room(3);
    const before = (await host.get(`/api/rooms/${code}/state`)).json;
    service.stop();
    service = new GameService({ db, now: () => clock, timers: false, presenceGraceMs: Infinity });
    await app.close();
    app = buildApp({ service, rateLimit: false });
    const after = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(after.players.map((p) => p.name)).toEqual(before.players.map((p) => p.name));
    expect(after.you).toBe(before.you);
  });
});

describe('lobby actions', () => {
  it('switches teams', async () => {
    const { code, players } = await room(2);
    const me = (await players[1].get(`/api/rooms/${code}/state`)).json.you;
    await players[1].post(`/api/rooms/${code}/team`, { team: 'blue' });
    let s = (await players[1].get(`/api/rooms/${code}/state`)).json;
    expect(s.players.find((p) => p.id === me).team).toBe('blue');
    await players[1].post(`/api/rooms/${code}/team`, { team: 'red' });
    s = (await players[1].get(`/api/rooms/${code}/state`)).json;
    expect(s.players.find((p) => p.id === me).team).toBe('red');
    expect((await players[1].post(`/api/rooms/${code}/team`, { team: 'green' })).status).toBe(400);
  });

  it('host-only: settings, start, kick, skip', async () => {
    const { code, host, players } = await room(3);
    expect((await players[1].post(`/api/rooms/${code}/settings`, { writeSecs: 20 })).status).toBe(403);
    expect((await host.post(`/api/rooms/${code}/settings`, { writeSecs: 20, spicy: false })).status).toBe(200);
    const s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.settings).toMatchObject({ writeSecs: 20, spicy: false });
    expect((await players[1].post(`/api/rooms/${code}/start`)).status).toBe(403);
    expect((await players[1].post(`/api/rooms/${code}/kick`, { playerId: s.you })).status).toBe(403);
    const victim = (await players[2].get(`/api/rooms/${code}/state`)).json.you;
    expect((await host.post(`/api/rooms/${code}/kick`, { playerId: victim })).status).toBe(200);
    expect((await players[2].get(`/api/rooms/${code}/state`)).status).toBe(401);
  });

  it('renames via profile and trims', async () => {
    const { code, players } = await room(2);
    await players[1].post(`/api/rooms/${code}/profile`, { name: '  New   Name ' });
    const s = (await players[1].get(`/api/rooms/${code}/state`)).json;
    expect(s.players.some((p) => p.name === 'New Name')).toBe(true);
  });

  it('serves suggestions: 3 distinct, respecting the spicy setting', async () => {
    const { code, host } = await room(2);
    const r = await host.get(`/api/rooms/${code}/suggestions`);
    expect(r.json.items).toHaveLength(3);
    expect(new Set(r.json.items).size).toBe(3);
  });

  it('suggestions never contain spicy words once the host turns spicy off', async () => {
    const { STARTS, ENDS } = await import('../src/words.js');
    const spicy = [...STARTS, ...ENDS].filter((x) => x.s).map((x) => x.t);
    const { code, host } = await room(2);
    await host.post(`/api/rooms/${code}/settings`, { spicy: false });
    for (let i = 0; i < 60; i++) {
      for (const text of (await host.get(`/api/rooms/${code}/suggestions`)).json.items) {
        expect(spicy.some((s) => text.includes(s))).toBe(false);
      }
    }
  });
});

describe('avatars', () => {
  it('stores a valid jpeg and serves it with caching headers', async () => {
    const b = browser();
    const r = await b.post('/api/rooms', { name: 'Pic', avatar: fakeJpegUrl() });
    const { code, playerId } = r.json;
    const img = (await b.get(`/avatar/${code}/${playerId}`)).res;
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/jpeg');
    expect(img.headers['cache-control']).toContain('immutable');
    expect(img.headers['cache-control']).toContain('private');
    expect(img.headers['x-content-type-options']).toBe('nosniff');
    expect(img.headers['content-security-policy']).toContain('sandbox');
    const s = (await b.get(`/api/rooms/${code}/state`)).json;
    expect(s.players[0]).toMatchObject({ hasAvatar: true, avatarV: 1 });
  });

  it('rejects bad pictures, 404s missing ones, allows replacing and removing', async () => {
    const b = browser();
    expect((await b.post('/api/rooms', { name: 'Bad', avatar: 'data:image/png;base64,AAAA' })).status).toBe(400);
    const { json } = await b.post('/api/rooms', { name: 'Ok' });
    expect((await b.get(`/avatar/${json.code}/${json.playerId}`)).status).toBe(404);
    await b.post(`/api/rooms/${json.code}/profile`, { avatar: fakeJpegUrl() });
    await b.post(`/api/rooms/${json.code}/profile`, { avatar: fakeJpegUrl(100, 100) });
    expect((await b.get(`/api/rooms/${json.code}/state`)).json.players[0].avatarV).toBe(2);
    await b.post(`/api/rooms/${json.code}/profile`, { avatar: null });
    expect((await b.get(`/avatar/${json.code}/${json.playerId}`)).status).toBe(404);
  });

  it('photos are only served to people in the room', async () => {
    const owner = browser();
    const { json } = await owner.post('/api/rooms', { name: 'Pic', avatar: fakeJpegUrl() });
    const url = `/avatar/${json.code}/${json.playerId}`;
    expect((await browser().get(url)).status).toBe(401); // no cookie
    const forged = browser();
    forged.jar[`fc_${json.code}`] = 'nope';
    expect((await forged.get(url)).status).toBe(401);
    expect((await browser().get(`/avatar/ZZZZ/${json.playerId}`)).status).toBe(404);
    const mate = browser();
    await mate.post(`/api/rooms/${json.code}/join`, { name: 'Mate' });
    expect((await mate.get(url)).status).toBe(200);
  });

  it('an invalid picture on create or join leaves no orphan room or ghost player behind', async () => {
    const bad = 'data:image/jpeg;base64,AAAA';
    expect((await browser().post('/api/rooms', { name: 'X', avatar: bad })).status).toBe(400);
    expect(db.countRooms()).toBe(0);
    const { code, host } = await room(1);
    expect((await browser().post(`/api/rooms/${code}/join`, { name: 'Ghost', avatar: bad })).status).toBe(400);
    expect((await host.get(`/api/rooms/${code}/state`)).json.players).toHaveLength(1);
    expect(db.countRooms()).toBe(1);
  });

  it('every response carries X-Content-Type-Options: nosniff', async () => {
    expect((await app.inject({ url: '/healthz' })).headers['x-content-type-options']).toBe('nosniff');
    expect((await app.inject({ url: '/' })).headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('limits: rooms, players, photos, expiry', () => {
  it('config defaults and overrides', () => {
    expect(resolveConfig()).toMatchObject({ maxRooms: 5, roomTtlDays: 7 });
    expect(resolveConfig({ maxRooms: 2 }).maxRooms).toBe(2);
    expect(() => resolveConfig({ maxRooms: -1 })).toThrow();
    expect(() => resolveConfig({ maxRooms: 0 })).toThrow(); // would refuse every room
    expect(() => resolveConfig({ roomTtlDays: 0 })).toThrow(); // would purge live rooms
    expect(() => resolveConfig({ maxPlayersPerRoom: 1 })).toThrow();
    expect(resolveConfig({ maxAvatars: 0 }).maxAvatars).toBe(0); // photos off is legitimate
    expect(() => resolveConfig({ maxRooms: 'lots' })).toThrow();
  });

  it('loads a JSON config file and falls back to defaults when absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fib-'));
    const p = join(dir, 'config.json');
    writeFileSync(p, JSON.stringify({ maxRooms: 9, roomTtlDays: 2 }));
    expect(loadConfig(p)).toMatchObject({ maxRooms: 9, roomTtlDays: 2, maxAvatars: 100 });
    expect(loadConfig(join(dir, 'nope.json')).maxRooms).toBe(5);
    writeFileSync(p, '{oops');
    expect(() => loadConfig(p)).toThrow(/parse/);
  });

  it('refuses a 6th concurrent room with a friendly message', async () => {
    for (let i = 0; i < 5; i++) expect((await browser().post('/api/rooms', { name: `H${i}` })).status).toBe(200);
    const r = await browser().post('/api/rooms', { name: 'Sixth' });
    expect(r.status).toBe(503);
    expect(r.json.error).toBe('server_full');
    expect(r.json.message).toMatch(/full/i);
  });

  it('frees a slot when old rooms expire after a week', async () => {
    for (let i = 0; i < 5; i++) await browser().post('/api/rooms', { name: `H${i}` });
    clock += 6 * DAY;
    expect((await browser().post('/api/rooms', { name: 'x' })).status).toBe(503);
    clock += 2 * DAY; // now > 7 days since creation
    expect((await browser().post('/api/rooms', { name: 'x' })).status).toBe(200);
    expect(db.countRooms()).toBe(1);
  });

  it('deleting expired rooms also deletes their photos', async () => {
    const b = browser();
    const { json } = await b.post('/api/rooms', { name: 'Pic', avatar: fakeJpegUrl() });
    expect(db.countAvatars()).toBe(1);
    clock += 8 * DAY;
    expect(service.purge()).toEqual([json.code]);
    expect(db.countAvatars()).toBe(0);
    expect(db.getAvatar(json.code, json.playerId)).toBeNull();
    expect((await b.get(`/api/rooms/${json.code}/state`)).status).toBe(404);
  });

  it('activity keeps a room alive past a week', async () => {
    const { code, host } = await room(2);
    clock += 5 * DAY;
    await host.post(`/api/rooms/${code}/settings`, { writeSecs: 60 });
    clock += 5 * DAY;
    expect(service.purge()).toEqual([]);
  });

  it('honours the configured room cap and ttl', async () => {
    service.stop(); await app.close();
    setup({ maxRooms: 1, roomTtlDays: 1 });
    expect((await browser().post('/api/rooms', { name: 'a' })).status).toBe(200);
    expect((await browser().post('/api/rooms', { name: 'b' })).status).toBe(503);
    clock += 2 * DAY;
    expect((await browser().post('/api/rooms', { name: 'b' })).status).toBe(200);
  });

  it('caps stored photos: new photos are refused but the player still joins', async () => {
    service.stop(); await app.close();
    setup({ maxAvatars: 2 });
    const a = browser();
    const { json } = await a.post('/api/rooms', { name: 'A', avatar: fakeJpegUrl() });
    const b = browser();
    expect((await b.post(`/api/rooms/${json.code}/join`, { name: 'B', avatar: fakeJpegUrl() })).json.photoSkipped).toBe(false);
    const c = browser();
    const third = await c.post(`/api/rooms/${json.code}/join`, { name: 'C', avatar: fakeJpegUrl() });
    expect(third.status).toBe(200);
    expect(third.json.photoSkipped).toBe(true);
    expect(db.countAvatars()).toBe(2);
    // replacing an existing photo is still fine at the cap
    expect((await a.post(`/api/rooms/${json.code}/profile`, { avatar: fakeJpegUrl(64, 64) })).status).toBe(200);
    // explicit upload at the cap gets a clear error
    expect((await c.post(`/api/rooms/${json.code}/profile`, { avatar: fakeJpegUrl() })).status).toBe(507);
    // removing one frees space
    await a.post(`/api/rooms/${json.code}/profile`, { avatar: null });
    expect((await c.post(`/api/rooms/${json.code}/profile`, { avatar: fakeJpegUrl() })).status).toBe(200);
  });

  it('kicking a player deletes their photo', async () => {
    const host = browser();
    const { json } = await host.post('/api/rooms', { name: 'H' });
    const p = browser();
    const joined = await p.post(`/api/rooms/${json.code}/join`, { name: 'P', avatar: fakeJpegUrl() });
    expect(db.countAvatars()).toBe(1);
    expect(service.seen.has(joined.json.playerId)).toBe(true);
    await host.post(`/api/rooms/${json.code}/kick`, { playerId: joined.json.playerId });
    expect(db.countAvatars()).toBe(0);
    expect(service.seen.has(joined.json.playerId)).toBe(false);
  });

  it('caps players per room', async () => {
    service.stop(); await app.close();
    setup({ maxPlayersPerRoom: 2 });
    const { code } = await room(2);
    expect((await browser().post(`/api/rooms/${code}/join`, { name: 'third' })).status).toBe(409);
  });
});

describe('full game over HTTP with a fake clock', () => {
  it('plays 2 v 2 to a finish, scoring and the tie-break included', async () => {
    const { code, host, players } = await room(4);
    const st = async (b) => (await b.get(`/api/rooms/${code}/state`)).json;
    // force teams: host+p1 red, p2+p3 blue
    const teams = ['red', 'red', 'blue', 'blue'];
    for (let i = 0; i < 4; i++) await players[i].post(`/api/rooms/${code}/team`, { team: teams[i] });
    expect((await host.post(`/api/rooms/${code}/start`)).status).toBe(200);
    expect((await st(host)).phase).toBe('writing');

    // bad statements rejected
    expect((await players[0].post(`/api/rooms/${code}/statements`, { items: items('a').slice(0, 2) })).status).toBe(400);
    for (let i = 0; i < 4; i++) expect((await players[i].post(`/api/rooms/${code}/statements`, { items: items(`p${i}`) })).status).toBe(200);
    expect((await st(host)).phase).toBe('explain');

    let guard = 0;
    while ((await st(host)).phase !== 'finished' && guard++ < 100) {
      const s = await st(host);
      if (s.phase === 'decide') {
        // each guesser votes wrong on purpose -> 0-0 -> tie-break
        const pres = await Promise.all(players.map(async (b) => ({ b, s: await st(b) })));
        const presenter = pres.find((x) => x.s.you === s.turn.playerId);
        const truth = presenter.s.turn.truth;
        for (const { b, s: ps } of pres) {
          const me = ps.players.find((p) => p.id === ps.you);
          if (me.team === s.turn.guessTeam) {
            const r = await b.post(`/api/rooms/${code}/vote`, { choice: truth ? 'lie' : 'truth' });
            expect(r.status).toBe(200);
          } else {
            expect((await b.post(`/api/rooms/${code}/vote`, { choice: 'truth' })).status).toBe(403);
          }
        }
      } else {
        clock = s.deadline;
        await host.post(`/api/rooms/${code}/skip`);
      }
    }
    const final = await st(host);
    expect(final.phase).toBe('finished');
    expect(final.tiebreak).toBe(true);
    expect(['red', 'blue']).toContain(final.winner);
    expect(final.turn.tiebreak).toBe(true);
    expect(final.scores).toEqual({ red: 0, blue: 0 });
    // host starts again
    expect((await host.post(`/api/rooms/${code}/again`)).status).toBe(200);
    expect((await st(host)).phase).toBe('lobby');
  });

  it('timers run off the clock: advancing the clock moves phases without host input', async () => {
    const { code, host, players } = await room(2);
    await players[1].post(`/api/rooms/${code}/team`, { team: 'blue' });
    await host.post(`/api/rooms/${code}/team`, { team: 'red' });
    await host.post(`/api/rooms/${code}/start`);
    for (const b of players) await b.post(`/api/rooms/${code}/statements`, { items: items('x') });
    let s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.phase).toBe('explain');
    clock = s.deadline; service.advance(code);
    s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.phase).toBe('question');
    expect(s.deadline - clock).toBe(180_000);
  });

  it('votes during other phases are rejected, answer hidden from guessers', async () => {
    const { code, host, players } = await room(2);
    await players[1].post(`/api/rooms/${code}/team`, { team: 'blue' });
    await host.post(`/api/rooms/${code}/team`, { team: 'red' });
    await host.post(`/api/rooms/${code}/start`);
    expect((await host.post(`/api/rooms/${code}/vote`, { choice: 'truth' })).status).toBe(409);
    for (const b of players) await b.post(`/api/rooms/${code}/statements`, { items: items('x') });
    const g = (await players[1].get(`/api/rooms/${code}/state`)).json;
    expect(g.turn.truth).toBeUndefined();
    const p = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(typeof p.turn.truth).toBe('boolean');
  });
});

describe('misc', () => {
  it('healthz', async () => {
    expect((await app.inject({ url: '/healthz' })).json()).toEqual({ ok: true });
  });
  it('serves the app shell', async () => {
    const r = await app.inject({ url: '/' });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
  });
  it('rate limits room creation when enabled', async () => {
    service.stop(); await app.close();
    clock = 1; db = openDb(':memory:');
    service = new GameService({ db, config: { maxRooms: 1000, maxRoomsPerIp: 1000 }, now: () => clock, timers: false });
    app = buildApp({ service, rateLimit: true });
    let last;
    for (let i = 0; i < 45; i++) last = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: 'x' } });
    expect(last.statusCode).toBe(429);
  });
});

describe('review follow-ups: host, skip, leave, proxy, scanning', () => {
  async function started2() {
    const { code, host, players } = await room(2);
    await players[1].post(`/api/rooms/${code}/team`, { team: 'blue' });
    await host.post(`/api/rooms/${code}/team`, { team: 'red' });
    await host.post(`/api/rooms/${code}/start`);
    for (const b of players) await b.post(`/api/rooms/${code}/statements`, { items: items('x') });
    return { code, host, players };
  }

  it('a skip aimed at a phase that already moved on is ignored (no double skip)', async () => {
    const { code, host } = await started2();
    let s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.phase).toBe('explain');
    clock = s.deadline; // the timer expires...
    expect((await host.post(`/api/rooms/${code}/skip`, { phase: 'explain' })).status).toBe(200); // ...just as the host taps
    s = (await host.get(`/api/rooms/${code}/state`)).json;
    expect(s.phase).toBe('question'); // moved once, not twice
  });

  it('claim-host: refused while the host is around, allowed once they are gone', async () => {
    const { code, host, players } = await room(2);
    expect((await players[1].post(`/api/rooms/${code}/claim-host`)).status).toBe(409);
    // make the host look gone: no live stream and last seen long ago
    service.stop();
    service = new GameService({ db, now: () => clock, timers: false, presenceGraceMs: 30_000 });
    await app.close();
    app = buildApp({ service, rateLimit: false });
    clock += 60_000;
    expect((await players[1].get(`/api/rooms/${code}/state`)).status).toBe(200); // the guest is active, the host is not
    expect((await players[1].post(`/api/rooms/${code}/claim-host`)).status).toBe(200);
    const s = (await players[1].get(`/api/rooms/${code}/state`)).json;
    expect(s.hostId).toBe(s.you);
    expect((await players[1].post(`/api/rooms/${code}/settings`, { writeSecs: 30 })).status).toBe(200);
    expect((await host.post(`/api/rooms/${code}/settings`, { writeSecs: 30 })).status).toBe(403);
  });

  it('leave clears the "last room" cookie so reloading / does not drag you back in', async () => {
    const { host, code } = await room(1);
    expect((await host.get('/api/me')).json.room).toBe(code);
    const r = await host.post('/api/leave');
    expect(r.res.cookies.find((c) => c.name === 'fc_last').value).toBe('');
    host.jar.fc_last = ''; // the browser applies the cleared cookie
    expect((await host.get('/api/me')).json.room).toBeNull();
    // the per-room player cookie is kept, so rejoining by code still works
    expect((await host.post(`/api/rooms/${code}/join`, {})).json.rejoined).toBe(true);
  });

  it('the last-room cookie is httpOnly; no cookie is readable by page scripts', async () => {
    const r = await browser().post('/api/rooms', { name: 'x' });
    for (const c of r.res.cookies) expect(c.httpOnly).toBe(true);
  });

  it('X-Forwarded-For cannot be used to dodge the room-creation limit by default', async () => {
    service.stop(); await app.close();
    service = new GameService({ db, config: { maxRooms: 1000, maxRoomsPerIp: 1000 }, now: () => clock, timers: false });
    app = buildApp({ service, rateLimit: true }); // trustProxy defaults to false
    let last;
    for (let i = 0; i < 15; i++) last = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: 'x' }, headers: { 'x-forwarded-for': `10.0.0.${i}` } });
    expect(last.statusCode).toBe(429);
  });

  it('with a trusted proxy configured, forwarded addresses are honoured', async () => {
    service.stop(); await app.close();
    service = new GameService({ db, config: { maxRooms: 1000, maxRoomsPerIp: 1000 }, now: () => clock, timers: false });
    app = buildApp({ service, rateLimit: true, trustProxy: 'loopback' });
    let last;
    for (let i = 0; i < 15; i++) last = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: 'x' }, headers: { 'x-forwarded-for': `10.0.0.${i}` } });
    expect(last.statusCode).toBe(200);
  });

  it('room codes cannot be scanned: repeated misses get throttled', async () => {
    service.stop(); await app.close();
    service = new GameService({ db, now: () => clock, timers: false });
    app = buildApp({ service, rateLimit: true });
    let last;
    for (let i = 0; i < 70; i++) last = await app.inject({ method: 'GET', url: `/api/rooms/AB${String.fromCharCode(65 + (i % 26))}D/state` });
    expect(last.statusCode).toBe(429);
  });
});

describe('abuse caps: rooms per IP and idle lobbies', () => {
  const MIN = 60_000;
  const reset = async (config) => { service.stop(); await app.close(); setup(config); };

  it('one address can hold only maxRoomsPerIp live rooms; others are unaffected', async () => {
    await reset({ maxRoomsPerIp: 2 });
    const a = '203.0.113.5', b = '203.0.113.6';
    expect((await browser(a).post('/api/rooms', { name: 'one' })).status).toBe(200);
    expect((await browser(a).post('/api/rooms', { name: 'two' })).status).toBe(200);
    const third = await browser(a).post('/api/rooms', { name: 'three' });
    expect(third.status).toBe(429);
    expect(third.json.error).toBe('too_many_rooms');
    expect(third.json.message).toMatch(/already have 2 room/);
    expect(db.countRooms()).toBe(2);
    expect((await browser(b).post('/api/rooms', { name: 'other person' })).status).toBe(200);
  });

  it('the per-IP cap frees up when the address\'s idle lobbies expire', async () => {
    await reset({ maxRoomsPerIp: 1, idleLobbyMinutes: 120 });
    const ip = '203.0.113.5';
    expect((await browser(ip).post('/api/rooms', { name: 'one' })).status).toBe(200);
    clock += 119 * MIN;
    expect((await browser(ip).post('/api/rooms', { name: 'two' })).status).toBe(429);
    clock += 2 * MIN;
    expect((await browser(ip).post('/api/rooms', { name: 'two' })).status).toBe(200);
    expect(db.countRooms()).toBe(1);
  });

  it('the global room cap also recovers from idle lobbies, not just week-old rooms', async () => {
    await reset({ maxRooms: 2, idleLobbyMinutes: 30 });
    await browser('1.1.1.1').post('/api/rooms', { name: 'a' });
    await browser('1.1.1.2').post('/api/rooms', { name: 'b' });
    expect((await browser('1.1.1.3').post('/api/rooms', { name: 'c' })).status).toBe(503);
    clock += 31 * MIN;
    expect((await browser('1.1.1.3').post('/api/rooms', { name: 'c' })).status).toBe(200);
  });

  it('activity keeps a lobby alive: joining resets the idle clock', async () => {
    await reset({ idleLobbyMinutes: 60 });
    const { code, host } = await room(1);
    clock += 50 * MIN;
    await browser().post(`/api/rooms/${code}/join`, { name: 'friend' });
    clock += 50 * MIN; // 100 minutes since creation, 50 since the join
    expect(service.purge()).toEqual([]);
    expect((await host.get(`/api/rooms/${code}/state`)).status).toBe(200);
    clock += 20 * MIN;
    expect(service.purge()).toEqual([code]);
  });

  it('only lobbies and finished games are subject to the short expiry; a game in progress is not', async () => {
    await reset({ idleLobbyMinutes: 10 });
    const { code, host, players } = await room(2);
    await players[1].post(`/api/rooms/${code}/team`, { team: 'blue' });
    await host.post(`/api/rooms/${code}/team`, { team: 'red' });
    await host.post(`/api/rooms/${code}/start`);
    clock += 120 * MIN; // way past the idle limit, still well inside the 7 day limit
    expect(service.purge()).toEqual([]);
    expect(db.countRooms()).toBe(1);
  });

  it('a lobby somebody is connected to is never swept', async () => {
    await reset({ idleLobbyMinutes: 10 });
    const { code } = await room(1);
    const off = service.subscribe(code, service.getRoom(code).players[0].id, () => {}, () => {});
    clock += 500 * MIN;
    expect(service.purge()).toEqual([]);
    off();
    expect(service.purge()).toEqual([code]);
  });

  it('stores only a short hash of the creator address, never the address', async () => {
    await reset({});
    const { json } = await browser('198.51.100.77').post('/api/rooms', { name: 'x' });
    const row = db.raw.prepare('SELECT creator, data FROM rooms WHERE code = ?').get(json.code);
    expect(row.creator).toMatch(/^[0-9a-f]{16}$/);
    expect(row.data).not.toContain('198.51.100.77');
    expect(row.creator).not.toContain('198');
  });

  it('upgrades a database made before these limits existed', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const file = join(mkdtempSync(join(tmpdir(), 'fib-old-')), 'old.db');
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE rooms (code TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL); CREATE TABLE avatars (room_code TEXT NOT NULL, player_id TEXT NOT NULL, jpeg BLOB NOT NULL, PRIMARY KEY (room_code, player_id));");
    old.prepare('INSERT INTO rooms VALUES (?, ?, ?)').run('OLDR', JSON.stringify({ code: 'OLDR', phase: 'lobby', players: [], deadline: null }), 1);
    old.close();
    const upgraded = openDb(file);
    expect(upgraded.loadRoom('OLDR').code).toBe('OLDR');
    upgraded.saveRoom({ code: 'NEWR', phase: 'lobby', players: [], deadline: null, creator: 'abc' }, 5);
    expect(upgraded.countByCreator('abc')).toBe(1);
    upgraded.close();
  });

  it('config knows the new limits and rejects nonsense', () => {
    expect(resolveConfig()).toMatchObject({ maxRoomsPerIp: 2, idleLobbyMinutes: 120 });
    expect(() => resolveConfig({ maxRoomsPerIp: 0 })).toThrow();
    expect(() => resolveConfig({ idleLobbyMinutes: 0 })).toThrow();
    expect(resolveConfig({ idleLobbyMinutes: 15 }).idleLobbyMinutes).toBe(15);
  });

  it('with no known address (internal callers) the per-IP cap does not apply', () => {
    service.stop();
    service = new GameService({ db: openDb(':memory:'), config: { maxRoomsPerIp: 1 }, now: () => clock, timers: false });
    service.createRoom({ name: 'a' });
    expect(() => service.createRoom({ name: 'b' })).not.toThrow();
  });
});

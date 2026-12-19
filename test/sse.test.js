import { describe, it, expect, afterEach } from 'vitest';
import { openDb } from '../src/db.js';
import { GameService } from '../src/service.js';
import { buildApp } from '../src/app.js';

let app, service, base;
const clients = [];
afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  service?.stop();
  await app?.close();
});

async function boot() {
  const clock = { t: 1_700_000_000_000 };
  service = new GameService({ db: openDb(':memory:'), now: () => clock.t, timers: false, presenceGraceMs: Infinity });
  app = buildApp({ service, rateLimit: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${app.server.address().port}`;
  return clock;
}

/** A tiny cookie-keeping client that can also hold an SSE stream open. */
function player() {
  const jar = {};
  const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const post = async (path, body = {}) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie: cookie() }, body: JSON.stringify(body) });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const stream = async (code) => {
    const ctrl = new AbortController();
    const res = await fetch(`${base}/api/rooms/${code}/events`, { headers: { cookie: cookie() }, signal: ctrl.signal });
    const events = [];
    const s = { events, ended: false, res, close: () => ctrl.abort(), last: (name) => [...events].reverse().find((e) => e.event === name)?.data };
    clients.push(s);
    (async () => {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /event: (.*)/.exec(block)?.[1];
            const data = /data: (.*)/.exec(block)?.[1];
            if (ev) events.push({ event: ev, data: JSON.parse(data) });
          }
        }
      } catch { /* aborted */ }
      s.ended = true;
    })();
    return s;
  };
  return { jar, post, stream };
}

const until = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 15)); }
  throw new Error('timed out waiting for condition');
};
const items = (t) => ['a', 'b', 'c', 'd'].map((x, i) => ({ text: `${t}${x}`, truth: i < 2 }));

describe('live updates over SSE', () => {
  it('sends each player their own view: only the presenter sees the answer', async () => {
    await boot();
    const host = player(), guest = player();
    const { json: created } = await host.post('/api/rooms', { name: 'Host' });
    const code = created.code;
    await guest.post(`/api/rooms/${code}/join`, { name: 'Guest' });
    await host.post(`/api/rooms/${code}/team`, { team: 'red' });
    await guest.post(`/api/rooms/${code}/team`, { team: 'blue' });
    const hs = await host.stream(code);
    const gs = await guest.stream(code);
    await until(() => hs.last('state') && gs.last('state'));
    await host.post(`/api/rooms/${code}/start`);
    await host.post(`/api/rooms/${code}/statements`, { items: items('h') });
    await guest.post(`/api/rooms/${code}/statements`, { items: items('g') });
    await until(() => hs.last('state')?.phase === 'explain' && gs.last('state')?.phase === 'explain');
    const hv = hs.last('state'), gv = gs.last('state');
    const presenterView = hv.turn.playerId === hv.you ? hv : gv;
    const guesserView = presenterView === hv ? gv : hv;
    expect(typeof presenterView.turn.truth).toBe('boolean');
    expect(guesserView.turn.truth).toBeUndefined();
    expect(JSON.stringify(guesserView)).not.toMatch(/tokenHash/);
  });

  it('tells a kicked player and hangs up on them, with no more state afterwards', async () => {
    await boot();
    const host = player(), guest = player();
    const { json: created } = await host.post('/api/rooms', { name: 'Host' });
    const code = created.code;
    const { json: joined } = await guest.post(`/api/rooms/${code}/join`, { name: 'Guest' });
    const gs = await guest.stream(code);
    const hs = await host.stream(code);
    await until(() => gs.last('state') && hs.last('state'));
    await host.post(`/api/rooms/${code}/kick`, { playerId: joined.playerId });
    await until(() => gs.events.some((e) => e.event === 'kicked'));
    await until(() => gs.ended);
    expect(service.subs.get(code).size).toBe(1);
    expect(service.seen.has(joined.playerId)).toBe(false);
    const n = hs.events.length;
    await host.post(`/api/rooms/${code}/settings`, { spicy: false });
    await until(() => hs.events.length > n);
    expect(gs.events.filter((e) => e.event === 'state').at(-1).data.players.some((p) => p.id === joined.playerId)).toBe(true); // the last view it got predates the kick; nothing newer arrived
  });

  it('cleans up when a client disconnects and tells the others they went away', async () => {
    await boot();
    const host = player(), guest = player();
    const { json: created } = await host.post('/api/rooms', { name: 'Host' });
    const code = created.code;
    const { json: joined } = await guest.post(`/api/rooms/${code}/join`, { name: 'Guest' });
    const hs = await host.stream(code);
    const gs = await guest.stream(code);
    await until(() => hs.last('state')?.players.find((p) => p.id === joined.playerId)?.connected === true);
    gs.close();
    await until(() => hs.last('state')?.players.find((p) => p.id === joined.playerId)?.connected === false);
    expect(service.subs.get(code).size).toBe(1);
    hs.close();
    await until(() => !service.subs.has(code));
  });

  it('rejects the stream without a cookie and for unknown rooms', async () => {
    await boot();
    const host = player();
    const { json: created } = await host.post('/api/rooms', { name: 'Host' });
    expect((await fetch(`${base}/api/rooms/${created.code}/events`)).status).toBe(401);
    expect((await fetch(`${base}/api/rooms/ZZZZ/events`)).status).toBe(404);
  });

  it('writing to a stream whose socket already ended does not crash the server', async () => {
    await boot();
    const host = player(), guest = player();
    const { json: created } = await host.post('/api/rooms', { name: 'Host' });
    const code = created.code;
    const { json: joined } = await guest.post(`/api/rooms/${code}/join`, { name: 'Guest' });
    const gs = await guest.stream(code);
    await until(() => gs.last('state'));
    // Hammer broadcasts while the guest is being kicked and hung up on.
    await host.post(`/api/rooms/${code}/kick`, { playerId: joined.playerId });
    for (let i = 0; i < 20; i++) service.broadcast(service.getRoom(code));
    await until(() => gs.ended);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

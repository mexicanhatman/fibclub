import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as E from './engine.js';
import { decodeAvatar } from './jpeg.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', 'public');
const COOKIE_MAX_AGE = 30 * 86_400;

/** Tiny fixed-window limiter, keyed by IP + bucket. */
function limiter(max, windowMs, now) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const h = hits.get(key);
    if (!h || t < h.start || t - h.start > windowMs) { // t < start: the clock stepped backwards
      hits.set(key, { start: t, n: 1 });
      return true;
    }
    h.n++;
    if (hits.size > 5000) for (const [k, v] of hits) if (t - v.start > windowMs) hits.delete(k);
    return h.n <= max;
  };
}

/**
 * `trustProxy`: false (default) means req.ip is the socket address, so X-Forwarded-For is ignored. Behind a
 * reverse proxy pass its address(es), e.g. 'loopback' or ['loopback', 'uniquelocal'] (TRUST_PROXY env var).
 * Never `true`: that lets any client spoof its IP and dodge the rate limits.
 */
export function buildApp({ service, logger = false, secureCookies = false, rateLimit = true, trustProxy = false } = {}) {
  const app = Fastify({ logger, bodyLimit: 200 * 1024, trustProxy });
  app.register(cookie);
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
  });

  const mkLimit = (max) => (rateLimit ? limiter(max, 60_000, service.now) : () => true);
  const allowCreate = mkLimit(10); // rooms are scarce: 10 a minute per IP
  const allowJoin = mkLimit(40);
  const allowMiss = mkLimit(60); // wrong-room / not-a-member lookups, so codes can't be scanned
  const cookieName = (code) => `fc_${code}`;
  const cookieOpts = { path: '/', httpOnly: true, sameSite: 'lax', secure: secureCookies, maxAge: COOKIE_MAX_AGE };

  const setSession = (reply, code, token) => {
    reply.setCookie(cookieName(code), token, cookieOpts);
    // Hint so the home page can offer "back to your room" (read server-side via /api/me).
    reply.setCookie('fc_last', code, cookieOpts);
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof E.EngineError) return reply.code(err.status).send({ error: err.code, message: err.message });
    if (err.validation || err.statusCode === 400 || err.statusCode === 413) {
      return reply.code(err.statusCode || 400).send({ error: 'bad_request', message: 'Bad request.' });
    }
    req.log.error(err);
    return reply.code(500).send({ error: 'server', message: 'Something went wrong.' });
  });

  const requireAuth = (req, reply) => {
    const code = String(req.params.code || '').toUpperCase();
    const miss = (status, error, message) => {
      if (!allowMiss(`m:${req.ip}`)) reply.code(429).send({ error: 'slow_down', message: 'Slow down a little.' });
      else reply.code(status).send({ error, message });
      return null;
    };
    if (!service.getRoom(code)) return miss(404, 'no_room', 'No room with that code.');
    const a = service.auth(code, req.cookies[cookieName(code)]);
    if (!a) return miss(401, 'not_joined', 'You are not in this room.');
    return a;
  };

  /** Validate an avatar payload BEFORE anything is created. undefined = untouched, null = remove. */
  const parseAvatar = (avatar) => {
    if (avatar === undefined || avatar === null) return avatar;
    const buf = decodeAvatar(avatar);
    if (!buf) throw new E.EngineError('bad_avatar', 'That picture did not work. Try another.');
    return buf;
  };

  // On create/join a full photo store must not block playing: report it and carry on.
  const softAvatar = (code, pid, buf) => {
    if (buf === undefined) return false;
    try {
      service.setAvatar(code, pid, buf);
      return false;
    } catch (e) {
      if (e.code === 'photos_full') return true;
      throw e;
    }
  };

  // ---- health & session -----------------------------------------------------
  app.get('/healthz', async () => ({ ok: true }));

  app.get('/api/me', async (req) => {
    const code = req.cookies.fc_last;
    if (!code) return { room: null };
    const a = service.auth(code.toUpperCase(), req.cookies[cookieName(code.toUpperCase())]);
    return { room: a ? a.room.code : null };
  });

  // ---- create / join --------------------------------------------------------
  app.post('/api/rooms', async (req, reply) => {
    if (!allowCreate(`c:${req.ip}`)) return reply.code(429).send({ error: 'slow_down', message: 'Slow down a little.' });
    const { name, avatar } = req.body || {};
    E.cleanName(name);
    const avatarBuf = parseAvatar(avatar); // a bad picture must not leave an orphan room behind
    const { room, playerId, token } = service.createRoom({ name, creator: req.ip });
    const photoSkipped = softAvatar(room.code, playerId, avatarBuf);
    setSession(reply, room.code, token);
    return { code: room.code, playerId, photoSkipped };
  });

  app.post('/api/rooms/:code/join', async (req, reply) => {
    if (!allowJoin(`j:${req.ip}`)) return reply.code(429).send({ error: 'slow_down', message: 'Slow down a little.' });
    const code = String(req.params.code || '').toUpperCase();
    const { name, avatar } = req.body || {};
    const existingToken = req.cookies[cookieName(code)];
    const known = service.getRoom(code) && service.authPlayer(service.getRoom(code), existingToken);
    if (!known) E.cleanName(name); // brand-new players need a name; returning ones may omit it
    const avatarBuf = parseAvatar(avatar); // validate before a ghost player is added
    const { room, playerId, token, rejoined } = service.join({ code, token: existingToken, name });
    const photoSkipped = softAvatar(room.code, playerId, avatarBuf);
    setSession(reply, room.code, token);
    return { code: room.code, playerId, rejoined, photoSkipped };
  });

  // ---- state & live updates ---------------------------------------------------
  app.get('/api/rooms/:code/state', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    return service.view(a.room, a.player.id);
  });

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
      'X-Content-Type-Options': 'nosniff',
    });
    // A write to an ended or broken socket throws / emits 'error', which would take the whole
    // process down. Everything goes through `write`, and every exit path goes through `cleanup`.
    let closed = false;
    let unsub = () => {};
    let hb = null;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(hb);
      unsub();
      if (!res.writableEnded && !res.destroyed) res.end();
    };
    const write = (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(chunk);
      } catch {
        cleanup();
      }
    };
    res.on('error', cleanup);
    res.on('close', cleanup);
    req.raw.on('close', cleanup);

    write('retry: 1500\n\n');
    if (closed) return;
    const pid = a.player.id;
    unsub = service.subscribe(a.room.code, pid, (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`), cleanup);
    if (closed) return;
    hb = setInterval(() => {
      service.touch(pid);
      write(': hb\n\n');
    }, 15_000);
    hb.unref?.();
  });

  // ---- lobby ------------------------------------------------------------------
  const act = (fn) => async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    service.mutate(a.room.code, (room, ctx, now) => fn({ room, ctx, now, pid: a.player.id, body: req.body || {}, req }));
    return { ok: true };
  };

  app.post('/api/rooms/:code/profile', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    const { name, avatar } = req.body || {};
    const avatarBuf = parseAvatar(avatar);
    if (name !== undefined) service.mutate(a.room.code, (r) => E.setProfile(r, a.player.id, { name }));
    if (avatarBuf !== undefined) service.setAvatar(a.room.code, a.player.id, avatarBuf);
    return { ok: true };
  });

  // Forget "my last room" so Leave sticks (the per-room player cookie stays, so you can still rejoin by code).
  app.post('/api/leave', async (req, reply) => {
    reply.clearCookie('fc_last', { path: '/' });
    return { ok: true };
  });

  app.post('/api/rooms/:code/team', act(({ room, pid, body }) => E.setTeam(room, pid, body.team)));
  app.post('/api/rooms/:code/settings', act(({ room, pid, body }) => E.updateSettings(room, pid, body)));
  app.post('/api/rooms/:code/start', act(({ room, pid, now }) => E.startGame(room, pid, now)));
  app.post('/api/rooms/:code/kick', act(({ room, pid, body, now, ctx }) => {
    E.kick(room, pid, body.playerId, now, ctx);
    service.db.deleteAvatar(room.code, body.playerId);
    service.seen.delete(body.playerId);
  }));
  app.post('/api/rooms/:code/skip', act(({ room, pid, now, ctx, body }) => E.hostSkip(room, pid, now, ctx, body.phase)));
  app.post('/api/rooms/:code/claim-host', act(({ room, pid, ctx }) => E.claimHost(room, pid, ctx)));
  app.post('/api/rooms/:code/again', act(({ room, pid }) => E.playAgain(room, pid)));

  // ---- gameplay -----------------------------------------------------------------
  app.post('/api/rooms/:code/statements', act(({ room, pid, body, now, ctx }) => E.submitStatements(room, pid, body.items, now, ctx)));
  app.post('/api/rooms/:code/vote', act(({ room, pid, body, now, ctx }) => E.vote(room, pid, body.choice, now, ctx)));

  app.get('/api/rooms/:code/suggestions', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    return { items: service.suggestions(a.room, 3) };
  });

  // Photos are only for people in the room (the cookie rides along on same-origin <img> requests).
  // The bytes are user-supplied, so they are served inert: fixed type, nosniff, sandboxed CSP.
  app.get('/avatar/:code/:pid', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    const buf = service.db.getAvatar(a.room.code, req.params.pid);
    if (!buf) return reply.code(404).send();
    return reply
      .header('Content-Type', 'image/jpeg')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(buf);
  });

  // ---- static ---------------------------------------------------------------------
  const vendorFile = join(here, '..', 'node_modules', 'htm', 'preact', 'standalone.module.js');
  if (existsSync(vendorFile)) {
    const vendor = readFileSync(vendorFile);
    app.get('/vendor/htm-preact.js', async (req, reply) =>
      reply.header('Content-Type', 'text/javascript').header('Cache-Control', 'public, max-age=86400').send(vendor),
    );
  }
  app.register(fastifyStatic, { root: PUBLIC_DIR, maxAge: 0 });

  return app;
}

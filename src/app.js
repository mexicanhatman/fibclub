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
    if (!h || t - h.start > windowMs) {
      hits.set(key, { start: t, n: 1 });
      return true;
    }
    h.n++;
    if (hits.size > 5000) for (const [k, v] of hits) if (t - v.start > windowMs) hits.delete(k);
    return h.n <= max;
  };
}

export function buildApp({ service, logger = false, secureCookies = false, rateLimit = true } = {}) {
  const app = Fastify({ logger, bodyLimit: 200 * 1024, trustProxy: true });
  app.register(cookie);

  const allow = rateLimit ? limiter(40, 60_000, service.now) : () => true;
  const cookieName = (code) => `fc_${code}`;
  const cookieOpts = { path: '/', httpOnly: true, sameSite: 'lax', secure: secureCookies, maxAge: COOKIE_MAX_AGE };

  const setSession = (reply, code, token) => {
    reply.setCookie(cookieName(code), token, cookieOpts);
    // Non-secret hint so the home page can offer "back to your room".
    reply.setCookie('fc_last', code, { ...cookieOpts, httpOnly: false });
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
    if (!service.getRoom(code)) {
      reply.code(404).send({ error: 'no_room', message: 'No room with that code.' });
      return null;
    }
    const a = service.auth(code, req.cookies[cookieName(code)]);
    if (!a) {
      reply.code(401).send({ error: 'not_joined', message: 'You are not in this room.' });
      return null;
    }
    return a;
  };

  const withAvatar = (code, pid, avatar) => {
    if (avatar === undefined) return;
    if (avatar === null) return service.setAvatar(code, pid, null);
    const buf = decodeAvatar(avatar);
    if (!buf) throw new E.EngineError('bad_avatar', 'That picture did not work. Try another.');
    service.setAvatar(code, pid, buf);
  };

  // On create/join a full photo store must not block playing: report it and carry on.
  const softAvatar = (code, pid, avatar) => {
    try {
      withAvatar(code, pid, avatar);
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
    if (!allow(`c:${req.ip}`)) return reply.code(429).send({ error: 'slow_down', message: 'Slow down a little.' });
    const { name, avatar } = req.body || {};
    E.cleanName(name);
    const { room, playerId, token } = service.createRoom({ name });
    const photoSkipped = softAvatar(room.code, playerId, avatar);
    setSession(reply, room.code, token);
    return { code: room.code, playerId, photoSkipped };
  });

  app.post('/api/rooms/:code/join', async (req, reply) => {
    if (!allow(`j:${req.ip}`)) return reply.code(429).send({ error: 'slow_down', message: 'Slow down a little.' });
    const code = String(req.params.code || '').toUpperCase();
    const { name, avatar } = req.body || {};
    const existingToken = req.cookies[cookieName(code)];
    const known = service.getRoom(code) && service.authPlayer(service.getRoom(code), existingToken);
    if (!known) E.cleanName(name); // brand-new players need a name; returning ones may omit it
    const { room, playerId, token, rejoined } = service.join({ code, token: existingToken, name });
    const photoSkipped = softAvatar(room.code, playerId, avatar);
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
    });
    res.write('retry: 1500\n\n');
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const pid = a.player.id;
    const unsub = service.subscribe(a.room.code, pid, send, () => res.end());
    const hb = setInterval(() => {
      service.touch(pid);
      res.write(': hb\n\n');
    }, 15_000);
    req.raw.on('close', () => {
      clearInterval(hb);
      unsub();
    });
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
    if (name !== undefined) service.mutate(a.room.code, (r) => E.setProfile(r, a.player.id, { name }));
    withAvatar(a.room.code, a.player.id, avatar);
    return { ok: true };
  });

  app.post('/api/rooms/:code/team', act(({ room, pid, body }) => E.setTeam(room, pid, body.team)));
  app.post('/api/rooms/:code/settings', act(({ room, pid, body }) => E.updateSettings(room, pid, body)));
  app.post('/api/rooms/:code/start', act(({ room, pid, now }) => E.startGame(room, pid, now)));
  app.post('/api/rooms/:code/kick', act(({ room, pid, body, now, ctx }) => {
    E.kick(room, pid, body.playerId, now, ctx);
    service.db.deleteAvatar(room.code, body.playerId);
  }));
  app.post('/api/rooms/:code/skip', act(({ room, pid, now, ctx }) => E.hostSkip(room, pid, now, ctx)));
  app.post('/api/rooms/:code/again', act(({ room, pid }) => E.playAgain(room, pid)));

  // ---- gameplay -----------------------------------------------------------------
  app.post('/api/rooms/:code/statements', act(({ room, pid, body, now, ctx }) => E.submitStatements(room, pid, body.items, now, ctx)));
  app.post('/api/rooms/:code/vote', act(({ room, pid, body, now, ctx }) => E.vote(room, pid, body.choice, now, ctx)));

  app.get('/api/rooms/:code/suggestions', async (req, reply) => {
    const a = requireAuth(req, reply);
    if (!a) return;
    return { items: service.suggestions(a.room, 3) };
  });

  // Avatars are not secret (everyone in the room sees them) but ids are unguessable.
  app.get('/avatar/:code/:pid', async (req, reply) => {
    const buf = service.db.getAvatar(String(req.params.code).toUpperCase(), req.params.pid);
    if (!buf) return reply.code(404).send();
    return reply
      .header('Content-Type', 'image/jpeg')
      .header('Cache-Control', 'public, max-age=31536000, immutable')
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

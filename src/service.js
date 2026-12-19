import { randomBytes, createHash, randomUUID } from 'node:crypto';
import * as E from './engine.js';
import { suggest } from './generator.js';
import { resolveConfig } from './config.js';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ';
export const hashToken = (t) => createHash('sha256').update(t).digest('hex');
export const newToken = () => randomBytes(24).toString('base64url');

/**
 * Glue between the pure engine, SQLite, timers and live (SSE) connections.
 * All state changes go through `mutate`, which ticks, saves, re-arms the timer and broadcasts.
 */
export class GameService {
  constructor({ db, config = {}, now = () => Date.now(), rng = Math.random, timers = true, presenceGraceMs = 30_000 } = {}) {
    this.db = db;
    this.config = resolveConfig(config);
    this.roomTtlMs = this.config.roomTtlDays * 86_400_000;
    this.now = now;
    this.rng = rng;
    this.useTimers = timers;
    this.graceMs = presenceGraceMs;
    this.rooms = new Map();
    this.timers = new Map();
    this.subs = new Map(); // code -> Set<{pid, send}>
    this.seen = new Map(); // pid -> last activity ms
    this.sweeper = null;
  }

  /** Re-arm timers for games that were running when the process stopped. */
  start() {
    for (const r of this.db.timedRooms()) {
      this.rooms.set(r.code, r);
      for (const p of r.players) this.seen.set(p.id, this.now());
      this.arm(r);
    }
    if (this.useTimers) {
      this.sweeper = setInterval(() => this.purge(), 600_000); // idle lobbies are short-lived, so sweep often
      this.sweeper.unref();
    }
  }

  stop() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    clearInterval(this.sweeper);
    for (const set of this.subs.values()) for (const s of set) s.close?.();
    this.subs.clear();
  }

  /** Delete rooms (and their photos) untouched for the configured TTL. Rooms people are connected to are kept. */
  purge() {
    const gone = [];
    const idleMs = this.config.idleLobbyMinutes * 60_000;
    const stale = new Set([...this.db.expiredCodes(this.now() - this.roomTtlMs), ...this.db.idleCodes(this.now() - idleMs)]);
    for (const c of stale) {
      if (this.subs.get(c)?.size) continue; // someone is still watching: not abandoned
      const room = this.getRoom(c);
      for (const p of room?.players || []) this.seen.delete(p.id);
      this.db.deleteRoom(c); // rooms + avatars in one transaction
      this.rooms.delete(c);
      this.subs.delete(c);
      clearTimeout(this.timers.get(c));
      this.timers.delete(c);
      gone.push(c);
    }
    return gone;
  }

  // ---- presence -----------------------------------------------------------
  touch(pid) {
    this.seen.set(pid, this.now());
  }

  connected(code, pid) {
    return (this.subs.get(code) ? [...this.subs.get(code)] : []).some((s) => s.pid === pid);
  }

  ctx(room) {
    return {
      rng: this.rng,
      isPresent: (p) => this.connected(room.code, p.id) || this.now() - (this.seen.get(p.id) ?? 0) < this.graceMs,
    };
  }

  // ---- rooms --------------------------------------------------------------
  getRoom(code) {
    code = String(code || '').toUpperCase();
    let r = this.rooms.get(code);
    if (!r) {
      r = this.db.loadRoom(code);
      if (r) this.rooms.set(code, r);
    }
    return r || null;
  }

  newCode() {
    for (let i = 0; i < 200; i++) {
      let c = '';
      for (let j = 0; j < 4; j++) c += CODE_ALPHABET[Math.floor(this.rng() * CODE_ALPHABET.length)];
      if (!this.getRoom(c)) return c;
    }
    throw new E.EngineError('no_codes', 'Out of room codes, try again later.', 503);
  }

  /** Only a short hash of the creator's address is kept: enough to count rooms per person, not to identify them. */
  static creatorKey(ip) {
    return ip ? createHash('sha256').update(String(ip)).digest('hex').slice(0, 16) : null;
  }

  createRoom({ name, creator }) {
    const key = GameService.creatorKey(creator);
    const full = () => this.db.countRooms() >= this.config.maxRooms;
    const mine = () => (key ? this.db.countByCreator(key) : 0);
    if (full() || mine() >= this.config.maxRoomsPerIp) this.purge(); // free up expired and idle ones first
    if (key && mine() >= this.config.maxRoomsPerIp) {
      throw new E.EngineError(
        'too_many_rooms',
        `You already have ${this.config.maxRoomsPerIp} room(s) open. Finish or leave one (idle lobbies close by themselves) before hosting another.`,
        429,
      );
    }
    if (full()) {
      throw new E.EngineError('server_full', "Sorry, the server's full right now: too many games are running. Try again later!", 503);
    }
    const token = newToken();
    const id = randomUUID().slice(0, 8);
    const room = E.newRoom({ code: this.newCode(), hostId: id, now: this.now() });
    room.creator = key;
    E.addPlayer(room, { id, tokenHash: hashToken(token), name }, this.ctx(room));
    this.rooms.set(room.code, room);
    this.touch(id);
    this.persist(room);
    return { room, playerId: id, token };
  }

  /** Join (or rejoin, when the token already belongs to a player in the room). */
  join({ code, token, name }) {
    const room = this.getRoom(code);
    if (!room) throw new E.EngineError('no_room', 'No room with that code.', 404);
    const existing = token ? this.authPlayer(room, token) : null;
    if (existing) {
      this.touch(existing.id);
      if (name) this.mutate(room.code, (r) => E.setProfile(r, existing.id, { name }));
      return { room, playerId: existing.id, token, rejoined: true };
    }
    if (room.players.length >= this.config.maxPlayersPerRoom) {
      throw new E.EngineError('room_full', 'This room is full.', 409);
    }
    const newTok = newToken();
    const id = randomUUID().slice(0, 8);
    this.mutate(room.code, (r, ctx) => E.addPlayer(r, { id, tokenHash: hashToken(newTok), name }, ctx));
    this.touch(id);
    return { room, playerId: id, token: newTok, rejoined: false };
  }

  authPlayer(room, token) {
    if (!token || typeof token !== 'string') return null;
    const h = hashToken(token);
    return room.players.find((p) => p.tokenHash === h) || null;
  }

  /** @returns {{room, player}|null} */
  auth(code, token) {
    const room = this.getRoom(code);
    if (!room) return null;
    const player = this.authPlayer(room, token);
    if (!player) return null;
    this.touch(player.id);
    this.tickRoom(room);
    return { room, player };
  }

  // ---- mutation -----------------------------------------------------------
  tickRoom(room) {
    if (E.tick(room, this.now(), this.ctx(room))) {
      this.persist(room);
      this.broadcast(room);
    }
  }

  /** Run `fn(room, ctx, now)`, then tick, save, re-arm and broadcast. */
  mutate(code, fn) {
    const room = this.getRoom(code);
    if (!room) throw new E.EngineError('no_room', 'No room with that code.', 404);
    const ctx = this.ctx(room);
    const now = this.now();
    E.tick(room, now, ctx);
    const out = fn ? fn(room, ctx, now) : undefined;
    E.tick(room, now, ctx);
    this.persist(room);
    this.broadcast(room);
    return out;
  }

  /** Timer callback. Also handy for tests with a fake clock. */
  advance(code) {
    const room = this.getRoom(code);
    if (!room) return;
    if (E.tick(room, this.now(), this.ctx(room))) {
      this.persist(room);
      this.broadcast(room);
    } else if (room.deadline != null) {
      this.arm(room); // fired early (or the delay was clamped): wait again, no write, no broadcast
    }
  }

  persist(room) {
    this.db.saveRoom(room, this.now());
    this.arm(room);
  }

  arm(room) {
    clearTimeout(this.timers.get(room.code));
    this.timers.delete(room.code);
    if (!this.useTimers || room.deadline == null) return;
    // setTimeout overflows (and fires immediately) past 2^31-1 ms, so clamp and re-arm in advance().
    const wait = Math.min(Math.max(0, room.deadline - this.now()) + 5, 2_147_483_647);
    const t = setTimeout(() => {
      try {
        this.advance(room.code);
      } catch {
        /* room vanished */
      }
    }, wait);
    t.unref?.();
    this.timers.set(room.code, t);
  }

  // ---- avatars ------------------------------------------------------------
  setAvatar(code, pid, buf) {
    if (buf && !this.db.hasAvatar(code, pid) && this.db.countAvatars() >= this.config.maxAvatars) {
      this.purge();
      if (this.db.countAvatars() >= this.config.maxAvatars) {
        throw new E.EngineError('photos_full', 'Photo storage is full, so you will have to go without a picture.', 507);
      }
    }
    this.mutate(code, (room) => {
      E.markAvatar(room, pid, !!buf); // validates the player first, so a bad pid can't orphan a BLOB
      if (buf) this.db.saveAvatar(code, pid, buf);
      else this.db.deleteAvatar(code, pid);
    });
  }

  // ---- views / live -------------------------------------------------------
  view(room, pid) {
    return E.viewFor(room, pid, this.now(), this.ctx(room), (p) => this.connected(room.code, p.id));
  }

  broadcast(room) {
    const set = this.subs.get(room.code);
    if (!set) return;
    for (const s of [...set]) {
      if (!room.players.some((p) => p.id === s.pid)) {
        // kicked (or otherwise removed): tell them, then hang up so they get no more state
        set.delete(s);
        this.seen.delete(s.pid);
        s.send('kicked', {});
        s.close?.();
        continue;
      }
      s.send('state', this.view(room, s.pid));
    }
  }

  subscribe(code, pid, send, close) {
    const room = this.getRoom(code);
    const sub = { pid, send, close };
    if (!this.subs.has(code)) this.subs.set(code, new Set());
    this.subs.get(code).add(sub);
    this.touch(pid);
    this.broadcast(room); // presence changed: everyone learns about the new dot
    return () => {
      const set = this.subs.get(code);
      set?.delete(sub);
      if (set && set.size === 0) this.subs.delete(code);
      const r = this.getRoom(code);
      if (r?.players.some((p) => p.id === pid)) this.touch(pid); // don't resurrect a kicked/purged player's entry
      if (r) this.broadcast(r);
    };
  }

  suggestions(room, n = 3) {
    return suggest(n, { spicy: room.settings.spicy, rng: this.rng });
  }
}

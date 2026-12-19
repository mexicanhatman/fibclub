import { describe, it, expect, vi, afterEach } from 'vitest';
import { openDb } from '../src/db.js';
import { GameService } from '../src/service.js';
import * as E from '../src/engine.js';
import { fakeJpeg } from './helpers.js';

const DAY = 86_400_000;
const items = (t) => ['a', 'b', 'c', 'd'].map((x, i) => ({ text: `${t}${x}`, truth: i < 2 }));
const live = [];
function make(opts = {}) {
  const clock = { t: 1_700_000_000_000 };
  const db = opts.db || openDb(':memory:');
  const service = new GameService({ db, now: () => clock.t, timers: false, presenceGraceMs: Infinity, ...opts });
  live.push(service);
  return { clock, db, service };
}
afterEach(() => { for (const s of live.splice(0)) s.stop(); vi.restoreAllMocks(); });

/** 1 v 1 room, started, both written -> in `explain`. */
function inExplain(service) {
  const h = service.createRoom({ name: 'Host' });
  const g = service.join({ code: h.room.code, name: 'Guest' });
  const code = h.room.code;
  service.mutate(code, (r) => { r.players[0].team = 'red'; r.players[1].team = 'blue'; });
  service.mutate(code, (r, ctx, now) => E.startGame(r, h.playerId, now));
  for (const id of [h.playerId, g.playerId]) service.mutate(code, (r, ctx, now) => E.submitStatements(r, id, items(id), now, ctx));
  return { code, host: h.playerId, guest: g.playerId, room: service.getRoom(code) };
}

describe('timers & restart', () => {
  it('start() re-arms timers for in-progress rooms and the game carries on after a restart', () => {
    const { clock, db, service } = make();
    const { code } = inExplain(service);
    expect(service.getRoom(code).phase).toBe('explain');
    service.stop();
    const again = new GameService({ db, now: () => clock.t, timers: true, presenceGraceMs: Infinity });
    live.push(again);
    again.start();
    expect(again.timers.has(code)).toBe(true); // the deadline is armed again
    clock.t = again.getRoom(code).deadline + 1;
    again.advance(code);
    expect(again.getRoom(code).phase).toBe('question');
  });

  it('advance() before the deadline neither writes to the db nor broadcasts', () => {
    const { clock, db, service } = make();
    const { code, host } = inExplain(service);
    const send = vi.fn();
    service.subscribe(code, host, send, () => {});
    send.mockClear();
    const save = vi.spyOn(db, 'saveRoom');
    clock.t = service.getRoom(code).deadline - 10;
    service.advance(code);
    expect(save).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(service.getRoom(code).phase).toBe('explain');
    clock.t += 20;
    service.advance(code);
    expect(save).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalled();
  });

  it('clamps timer delays below the 32-bit setTimeout limit', () => {
    const { clock, service } = make({ timers: true });
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const room = { code: 'ABCD', deadline: clock.t + 40 * DAY };
    service.arm(room);
    const delays = spy.mock.calls.map((c) => c[1]);
    expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
    service.stop();
  });
});

describe('purge', () => {
  it('removes expired rooms with their photos, timers and presence entries', () => {
    const { clock, db, service } = make();
    const { code, host, guest } = inExplain(service);
    service.setAvatar(code, host, fakeJpeg());
    expect(db.countAvatars()).toBe(1);
    clock.t += 8 * DAY;
    expect(service.purge()).toEqual([code]);
    expect(db.countAvatars()).toBe(0);
    expect(db.countRooms()).toBe(0);
    expect(service.seen.has(host)).toBe(false);
    expect(service.seen.has(guest)).toBe(false);
    expect(service.timers.has(code)).toBe(false);
  });

  it('never purges a room somebody is still connected to', () => {
    const { clock, service } = make();
    const { code, host } = inExplain(service);
    const off = service.subscribe(code, host, () => {}, () => {});
    clock.t += 30 * DAY;
    expect(service.purge()).toEqual([]);
    off();
    expect(service.purge()).toEqual([code]);
  });

  it('subscribe/unsubscribe leaves no empty sets behind', () => {
    const { service } = make();
    const { code, host } = inExplain(service);
    const off = service.subscribe(code, host, () => {}, () => {});
    expect(service.subs.get(code).size).toBe(1);
    off();
    expect(service.subs.has(code)).toBe(false);
  });

  it('a purge is atomic: a failure rolls everything back', () => {
    const { clock, db, service } = make();
    const { code, host } = inExplain(service);
    service.setAvatar(code, host, fakeJpeg());
    clock.t += 8 * DAY;
    const orig = db.raw.exec.bind(db.raw);
    const del = vi.spyOn(db.raw, 'exec').mockImplementation((sql) => {
      if (sql === 'COMMIT') throw new Error('disk full'); // fail at the very end, after both DELETEs ran
      return orig(sql);
    });
    expect(() => service.purge()).toThrow(/disk full/);
    del.mockRestore();
    expect(db.countAvatars()).toBe(1);
    expect(db.countRooms()).toBe(1);
  });
});

describe('avatars never orphan', () => {
  it('setAvatar for an unknown player stores nothing', () => {
    const { db, service } = make();
    const { code } = inExplain(service);
    expect(() => service.setAvatar(code, 'ghost', fakeJpeg())).toThrow();
    expect(db.countAvatars()).toBe(0);
  });
});

describe('limits', () => {
  it('refuses new rooms past the cap and says why', () => {
    const { service } = make({ config: { maxRooms: 2 } });
    service.createRoom({ name: 'a' });
    service.createRoom({ name: 'b' });
    expect(() => service.createRoom({ name: 'c' })).toThrow(/full/i);
  });
});

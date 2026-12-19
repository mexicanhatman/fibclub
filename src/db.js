import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Thin SQLite store. Rooms are stored as JSON documents; avatars as BLOBs. */
export function openDb(file = ':memory:') {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS rooms (
      code       TEXT PRIMARY KEY,
      data       TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      phase      TEXT,
      creator    TEXT
    );
    CREATE TABLE IF NOT EXISTS avatars (
      room_code TEXT NOT NULL,
      player_id TEXT NOT NULL,
      jpeg      BLOB NOT NULL,
      PRIMARY KEY (room_code, player_id)
    );
  `);

  // Databases made before the per-IP and idle-lobby limits lack these two columns.
  const cols = db.prepare('PRAGMA table_info(rooms)').all().map((c) => c.name);
  if (!cols.includes('phase')) db.exec('ALTER TABLE rooms ADD COLUMN phase TEXT');
  if (!cols.includes('creator')) db.exec('ALTER TABLE rooms ADD COLUMN creator TEXT');

  const q = {
    get: db.prepare('SELECT data FROM rooms WHERE code = ?'),
    put: db.prepare(
      'INSERT INTO rooms (code, data, updated_at, phase, creator) VALUES (?, ?, ?, ?, ?) ON CONFLICT(code) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, phase = excluded.phase, creator = excluded.creator',
    ),
    idle: db.prepare("SELECT code FROM rooms WHERE phase IN ('lobby', 'finished') AND updated_at < ?"),
    byCreator: db.prepare('SELECT COUNT(*) AS n FROM rooms WHERE creator = ?'),
    active: db.prepare('SELECT code, data FROM rooms'),
    old: db.prepare('SELECT code FROM rooms WHERE updated_at < ?'),
    delRoom: db.prepare('DELETE FROM rooms WHERE code = ?'),
    delAvatars: db.prepare('DELETE FROM avatars WHERE room_code = ?'),
    putAv: db.prepare(
      'INSERT INTO avatars (room_code, player_id, jpeg) VALUES (?, ?, ?) ON CONFLICT(room_code, player_id) DO UPDATE SET jpeg = excluded.jpeg',
    ),
    getAv: db.prepare('SELECT jpeg FROM avatars WHERE room_code = ? AND player_id = ?'),
    delAv: db.prepare('DELETE FROM avatars WHERE room_code = ? AND player_id = ?'),
    countRooms: db.prepare('SELECT COUNT(*) AS n FROM rooms'),
    countAv: db.prepare('SELECT COUNT(*) AS n FROM avatars'),
    hasAv: db.prepare('SELECT 1 AS x FROM avatars WHERE room_code = ? AND player_id = ?'),
  };

  return {
    raw: db,
    loadRoom(code) {
      const row = q.get.get(code);
      return row ? JSON.parse(row.data) : null;
    },
    saveRoom(room, now) {
      q.put.run(room.code, JSON.stringify(room), now, room.phase, room.creator ?? null);
    },
    /** Rooms that still have a running timer. */
    timedRooms() {
      return q.active.all().map((r) => JSON.parse(r.data)).filter((r) => r.deadline != null);
    },
    expiredCodes(cutoff) {
      return q.old.all(cutoff).map((r) => r.code);
    },
    /** Lobbies and finished games nobody has touched since `cutoff`. */
    idleCodes(cutoff) {
      return q.idle.all(cutoff).map((r) => r.code);
    },
    countByCreator: (creator) => q.byCreator.get(creator).n,
    /** Remove a room and all its photos atomically. */
    deleteRoom(code) {
      db.exec('BEGIN');
      try {
        q.delAvatars.run(code);
        q.delRoom.run(code);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    saveAvatar(code, playerId, buf) {
      q.putAv.run(code, playerId, buf);
    },
    getAvatar(code, playerId) {
      const row = q.getAv.get(code, playerId);
      return row ? Buffer.from(row.jpeg) : null;
    },
    deleteAvatar(code, playerId) {
      q.delAv.run(code, playerId);
    },
    hasAvatar: (code, playerId) => !!q.hasAv.get(code, playerId),
    countRooms: () => q.countRooms.get().n,
    countAvatars: () => q.countAv.get().n,
    close() {
      db.close();
    },
  };
}

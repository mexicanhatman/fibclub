import { readFileSync, existsSync } from 'node:fs';

/** Server-side limits. Override any of them in a JSON file (CONFIG_PATH, default ./data/config.json). */
export const DEFAULT_CONFIG = Object.freeze({
  maxRooms: 5, // concurrent rooms; new rooms are refused beyond this
  roomTtlDays: 7, // rooms (and their photos) untouched this long get deleted
  maxPlayersPerRoom: 20,
  maxRoomsPerIp: 2, // live rooms one IP may hold at once (stops one person filling every slot)
  idleLobbyMinutes: 120, // a lobby (or finished game) nobody is connected to is deleted after this long
  maxAvatars: 100, // total photos stored across all rooms
});

export function loadConfig(path = process.env.CONFIG_PATH || './data/config.json') {
  let user = {};
  if (path && existsSync(path)) {
    try {
      user = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      throw new Error(`Could not parse config file ${path}: ${e.message}`);
    }
  }
  return resolveConfig(user);
}

// Smallest sensible value for each limit. maxAvatars may be 0 (= no photos at all).
const MINIMUM = { maxRooms: 1, roomTtlDays: 0.01, maxPlayersPerRoom: 2, maxAvatars: 0, maxRoomsPerIp: 1, idleLobbyMinutes: 1 };

export function resolveConfig(user = {}) {
  const cfg = { ...DEFAULT_CONFIG };
  for (const k of Object.keys(DEFAULT_CONFIG)) {
    if (user[k] === undefined) continue;
    const v = Number(user[k]);
    if (!Number.isFinite(v) || v < MINIMUM[k]) throw new Error(`Config "${k}" must be a number >= ${MINIMUM[k]}`);
    cfg[k] = v;
  }
  return cfg;
}

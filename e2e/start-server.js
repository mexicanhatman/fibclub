// Boots the real server against a throwaway database for the e2e suite.
import { rmSync, mkdirSync, writeFileSync } from 'node:fs';
rmSync('.e2e', { recursive: true, force: true });
mkdirSync('.e2e', { recursive: true });
writeFileSync('.e2e/config.json', JSON.stringify({ maxRooms: 1000, maxRoomsPerIp: 1000, maxAvatars: 1000, maxPlayersPerRoom: 20, roomTtlDays: 7 }));
process.env.DB_PATH = '.e2e/fib.db';
process.env.CONFIG_PATH = '.e2e/config.json';
await import('../src/index.js');

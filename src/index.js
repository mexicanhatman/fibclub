import { buildApp } from './app.js';
import { openDb } from './db.js';
import { GameService } from './service.js';
import { loadConfig } from './config.js';

const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/fib.db';
const config = loadConfig(); // ./data/config.json (or CONFIG_PATH): maxRooms, roomTtlDays, maxAvatars, ...

const db = openDb(DB_PATH);
const service = new GameService({ db, config });
service.start();
service.purge();

// TRUST_PROXY = comma-separated addresses/ranges of the reverse proxy in front of us, e.g.
// "loopback,uniquelocal" (also accepts CIDRs). Unset = trust nobody, so X-Forwarded-For is ignored.
// Never "true": that would let any client spoof its IP and dodge the rate limits.
const trustProxy = process.env.TRUST_PROXY ? process.env.TRUST_PROXY.split(',').map((s) => s.trim()).filter(Boolean) : false;
const app = buildApp({ service, logger: { level: process.env.LOG_LEVEL || 'info' }, secureCookies: process.env.COOKIE_SECURE === '1', trustProxy });
app.log.info({ config }, 'limits');
await app.listen({ port: PORT, host: '0.0.0.0' });

const shutdown = async () => {
  service.stop(); // closes live SSE streams so app.close() doesn't wait on them
  await app.close();
  db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

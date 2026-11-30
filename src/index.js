import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { migrate } from './migrate.js';
import { buildApp } from './server.js';
import { purgeExpired } from './auth/sessions.js';
import { createBankClient } from './bank/factory.js';
import { runDueSyncs } from './bank/sync.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);

const applied = await migrate(pool);
if (applied.length) console.log(`Applied migrations: ${applied.join(', ')}`);

const bankClient = createBankClient(config);
const app = await buildApp({ config, pool, logger: { level: 'info' }, bankClient });

const cleanup = setInterval(() => purgeExpired(pool).catch((e) => app.log.error(e)), 6 * 60 * 60 * 1000);
cleanup.unref();

// Daily bank sync: check every 30 minutes whether any connection is due.
let syncing = false;
const syncTimer = bankClient
  ? setInterval(async () => {
      if (syncing) return;
      syncing = true;
      try {
        const results = await runDueSyncs({ pool, client: bankClient, syncHour: config.syncHour, log: (m) => app.log.warn(m) });
        for (const r of results) app.log.info({ fetched: r.fetched, inserted: r.inserted, error: r.error }, 'bank sync');
      } catch (err) {
        app.log.error(err, 'bank sync run failed');
      } finally {
        syncing = false;
      }
    }, 30 * 60 * 1000)
  : null;
syncTimer?.unref();

const shutdown = async () => {
  clearInterval(cleanup);
  if (syncTimer) clearInterval(syncTimer);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.port, host: config.host });

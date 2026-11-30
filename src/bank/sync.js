import { BankApiError } from './client.js';
import { assignExternalIds, normalizeTransaction } from './normalize.js';
import { audit } from '../households.js';
import { applyRules } from '../categories.js';

const OVERLAP_DAYS = 7; // refetch a week each time, in case the bank books late
const INITIAL_DAYS = [730, 90]; // first sync: as far back as the bank allows, else 90 days

const isoDate = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86_400_000);

async function fetchWithFallback(client, account, today) {
  const dateTo = isoDate(today);
  if (account.last_synced_through) {
    const from = addDays(new Date(`${account.last_synced_through}T00:00:00Z`), -OVERLAP_DAYS);
    return client.getTransactions(account.provider_uid, { dateFrom: isoDate(from), dateTo });
  }
  let lastError;
  for (const days of INITIAL_DAYS) {
    try {
      return await client.getTransactions(account.provider_uid, { dateFrom: isoDate(addDays(today, -days)), dateTo });
    } catch (err) {
      // A bank that refuses a long history answers 400/422: try a shorter one.
      if (err instanceof BankApiError && [400, 422].includes(err.status)) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function saveTransactions(pool, account, rawTransactions) {
  const rows = assignExternalIds(rawTransactions.map(normalizeTransaction).filter(Boolean));
  let inserted = 0;
  for (const r of rows) {
    const res = await pool.query(
      `INSERT INTO bank_transactions
         (household_id, account_id, external_id, booking_date, amount, currency, description, counterparty, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (account_id, external_id) DO NOTHING`,
      [account.household_id, account.id, r.externalId, r.bookingDate, r.amount, r.currency, r.description, r.counterparty, r.raw],
    );
    inserted += res.rowCount;
  }
  return { fetched: rows.length, inserted };
}

// Pulls new transactions for every account of one connection.
// Never throws for bank problems: it records them on the connection and returns a result.
export async function syncConnection({ pool, client, connection, today = new Date(), log = () => {} }) {
  const { rows: accounts } = await pool.query(
    'SELECT * FROM accounts WHERE connection_id = $1 AND household_id = $2 AND provider_uid IS NOT NULL ORDER BY created_at',
    [connection.id, connection.household_id],
  );
  const result = { fetched: 0, inserted: 0, accounts: accounts.length, error: null, status: connection.status };

  const finish = async (status, error) => {
    result.status = status;
    result.error = error;
    await pool.query(
      `UPDATE bank_connections
          SET status = $2, last_error = $3, last_sync_at = CASE WHEN $3::text IS NULL THEN now() ELSE last_sync_at END
        WHERE id = $1`,
      [connection.id, status, error],
    );
    await audit(pool, {
      householdId: connection.household_id,
      action: error ? 'bank_sync_failed' : 'bank_sync',
      detail: error ?? `fetched=${result.fetched} inserted=${result.inserted}`,
    });
    return result;
  };

  try {
    for (const account of accounts) {
      const txs = await fetchWithFallback(client, account, today);
      const saved = await saveTransactions(pool, account, txs);
      result.fetched += saved.fetched;
      result.inserted += saved.inserted;
      await pool.query('UPDATE accounts SET last_synced_through = $2 WHERE id = $1', [account.id, isoDate(today)]);

      // Balances are a bonus: a failure here must not stop the sync.
      try {
        const balances = await client.getBalances(account.provider_uid);
        await pool.query('UPDATE accounts SET balances = $2, balances_at = now() WHERE id = $1', [account.id, JSON.stringify(balances)]);
      } catch (err) {
        log(`balance fetch failed for account ${account.id}: ${err.message}`);
      }
    }
    // New lines get their category from the saved rules. A failure here must not fail the sync.
    try {
      await applyRules(pool, connection.household_id);
    } catch (err) {
      log(`applying category rules failed: ${err.message}`);
    }
    return await finish('active', null);
  } catch (err) {
    if (err instanceof BankApiError && err.isAuthProblem) {
      return finish('expired', 'The bank no longer accepts this connection. Reconnect to continue syncing.');
    }
    if (err instanceof BankApiError && err.isRateLimit) {
      return finish('active', 'The bank limited requests (usually 4 a day). It will try again later.');
    }
    log(`sync failed: ${err.message}`);
    return finish('active', `Sync failed: ${err.message}`.slice(0, 300));
  }
}

// Connections whose daily sync is due now.
export async function dueConnections(pool, { now = new Date(), syncHour = 5 } = {}) {
  await pool.query(
    `UPDATE bank_connections SET status = 'expired', last_error = 'The bank consent has ended. Reconnect to continue syncing.'
      WHERE status = 'active' AND valid_until IS NOT NULL AND valid_until < $1`,
    [now],
  );
  if (now.getHours() < syncHour) return [];
  const { rows } = await pool.query(
    `SELECT * FROM bank_connections
      WHERE status = 'active' AND session_id IS NOT NULL
        AND (last_sync_at IS NULL OR last_sync_at < $1::timestamptz - interval '23 hours')
      ORDER BY created_at`,
    [now],
  );
  return rows;
}

export async function runDueSyncs({ pool, client, now = new Date(), syncHour, log = () => {} }) {
  const due = await dueConnections(pool, { now, syncHour });
  const results = [];
  for (const connection of due) {
    results.push(await syncConnection({ pool, client, connection, today: now, log }));
  }
  return results;
}

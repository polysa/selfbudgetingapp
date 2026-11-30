import { randomBytes } from 'node:crypto';
import { tx } from '../db.js';
import { last4Of } from './normalize.js';

const MAX_VALIDITY_FALLBACK_DAYS = 90;
const STATE_MINUTES = 15; // how long a started bank login stays valid

export class ConnectError extends Error {}

// Finds our bank in Enable Banking's list and returns how long a consent may last.
export async function resolveBank(client, { bankName, bankCountry }) {
  const list = await client.listAspsps(bankCountry);
  const match = list.find((a) => a.name === bankName);
  if (!match) {
    const similar = list.map((a) => a.name).filter((n) => n.toLowerCase().includes(bankName.split(' ')[0].toLowerCase()));
    throw new ConnectError(
      `Bank "${bankName}" (${bankCountry}) is not in Enable Banking's list.` +
        (similar.length ? ` Similar names: ${similar.join(', ')}.` : ''),
    );
  }
  const seconds = Number(match.maximum_consent_validity);
  const days = Number.isFinite(seconds) && seconds > 0 ? Math.min(180, Math.floor(seconds / 86400)) : MAX_VALIDITY_FALLBACK_DAYS;
  return { name: match.name, country: bankCountry, validityDays: Math.max(days, 1) };
}

// Step 1: record a pending connection and get the bank login address.
export async function beginConnection({ pool, client, config, householdId, userId, bank: chosen, now = new Date() }) {
  if (!config.publicUrl.startsWith('https://')) {
    throw new ConnectError('PUBLIC_URL must be the https address of this app (needed for the bank redirect).');
  }
  const bank = await resolveBank(client, {
    bankName: chosen?.name ?? config.bankName,
    bankCountry: chosen?.country ?? config.bankCountry,
  });
  const state = randomBytes(24).toString('base64url');
  const validUntil = new Date(now.getTime() + bank.validityDays * 86_400_000);

  const { rows } = await pool.query(
    `INSERT INTO bank_connections (household_id, aspsp_name, aspsp_country, state, created_by, valid_until)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [householdId, bank.name, bank.country, state, userId, validUntil],
  );
  try {
    const auth = await client.startAuth({
      aspspName: bank.name,
      aspspCountry: bank.country,
      redirectUrl: `${config.publicUrl}/bank/callback`,
      state,
      validUntil,
    });
    return { connectionId: rows[0].id, url: auth.url };
  } catch (err) {
    await pool.query("UPDATE bank_connections SET status = 'failed', state = NULL, last_error = $2 WHERE id = $1", [
      rows[0].id,
      err.message.slice(0, 300),
    ]);
    throw err;
  }
}

// Step 2: the bank sent the person back with a code. Finish the session and save the accounts.
export async function completeConnection({ pool, client, householdId, state, code, now = new Date() }) {
  const { rows } = await pool.query(
    `SELECT * FROM bank_connections
      WHERE state = $1 AND household_id = $2 AND status = 'pending' AND created_at > $3::timestamptz - make_interval(mins => $4)`,
    [state, householdId, now, STATE_MINUTES],
  );
  const connection = rows[0];
  if (!connection) throw new ConnectError('This bank login has expired or was not started here. Start again.');

  const session = await client.createSession(code);
  const validUntil = session.access?.valid_until ? new Date(session.access.valid_until) : connection.valid_until;
  const sessionAccounts = session.accounts ?? [];
  if (sessionAccounts.length === 0) {
    await pool.query("UPDATE bank_connections SET status = 'failed', state = NULL, last_error = $2 WHERE id = $1", [
      connection.id,
      'The bank returned no accounts. Link your accounts in the Enable Banking portal first, then try again.',
    ]);
    throw new ConnectError('The bank returned no accounts. Link your accounts in the Enable Banking portal first, then try again.');
  }

  // Save everything together, so a failure half-way never leaves a connection without its accounts.
  await tx(pool, async (db) => {
    await db.query(
      `UPDATE bank_connections
          SET status = 'active', state = NULL, session_id = $2, valid_until = $3, connected_at = now(), last_error = NULL
        WHERE id = $1`,
      [connection.id, session.session_id, validUntil],
    );

    for (const a of sessionAccounts) {
      const hash = a.identification_hash ?? (Array.isArray(a.identification_hashes) ? a.identification_hashes[0] : null) ?? null;
      const last4 = last4Of(a.account_id);
      const existing = hash
        ? (await db.query('SELECT id FROM accounts WHERE household_id = $1 AND identification_hash = $2', [householdId, hash])).rows[0]
        : null;
      if (existing) {
        // A reconnect: same account, new session.
        await db.query(
          'UPDATE accounts SET connection_id = $2, provider_uid = $3, currency = $4, last4 = COALESCE($5, last4) WHERE id = $1',
          [existing.id, connection.id, a.uid, a.currency ?? 'EUR', last4],
        );
      } else {
        await db.query(
          `INSERT INTO accounts (household_id, connection_id, provider_uid, identification_hash, name, last4, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [householdId, connection.id, a.uid, hash, a.name || `${connection.aspsp_name}${last4 ? ` ${last4}` : ''}`, last4, a.currency ?? 'EUR'],
        );
      }
    }

    // Older consents for the same bank are now superseded.
    await db.query(
      `UPDATE bank_connections SET status = 'replaced'
        WHERE household_id = $1 AND aspsp_name = $2 AND status IN ('active', 'expired') AND id <> $3`,
      [householdId, connection.aspsp_name, connection.id],
    );
  });
  return { ...connection, status: 'active', session_id: session.session_id, accounts: sessionAccounts.length };
}

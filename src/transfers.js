// Matching the two sides of a move between the household's own accounts, so it is counted once.
// Money leaving one account and arriving in another is not spending: both lines share a transfer_id.
import { randomUUID } from 'node:crypto';
import { tx } from './db.js';

export const DEFAULT_WINDOW_DAYS = 4;
export const WINDOWS = [4, 10, 30];
const DEFAULT_TRANSFER_CATEGORY = 'Between own accounts';

export class TransferError extends Error {}

const LEG_COLUMNS = (p) => `${p}.id AS ${p}_id, ${p}.booking_date AS ${p}_date, ${p}.description AS ${p}_description,
  ${p}.counterparty AS ${p}_counterparty, ${p}.category_id AS ${p}_category_id, ${p}.account_id AS ${p}_account_id,
  (SELECT name FROM categories WHERE id = ${p}.category_id) AS ${p}_category,
  (SELECT kind FROM categories WHERE id = ${p}.category_id) AS ${p}_category_kind,
  (SELECT name FROM accounts WHERE id = ${p}.account_id) AS ${p}_account`;

// Every pair of lines that could be the two sides of one transfer: same amount, opposite direction,
// different accounts, a few days apart, and neither already matched. `unique` is true when neither
// line has any other possible partner, which is what makes a pair safe to confirm in one go.
//
// Only payments you have already put in a "money move" category such as Between own accounts are considered:
// the incoming line must be in one, and the outgoing line in one too, or in an expense category such as savings.
// `month` ('YYYY-MM') limits the list to pairs where either side was booked in that month.
export async function suggestTransfers(pool, householdId, { days = DEFAULT_WINDOW_DAYS, month = null } = {}) {
  const window = WINDOWS.includes(Number(days)) ? Number(days) : DEFAULT_WINDOW_DAYS;
  const { rows } = await pool.query(
    `SELECT ${LEG_COLUMNS('o')}, ${LEG_COLUMNS('i')}, o.amount AS out_amount, o.currency,
            abs(i.booking_date - o.booking_date) AS days_apart
       FROM bank_transactions o
       JOIN bank_transactions i
         ON i.household_id = o.household_id AND i.currency = o.currency AND i.amount = -o.amount
        AND i.account_id <> o.account_id AND abs(i.booking_date - o.booking_date) <= $2
       JOIN categories ic ON ic.id = i.category_id AND ic.household_id = i.household_id AND ic.kind = 'transfer'
       JOIN categories oc ON oc.id = o.category_id AND oc.household_id = o.household_id AND oc.kind IN ('transfer', 'expense')
      WHERE o.household_id = $1 AND o.amount < 0 AND o.transfer_id IS NULL AND i.transfer_id IS NULL
        AND ($3::date IS NULL OR (o.booking_date >= $3::date AND o.booking_date < $3::date + interval '1 month')
                              OR (i.booking_date >= $3::date AND i.booking_date < $3::date + interval '1 month'))
      ORDER BY o.booking_date DESC, o.id DESC, days_apart, i.id`,
    [householdId, window, month ? `${month}-01` : null],
  );
  const perOut = new Map();
  const perIn = new Map();
  for (const r of rows) {
    perOut.set(r.o_id, (perOut.get(r.o_id) ?? 0) + 1);
    perIn.set(r.i_id, (perIn.get(r.i_id) ?? 0) + 1);
  }
  return rows.map((r) => ({ ...r, unique: perOut.get(r.o_id) === 1 && perIn.get(r.i_id) === 1 }));
}

export async function countObviousTransfers(pool, householdId) {
  return (await suggestTransfers(pool, householdId)).filter((p) => p.unique).length;
}

async function transferCategory(db, householdId) {
  const named = await db.query('SELECT id FROM categories WHERE household_id = $1 AND name = $2 AND NOT archived', [householdId, DEFAULT_TRANSFER_CATEGORY]);
  if (named.rows[0]) return named.rows[0].id;
  const any = await db.query("SELECT id FROM categories WHERE household_id = $1 AND kind = 'transfer' AND NOT archived ORDER BY sort LIMIT 1", [householdId]);
  return any.rows[0]?.id ?? null;
}

// Links two lines as one transfer. `categoryId` is how the money is treated: a "money move" category puts
// both lines in it, while an expense category (say, savings) goes on the outgoing line only and the
// incoming line is a plain move between accounts.
export async function matchTransfer(pool, householdId, { outId, inId, categoryId = null }) {
  return tx(pool, async (db) => {
    const { rows } = await db.query(
      'SELECT * FROM bank_transactions WHERE household_id = $1 AND id = ANY($2::bigint[]) FOR UPDATE',
      [householdId, [outId, inId].map((v) => (/^\d+$/.test(String(v)) ? String(v) : '0'))],
    );
    const out = rows.find((r) => String(r.id) === String(outId));
    const incoming = rows.find((r) => String(r.id) === String(inId));
    if (!out || !incoming || String(outId) === String(inId)) throw new TransferError('Those payments were not found.');
    if (out.transfer_id || incoming.transfer_id) throw new TransferError('One of those payments is already matched.');
    if (Number(out.amount) >= 0 || Number(incoming.amount) <= 0 || out.currency !== incoming.currency || Number(out.amount) !== -Number(incoming.amount)) {
      throw new TransferError('A transfer needs one payment out and one in, for the same amount.');
    }
    if (out.account_id === incoming.account_id) throw new TransferError('A transfer goes between two different accounts.');

    const moveId = await transferCategory(db, householdId);
    let outCategory = moveId;
    if (categoryId !== null && categoryId !== '') {
      const c = /^\d+$/.test(String(categoryId))
        ? (await db.query('SELECT id, kind FROM categories WHERE id = $1 AND household_id = $2 AND NOT archived', [categoryId, householdId])).rows[0]
        : null;
      if (!c) throw new TransferError('That category was not found.');
      outCategory = c.id;
    }
    const inCategory = outCategory !== moveId && (await db.query("SELECT kind FROM categories WHERE id = $1", [outCategory])).rows[0]?.kind === 'expense' ? moveId : outCategory;

    const transferId = randomUUID();
    await db.query("UPDATE bank_transactions SET transfer_id = $3, category_id = $4, categorised_by = 'manual' WHERE id = $1 AND household_id = $2", [out.id, householdId, transferId, outCategory]);
    await db.query("UPDATE bank_transactions SET transfer_id = $3, category_id = $4, categorised_by = 'manual' WHERE id = $1 AND household_id = $2", [incoming.id, householdId, transferId, inCategory]);
    return transferId;
  });
}

// Confirms every pair that has no other possible partner. Returns how many were matched.
export async function matchObviousTransfers(pool, householdId, { month = null } = {}) {
  let matched = 0;
  for (const pair of (await suggestTransfers(pool, householdId, { month })).filter((p) => p.unique)) {
    try {
      // Keep what you already chose for the outgoing side when it was an expense such as savings.
      const keep = pair.o_category_kind === 'expense' ? pair.o_category_id : null;
      await matchTransfer(pool, householdId, { outId: pair.o_id, inId: pair.i_id, categoryId: keep });
      matched += 1;
    } catch (err) {
      if (!(err instanceof TransferError)) throw err;
    }
  }
  return matched;
}

// Undoes a match: both lines go back to waiting for a category.
export async function unmatchTransfer(pool, householdId, transferId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(transferId))) return false;
  const res = await pool.query(
    'UPDATE bank_transactions SET transfer_id = NULL, category_id = NULL, categorised_by = NULL WHERE household_id = $1 AND transfer_id = $2',
    [householdId, transferId],
  );
  return res.rowCount > 0;
}

// The most recent matched transfers, one row each.
export async function listMatchedTransfers(pool, householdId, limit = 30, { month = null } = {}) {
  const { rows } = await pool.query(
    `SELECT o.transfer_id, o.booking_date AS out_date, i.booking_date AS in_date, -o.amount AS amount, o.currency,
            (SELECT name FROM accounts WHERE id = o.account_id) AS out_account,
            (SELECT name FROM accounts WHERE id = i.account_id) AS in_account,
            (SELECT name FROM categories WHERE id = o.category_id) AS category
       FROM bank_transactions o
       JOIN bank_transactions i ON i.household_id = o.household_id AND i.transfer_id = o.transfer_id AND i.amount > 0
      WHERE o.household_id = $1 AND o.amount < 0 AND o.transfer_id IS NOT NULL
        AND ($3::date IS NULL OR (o.booking_date >= $3::date AND o.booking_date < $3::date + interval '1 month')
                              OR (i.booking_date >= $3::date AND i.booking_date < $3::date + interval '1 month'))
      ORDER BY o.booking_date DESC, o.id DESC
      LIMIT $2`,
    [householdId, limit, month ? `${month}-01` : null],
  );
  return rows;
}

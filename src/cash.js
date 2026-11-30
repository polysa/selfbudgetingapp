// Payments typed in by hand: cash, and anything else that never shows up in a bank feed.
// They live in the same table as bank lines, on a "Cash and manual" account, so lists and the budget treat them alike.
import { parseAmount, todayIso } from './budget.js';

export class CashError extends Error {}

const CASH_ACCOUNT = 'Cash and manual';

export async function ensureCashAccount(pool, householdId) {
  const found = await pool.query("SELECT id FROM accounts WHERE household_id = $1 AND kind = 'cash' AND connection_id IS NULL ORDER BY created_at LIMIT 1", [householdId]);
  if (found.rows[0]) return found.rows[0].id;
  const { rows } = await pool.query(
    "INSERT INTO accounts (household_id, name, kind, currency) VALUES ($1, $2, 'cash', 'EUR') RETURNING id",
    [householdId, CASH_ACCOUNT],
  );
  return rows[0].id;
}

const realDate = (text) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
};

export async function addCashEntry(pool, householdId, userId, { direction, amount, date, categoryId, note }, now = new Date()) {
  const value = parseAmount(amount);
  if (value === null || value <= 0) throw new CashError('Enter an amount greater than zero, like 12.50.');
  const day = String(date ?? '').trim() || todayIso(now);
  if (!realDate(day)) throw new CashError('Enter the date as day, month and year.');
  const latest = new Date(now.getTime() + 7 * 86_400_000).toISOString().slice(0, 10);
  if (day > latest || day < '2000-01-01') throw new CashError('That date looks wrong.');
  if (direction !== 'out' && direction !== 'in') throw new CashError('Choose money out or money in.');
  if (!/^\d+$/.test(String(categoryId ?? ''))) throw new CashError('Choose a category.');
  const category = (await pool.query('SELECT id FROM categories WHERE id = $1 AND household_id = $2 AND NOT archived', [categoryId, householdId])).rows[0];
  if (!category) throw new CashError('Choose a category.');
  const text = String(note ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);

  const accountId = await ensureCashAccount(pool, householdId);
  const { rows } = await pool.query(
    `INSERT INTO bank_transactions
       (household_id, account_id, external_id, booking_date, amount, currency, description, counterparty, raw,
        category_id, categorised_by, source, entered_by)
     VALUES ($1, $2, 'manual:' || gen_random_uuid(), $3::date, $4, 'EUR', $5, '', '{"manual":true}', $6, 'manual', 'manual', $7)
     RETURNING id`,
    [householdId, accountId, day, direction === 'out' ? -value : value, text, category.id, userId],
  );
  return rows[0].id;
}

export async function listCashEntries(pool, householdId, limit = 20) {
  const { rows } = await pool.query(
    `SELECT t.id, t.booking_date, t.amount, t.description, c.name AS category, u.name AS who
       FROM bank_transactions t
       LEFT JOIN categories c ON c.id = t.category_id
       LEFT JOIN users u ON u.id = t.entered_by
      WHERE t.household_id = $1 AND t.source = 'manual'
      ORDER BY t.booking_date DESC, t.id DESC
      LIMIT $2`,
    [householdId, limit],
  );
  return rows;
}

// Only hand-typed lines can be removed; bank lines are never deleted from here.
export async function deleteCashEntry(pool, householdId, id) {
  if (!/^\d+$/.test(String(id))) return false;
  const res = await pool.query("DELETE FROM bank_transactions WHERE id = $1 AND household_id = $2 AND source = 'manual'", [id, householdId]);
  return res.rowCount === 1;
}

// Categories and auto-categorise rules. Every function is limited to one household.

// The starting list, taken from the household budget sheet. kind: expense | income | transfer | ignore.
// "ignore" lines never count in the household budget (business costs, the Terrea koutes, and so on).
export const DEFAULT_CATEGORIES = [
  ['Income', 'Salary', 'income'],
  ['Income', 'Studio income', 'income'],
  ['Income', 'Other income', 'income'],
  ['Fixed', 'Kia loan', 'expense'],
  ['Fixed', 'Koinoxrista', 'expense'],
  ['Fixed', 'Lolitakia', 'expense'],
  ['Fixed', 'Lavinia swim lessons', 'expense'],
  ['Fixed', 'Phone and internet', 'expense'],
  ['Fixed', 'Subscriptions', 'expense'],
  ['Insurance', 'Insurance and pension', 'expense'],
  ['Savings', 'Savings and ETF', 'expense'],
  ['Bills', 'Electricity', 'expense'],
  ['Bills', 'Water', 'expense'],
  ['Bills', 'Waste and municipality', 'expense'],
  ['Everyday', 'Groceries', 'expense'],
  ['Everyday', 'Fuel', 'expense'],
  ['Everyday', 'Eating out', 'expense'],
  ['Everyday', 'Kids', 'expense'],
  ['Everyday', 'Health', 'expense'],
  ['Everyday', 'Home and repairs', 'expense'],
  ['Everyday', 'Car', 'expense'],
  ['Everyday', 'Gifts and events', 'expense'],
  ['Everyday', 'Travel', 'expense'],
  ['Everyday', 'Clothes and beauty', 'expense'],
  ['Everyday', 'Other', 'expense'],
  ['Money moves', 'Between own accounts', 'transfer'],
  ['Money moves', 'Credit card payment', 'transfer'],
  ['Not household', 'Business and other households', 'ignore'],
];

export const KINDS = ['expense', 'income', 'transfer', 'ignore'];
const MIN_PATTERN = 3;
const MAX_PATTERN = 80;

// Creates the starting list the first time a household needs it.
export async function ensureCategories(pool, householdId) {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM categories WHERE household_id = $1', [householdId]);
  if (rows[0].n > 0) return;
  for (const [i, [grp, name, kind]] of DEFAULT_CATEGORIES.entries()) {
    await pool.query(
      `INSERT INTO categories (household_id, grp, name, kind, sort) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (household_id, name) DO NOTHING`,
      [householdId, grp, name, kind, i],
    );
  }
}

export async function listCategories(pool, householdId, { includeArchived = false } = {}) {
  const { rows } = await pool.query(
    `SELECT c.*, (SELECT count(*)::int FROM bank_transactions t WHERE t.category_id = c.id AND t.household_id = c.household_id) AS uses
       FROM categories c
      WHERE c.household_id = $1 ${includeArchived ? '' : 'AND NOT c.archived'}
      ORDER BY c.sort, c.id`,
    [householdId],
  );
  return rows;
}

export async function addCategory(pool, householdId, { name, grp, kind }) {
  const cleanName = String(name ?? '').trim().replace(/\s+/g, ' ');
  const cleanGroup = String(grp ?? '').trim().replace(/\s+/g, ' ');
  if (!cleanName || cleanName.length > 40) throw new CategoryError('Give the category a name of up to 40 characters.');
  if (!cleanGroup || cleanGroup.length > 40) throw new CategoryError('Give the heading a name of up to 40 characters.');
  if (!KINDS.includes(kind)) throw new CategoryError('Pick what kind of category this is.');
  const { rows } = await pool.query('SELECT coalesce(max(sort), 0) + 1 AS next FROM categories WHERE household_id = $1', [householdId]);
  try {
    await pool.query('INSERT INTO categories (household_id, grp, name, kind, sort) VALUES ($1, $2, $3, $4, $5)', [
      householdId,
      cleanGroup,
      cleanName,
      kind,
      rows[0].next,
    ]);
  } catch (err) {
    if (err.code === '23505') throw new CategoryError('There is already a category with that name.');
    throw err;
  }
}

export class CategoryError extends Error {}

// What to match on for "do the same for payments like this one".
export function suggestPattern(tx) {
  const counterparty = normalisePattern(tx.counterparty ?? '');
  if (counterparty.length >= MIN_PATTERN) return counterparty;
  const description = String(tx.description ?? '');
  // Bank direct debits and credits ("Debit-Sepa Dd Erb Asfalistiki Limited Bill 9140... Ref DNF...") carry a
  // payee name followed by bill and reference numbers: keep just the name.
  const sepa = /^\s*(?:debit|credit)[-\s]*sepa\s+(?:dd|ct|sct|sdd)?\s*(.*)$/i.exec(description);
  if (sepa) {
    const stop = new Set(['bill', 'ref', 'p.n.', 'invoice', 'inv']);
    const words = [];
    for (const word of sepa[1].split(/\s+/)) {
      if (!word || /\d/.test(word) || stop.has(word.toLowerCase())) break;
      words.push(word);
      if (words.length === 5) break;
    }
    const name = normalisePattern(words.join(' '));
    if (name.length >= MIN_PATTERN) return name;
  }
  // No counterparty: use the start of the description without reference numbers.
  return normalisePattern(String(tx.description ?? '').replace(/[0-9#*/\\]+/g, ' ')).slice(0, 30).trim();
}

export function normalisePattern(text) {
  return String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, MAX_PATTERN);
}

// Fills in the category of every still-uncategorised line that matches a rule.
// Longer (more specific) patterns go first, so they win over short ones.
export async function applyRules(pool, householdId) {
  const { rows: rules } = await pool.query(
    'SELECT pattern, category_id FROM category_rules WHERE household_id = $1 ORDER BY length(pattern) DESC, id',
    [householdId],
  );
  let changed = 0;
  for (const rule of rules) {
    const res = await pool.query(
      `UPDATE bank_transactions
          SET category_id = $3, categorised_by = 'rule'
        WHERE household_id = $1 AND category_id IS NULL
          AND position($2 in lower(counterparty || ' ' || description)) > 0`,
      [householdId, rule.pattern, rule.category_id],
    );
    changed += res.rowCount;
  }
  return changed;
}

// Starts a month over: removes the category (and any transfer match) from the bank lines booked in that month.
// Hand-entered cash lines are left alone. Returns how many lines were reset.
export async function resetMonth(pool, householdId, month) {
  const start = `${month}-01`;
  const range = `household_id = $1 AND source = 'bank' AND booking_date >= $2::date AND booking_date < ($2::date + interval '1 month')`;
  await pool.query(
    `UPDATE bank_transactions SET transfer_id = NULL
      WHERE household_id = $1 AND transfer_id IN (SELECT transfer_id FROM bank_transactions WHERE ${range} AND transfer_id IS NOT NULL)`,
    [householdId, start],
  );
  const res = await pool.query(`UPDATE bank_transactions SET category_id = NULL, categorised_by = NULL WHERE ${range}`, [householdId, start]);
  return res.rowCount;
}

async function ownCategory(pool, householdId, categoryId) {
  if (!/^\d+$/.test(String(categoryId))) return null;
  const { rows } = await pool.query('SELECT id FROM categories WHERE id = $1 AND household_id = $2', [categoryId, householdId]);
  return rows[0] ?? null;
}

// Sets (or, with an empty category, clears) one line's category. Returns the line, or null if it is not yours.
// With makeRule, payments like this one are categorised the same way from now on, and the ones already
// waiting are filled in now. Returns how many other lines that touched.
export async function categoriseTransaction(pool, householdId, { txId, categoryId, makeRule = false, rulePattern = null, userId = null }) {
  if (!/^\d+$/.test(String(txId))) return null;
  const { rows } = await pool.query('SELECT * FROM bank_transactions WHERE id = $1 AND household_id = $2', [txId, householdId]);
  const line = rows[0];
  if (!line) return null;

  if (categoryId === '' || categoryId == null) {
    await pool.query("UPDATE bank_transactions SET category_id = NULL, categorised_by = NULL WHERE id = $1 AND household_id = $2", [txId, householdId]);
    return { line, others: 0 };
  }
  const category = await ownCategory(pool, householdId, categoryId);
  if (!category) return null;

  await pool.query(
    "UPDATE bank_transactions SET category_id = $3, categorised_by = 'manual' WHERE id = $1 AND household_id = $2",
    [txId, householdId, category.id],
  );
  let others = 0;
  let ruleRefused = false;
  if (makeRule) {
    // You may edit the words to match on, but they must actually appear in this payment.
    const typed = rulePattern == null ? '' : normalisePattern(rulePattern);
    const pattern = typed || suggestPattern(line);
    const text = `${line.counterparty ?? ''} ${line.description ?? ''}`.toLowerCase().replace(/\s+/g, ' ');
    if (pattern.length >= MIN_PATTERN && !text.includes(pattern)) ruleRefused = true;
    else if (pattern.length >= MIN_PATTERN) {
      await pool.query(
        `INSERT INTO category_rules (household_id, pattern, category_id, created_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (household_id, pattern) DO UPDATE SET category_id = EXCLUDED.category_id`,
        [householdId, pattern, category.id, userId],
      );
      others = await applyRules(pool, householdId);
    }
  }
  return { line, others, ruleRefused };
}

export async function listRules(pool, householdId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.pattern, c.name AS category,
            (SELECT count(*)::int FROM bank_transactions t
              WHERE t.household_id = r.household_id AND position(r.pattern in lower(t.counterparty || ' ' || t.description)) > 0) AS matches
       FROM category_rules r JOIN categories c ON c.id = r.category_id
      WHERE r.household_id = $1
      ORDER BY c.sort, r.pattern`,
    [householdId],
  );
  return rows;
}

export async function deleteRule(pool, householdId, ruleId) {
  if (!/^\d+$/.test(String(ruleId))) return false;
  const res = await pool.query('DELETE FROM category_rules WHERE id = $1 AND household_id = $2', [ruleId, householdId]);
  return res.rowCount === 1;
}

// What a rule on these words would touch: how many payments contain them, how many of those are still waiting,
// and a few examples, so you can check the words before saving.
export async function previewPattern(pool, householdId, text) {
  const pattern = normalisePattern(text);
  if (pattern.length < MIN_PATTERN) return null;
  const { rows } = await pool.query(
    `SELECT booking_date, amount, currency, counterparty, description, category_id IS NULL AS waiting
       FROM bank_transactions
      WHERE household_id = $1 AND position($2 in lower(counterparty || ' ' || description)) > 0
      ORDER BY booking_date DESC, id DESC`,
    [householdId, pattern],
  );
  return { pattern, total: rows.length, waiting: rows.filter((r) => r.waiting).length, samples: rows.slice(0, 6) };
}

// Saves a rule typed in by hand and fills in the payments already waiting that match it. Returns how many.
export async function addRule(pool, householdId, { pattern, categoryId, userId = null }) {
  const words = normalisePattern(pattern);
  if (words.length < MIN_PATTERN) throw new CategoryError(`Type at least ${MIN_PATTERN} letters to match on.`);
  const category = await ownCategory(pool, householdId, categoryId);
  if (!category) throw new CategoryError('Choose a category.');
  await pool.query(
    `INSERT INTO category_rules (household_id, pattern, category_id, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (household_id, pattern) DO UPDATE SET category_id = EXCLUDED.category_id`,
    [householdId, words, category.id, userId],
  );
  return applyRules(pool, householdId);
}

// For an income category: payments booked on or after this day of the month count toward the next month
// (day = null or '' turns it off). Returns false if the category is not an income category of this household.
export async function setShiftDay(pool, householdId, categoryId, day) {
  if (!/^\d+$/.test(String(categoryId))) return false;
  const text = String(day ?? '').trim();
  let value = null;
  if (text !== '') {
    if (!/^\d{1,2}$/.test(text) || Number(text) < 2 || Number(text) > 31) throw new CategoryError('Use a day of the month from 2 to 31, or leave it empty.');
    value = Number(text);
  }
  const res = await pool.query("UPDATE categories SET shift_day = $3 WHERE id = $1 AND household_id = $2 AND kind = 'income'", [categoryId, householdId, value]);
  return res.rowCount > 0;
}

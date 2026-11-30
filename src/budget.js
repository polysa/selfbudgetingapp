// The monthly plan and how the month is going. Money moves between own accounts and "not household"
// lines are left out; everything else counts once, on the day it happened.

export class BudgetError extends Error {}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const AMOUNT = /^\d{1,7}([.,]\d{1,2})?$/;

// 'YYYY-MM' for today in Cyprus (the server may run on another clock).
export function currentMonth(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Nicosia', year: 'numeric', month: '2-digit' })
    .format(now)
    .slice(0, 7);
}

export const todayIso = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Nicosia' }).format(now);

export const validMonth = (value) => (MONTH.test(String(value ?? '')) ? String(value) : null);

export function shiftMonth(month, by) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function parseAmount(text) {
  const t = String(text ?? '').trim();
  if (!AMOUNT.test(t)) return null;
  return Number(t.replace(',', '.'));
}

const round2 = (n) => Math.round(n * 100) / 100;

// The planned amount of every category in effect for a month: { categoryId: amount }.
export async function planFor(pool, householdId, month) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (category_id) category_id, amount
       FROM budget_amounts
      WHERE household_id = $1 AND from_month <= $2::date
      ORDER BY category_id, from_month DESC`,
    [householdId, `${month}-01`],
  );
  return new Map(rows.map((r) => [String(r.category_id), Number(r.amount)]));
}

// The month a payment counts in: its booking month, or the next one for a category with a shift day
// (a salary paid on or after that day funds the following month).
const budgetMonth = (t, c) =>
  `(date_trunc('month', ${t}.booking_date)::date + CASE WHEN ${c}.shift_day IS NOT NULL AND extract(day FROM ${t}.booking_date) >= ${c}.shift_day THEN interval '1 month' ELSE interval '0' END)::date`;

// Everything the month page shows.
export async function monthSummary(pool, householdId, month) {
  const start = `${month}-01`;
  const plan = await planFor(pool, householdId, month);
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.grp, c.kind, c.sort,
            coalesce(sum(CASE WHEN c.kind = 'income' THEN t.amount ELSE -t.amount END), 0) AS actual,
            count(t.id)::int AS lines
       FROM categories c
       LEFT JOIN bank_transactions t
         ON t.category_id = c.id AND t.household_id = c.household_id
        AND ${budgetMonth('t', 'c')} = $2::date
      WHERE c.household_id = $1
      GROUP BY c.id
      ORDER BY c.sort, c.id`,
    [householdId, start],
  );
  const items = rows.map((r) => ({
    id: String(r.id),
    name: r.name,
    grp: r.grp,
    kind: r.kind,
    actual: round2(Number(r.actual)),
    lines: r.lines,
    planned: plan.get(String(r.id)) ?? 0,
    hasPlan: plan.has(String(r.id)),
  }));

  const visible = (i) => i.hasPlan || i.lines > 0;
  const groupsOf = (kind) => {
    const groups = [];
    for (const i of items.filter((x) => x.kind === kind && visible(x))) {
      let g = groups.find((x) => x.name === i.grp);
      if (!g) groups.push((g = { name: i.grp, items: [], planned: 0, actual: 0 }));
      g.items.push(i);
      g.planned = round2(g.planned + i.planned);
      g.actual = round2(g.actual + i.actual);
    }
    return groups;
  };
  const income = items.filter((i) => i.kind === 'income');
  const expense = items.filter((i) => i.kind === 'expense');
  const sum = (list, key) => round2(list.reduce((a, i) => a + i[key], 0));
  const totals = {
    plannedIncome: sum(income, 'planned'),
    actualIncome: sum(income, 'actual'),
    plannedSpend: sum(expense, 'planned'),
    actualSpend: sum(expense, 'actual'),
  };
  // Spending in categories that have a plan, against spending in ones that do not: only the first is comparable with the plan.
  totals.actualPlanned = sum(expense.filter((i) => i.hasPlan), 'actual');
  totals.actualUnplanned = round2(totals.actualSpend - totals.actualPlanned);
  totals.plannedLeft = round2(totals.plannedIncome - totals.plannedSpend);
  totals.actualLeft = round2(totals.actualIncome - totals.actualSpend);

  const leftOut = items
    .filter((i) => (i.kind === 'transfer' || i.kind === 'ignore') && i.lines > 0)
    .map((i) => ({ name: i.name, kind: i.kind, lines: i.lines, net: round2(-i.actual) }));

  const waiting = (
    await pool.query(
      `SELECT count(*)::int AS n, coalesce(sum(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS out
         FROM bank_transactions
        WHERE household_id = $1 AND category_id IS NULL
          AND booking_date >= $2::date AND booking_date < ($2::date + interval '1 month')`,
      [householdId, start],
    )
  ).rows[0];

  return {
    month,
    income: groupsOf('income'),
    expense: groupsOf('expense'),
    totals,
    leftOut,
    waiting: { count: waiting.n, out: round2(Number(waiting.out)) },
    hasAnyPlan: plan.size > 0,
  };
}

// Income and spending for the `count` months ending at `month` (oldest first).
export async function monthTrend(pool, householdId, month, count = 6) {
  const { rows } = await pool.query(
    `SELECT to_char(m, 'YYYY-MM') AS month,
            coalesce(sum(CASE WHEN x.kind = 'income' THEN x.amount END), 0) AS income,
            coalesce(sum(CASE WHEN x.kind = 'expense' THEN -x.amount END), 0) AS spend
       FROM generate_series($2::date - (($3::int - 1) * interval '1 month'), $2::date, interval '1 month') m
       LEFT JOIN (
         SELECT t.amount, c.kind, ${budgetMonth('t', 'c')} AS bm
           FROM bank_transactions t JOIN categories c ON c.id = t.category_id AND c.household_id = t.household_id
          WHERE t.household_id = $1 AND c.kind IN ('income', 'expense')
       ) x ON x.bm = m::date
      GROUP BY m ORDER BY m`,
    [householdId, `${month}-01`, count],
  );
  return rows.map((r) => ({ month: r.month, income: round2(Number(r.income)), spend: round2(Number(r.spend)) }));
}

// Spending per day of the month, as an array indexed by day number (1..31).
export async function spendByDay(pool, householdId, month, onlyCategoryIds = null) {
  const { rows } = await pool.query(
    `SELECT extract(day FROM t.booking_date)::int AS d, sum(-t.amount) AS spend
       FROM bank_transactions t JOIN categories c ON c.id = t.category_id AND c.household_id = t.household_id
      WHERE t.household_id = $1 AND c.kind = 'expense'
        AND t.booking_date >= $2::date AND t.booking_date < ($2::date + interval '1 month')
        AND ($3::bigint[] IS NULL OR c.id = ANY($3::bigint[]))
      GROUP BY d`,
    [householdId, `${month}-01`, onlyCategoryIds],
  );
  const daily = [];
  for (const r of rows) daily[r.d] = round2(Number(r.spend));
  return daily;
}

// Plan editor data: every income and expense category with its plan in effect, last month's actual, and a suggestion.
export async function planEditor(pool, householdId, month) {
  const plan = await planFor(pool, householdId, month);
  const previous = await monthSummary(pool, householdId, shiftMonth(month, -1));
  const lastActual = new Map(previous.income.concat(previous.expense).flatMap((g) => g.items).map((i) => [i.id, i.actual]));
  const { rows } = await pool.query(
    "SELECT id, name, grp, kind FROM categories WHERE household_id = $1 AND kind IN ('income', 'expense') AND NOT archived ORDER BY sort, id",
    [householdId],
  );
  return rows.map((r) => {
    const id = String(r.id);
    const last = lastActual.get(id) ?? 0;
    return {
      id,
      name: r.name,
      grp: r.grp,
      kind: r.kind,
      planned: plan.has(id) ? plan.get(id) : null,
      lastActual: last,
      suggestion: last > 0 ? Math.round(last / 10) * 10 : null,
    };
  });
}

// Saves planned amounts from a month onward. `amounts` maps category id to the typed text; blanks are skipped.
export async function savePlan(pool, householdId, month, amounts) {
  if (!validMonth(month)) throw new BudgetError('Pick a month.');
  const current = await planFor(pool, householdId, month);
  const { rows } = await pool.query(
    "SELECT id FROM categories WHERE household_id = $1 AND kind IN ('income', 'expense')",
    [householdId],
  );
  const own = new Set(rows.map((r) => String(r.id)));
  let changed = 0;
  for (const [id, text] of Object.entries(amounts)) {
    if (!own.has(String(id))) continue;
    if (String(text ?? '').trim() === '') continue;
    const value = parseAmount(text);
    if (value === null) throw new BudgetError(`"${String(text).slice(0, 20)}" is not an amount. Use numbers like 300 or 43.99.`);
    if (value === (current.get(String(id)) ?? 0)) continue;
    await pool.query(
      `INSERT INTO budget_amounts (household_id, category_id, from_month, amount) VALUES ($1, $2, $3::date, $4)
       ON CONFLICT (household_id, category_id, from_month) DO UPDATE SET amount = EXCLUDED.amount`,
      [householdId, id, `${month}-01`, value],
    );
    changed += 1;
  }
  return changed;
}

// For the admin command: set amounts by category name. Returns the names that were not found.
export async function savePlanByName(pool, householdId, month, pairs) {
  const { rows } = await pool.query("SELECT id, name FROM categories WHERE household_id = $1 AND kind IN ('income', 'expense')", [householdId]);
  const byName = new Map(rows.map((r) => [r.name.toLowerCase(), String(r.id)]));
  const amounts = {};
  const missing = [];
  for (const pair of pairs) {
    const i = pair.lastIndexOf('=');
    const name = pair.slice(0, i).trim();
    const id = i > 0 ? byName.get(name.toLowerCase()) : null;
    if (!id) missing.push(pair);
    else amounts[id] = pair.slice(i + 1);
  }
  const changed = await savePlan(pool, householdId, month, amounts);
  return { changed, missing };
}

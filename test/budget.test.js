import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, Browser, signIn, startApp } from './helpers.js';
import { ensureCategories, resetMonth, setShiftDay } from '../src/categories.js';
import { currentMonth, monthSummary, monthTrend, parseAmount, planFor, savePlan, savePlanByName, shiftMonth } from '../src/budget.js';

let ctx;
let browser;
let hh;
let acct;

before(async () => { ctx = await startApp(); });
after(async () => { await ctx.close(); });

let seq = 0;
async function addTx(householdId, accountId, { date = '2026-11-10', amount, counterparty = '', category = null }) {
  seq += 1;
  const catId = category ? (await ctx.pool.query('SELECT id FROM categories WHERE household_id = $1 AND name = $2', [householdId, category])).rows[0].id : null;
  const { rows } = await ctx.pool.query(
    `INSERT INTO bank_transactions (household_id, account_id, external_id, booking_date, amount, currency, description, counterparty, raw, category_id, categorised_by)
     VALUES ($1, $2, $3, $4, $5, 'EUR', '', $6, '{}', $7, $8) RETURNING id`,
    [householdId, accountId, `b-${seq}`, date, amount, counterparty, catId, catId ? 'manual' : null],
  );
  return rows[0].id;
}
const cat = async (householdId, name) => String((await ctx.pool.query('SELECT id FROM categories WHERE household_id = $1 AND name = $2', [householdId, name])).rows[0].id);

beforeEach(async () => {
  await ctx.pool.query('TRUNCATE sessions, audit_log, budget_amounts, bank_transactions, accounts, category_rules, categories, users, households CASCADE');
  const owner = await addUser(ctx.pool, { email: 'owner@example.com', household: 'Antoniou', name: 'Polys', role: 'owner' });
  hh = (await ctx.pool.query('SELECT household_id FROM users LIMIT 1')).rows[0].household_id;
  await ensureCategories(ctx.pool, hh);
  acct = (await ctx.pool.query("INSERT INTO accounts (household_id, name, kind, identification_hash) VALUES ($1, 'Current', 'personal', 'h1') RETURNING id", [hh])).rows[0].id;
  browser = new Browser(ctx.app);
  await signIn(browser, owner);
});

test('helpers: months in Cyprus time, shifting, amounts', () => {
  assert.equal(currentMonth(new Date('2026-11-30T22:30:00Z')), '2026-12', 'half past midnight in Cyprus is already December');
  assert.equal(currentMonth(new Date('2026-12-15T12:00:00Z')), '2026-12');
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  assert.equal(parseAmount('43,99'), 43.99);
  assert.equal(parseAmount(' 300 '), 300);
  for (const bad of ['', 'abc', '-5', '1.234', '1e3', '12345678']) assert.equal(parseAmount(bad), null, bad);
});

test('signed-out visitors are sent to the login page', async () => {
  const b = new Browser(ctx.app);
  for (const url of ['/budget', '/budget/plan', '/cash']) assert.equal((await b.get(url)).headers.location, '/login');
});

test('the month shows planned against actual, and leaves out transfers and not-household lines', async () => {
  await savePlanByName(ctx.pool, hh, '2026-11', ['Salary=3514.69', 'Groceries=400', 'Kia loan=300']);
  await addTx(hh, acct, { amount: 3514.69, category: 'Salary' });
  await addTx(hh, acct, { amount: -120.5, category: 'Groceries' });
  await addTx(hh, acct, { amount: -79.5, category: 'Groceries' });
  await addTx(hh, acct, { amount: -300, category: 'Kia loan' });
  await addTx(hh, acct, { amount: -10.0, category: 'Fuel' });
  await addTx(hh, acct, { amount: -100, category: 'Between own accounts' });
  await addTx(hh, acct, { amount: -218, category: 'Business and other households' });
  await addTx(hh, acct, { amount: -35, counterparty: 'Unknown shop' });
  await addTx(hh, acct, { amount: -999, date: '2026-12-02', category: 'Groceries' }); // another month

  const s = await monthSummary(ctx.pool, hh, '2026-11');
  assert.equal(s.totals.actualIncome, 3514.69);
  assert.equal(s.totals.plannedIncome, 3514.69);
  assert.equal(s.totals.actualSpend, 510);
  assert.equal(s.totals.plannedSpend, 700);
  assert.equal(s.totals.actualLeft, 3004.69);
  assert.deepEqual(s.waiting, { count: 1, out: 35 });
  assert.equal(s.totals.actualPlanned, 500, 'Kia loan and Groceries have a plan; Fuel does not');
  assert.equal(s.totals.actualUnplanned, 10);
  const groceries = s.expense.flatMap((g) => g.items).find((i) => i.name === 'Groceries');
  assert.deepEqual([groceries.actual, groceries.planned, groceries.lines], [200, 400, 2]);
  assert.deepEqual(s.leftOut.map((o) => o.name).sort(), ['Between own accounts', 'Business and other households']);
  assert.ok(!s.expense.flatMap((g) => g.items).some((i) => i.name === 'Travel'), 'empty, unplanned categories are hidden');

  const page = await browser.get('/budget?month=2026-11');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /November 2026/);
  assert.match(page.body, /1 payment from this month \(35\.00 out\) not categorised yet/);
  assert.match(page.body, /class="bar/);
  assert.match(page.body, /class="donut"/);
  assert.match(page.body, /<svg class="ring/);
  assert.doesNotMatch(page.body, /style=|<script(?! src)/, 'no inline styles or scripts (the CSP forbids them)');
  const dec = await monthSummary(ctx.pool, hh, '2026-12');
  assert.equal(dec.totals.actualSpend, 999);
  assert.equal(dec.totals.plannedSpend, 700, 'the plan carries on into later months');
});

test('a refund reduces what was spent, and going over the plan is flagged', async () => {
  await savePlanByName(ctx.pool, hh, '2026-11', ['Eating out=100']);
  await addTx(hh, acct, { amount: -130, category: 'Eating out' });
  await addTx(hh, acct, { amount: 20, category: 'Eating out' });
  let s = await monthSummary(ctx.pool, hh, '2026-11');
  assert.equal(s.expense.flatMap((g) => g.items).find((i) => i.name === 'Eating out').actual, 110);
  const page = await browser.get('/budget?month=2026-11');
  assert.match(page.body, /class="bar over"/);
  assert.match(page.body, /10\.00 over/);
  s = await monthSummary(ctx.pool, hh, '2026-11');
  assert.equal(s.totals.actualLeft, -110);
});

test('a planned amount holds from its month onward until a later one replaces it', async () => {
  await savePlan(ctx.pool, hh, '2026-09', { [await cat(hh, 'Lolitakia')]: '340' });
  await savePlan(ctx.pool, hh, '2027-08', { [await cat(hh, 'Lolitakia')]: '0' });
  await savePlan(ctx.pool, hh, '2027-09', { [await cat(hh, 'Lolitakia')]: '340' });
  const id = await cat(hh, 'Lolitakia');
  assert.equal((await planFor(ctx.pool, hh, '2026-08')).has(id), false);
  assert.equal((await planFor(ctx.pool, hh, '2026-10')).get(id), 340);
  assert.equal((await planFor(ctx.pool, hh, '2027-08')).get(id), 0);
  assert.equal((await planFor(ctx.pool, hh, '2027-10')).get(id), 340);
  assert.equal(await savePlan(ctx.pool, hh, '2027-10', { [id]: '340' }), 0, 'saving the same amount changes nothing');
  assert.equal(await savePlan(ctx.pool, hh, '2027-10', { [id]: '' }), 0, 'a blank box is skipped');
});

test('the plan form saves amounts for the owner only, and explains a bad amount', async () => {
  const page = await browser.get('/budget/plan?month=2026-12');
  assert.equal(page.statusCode, 200);
  const kia = await cat(hh, 'Kia loan');
  const food = await cat(hh, 'Groceries');
  const res = await browser.post('/budget/plan', { _csrf: browser.csrf(page), month: '2026-12', [`a_${kia}`]: '300', [`a_${food}`]: '43,99' });
  assert.equal(res.headers.location, '/budget/plan?month=2026-12&saved=2');
  assert.equal((await planFor(ctx.pool, hh, '2026-12')).get(food), 43.99);
  assert.match((await browser.get(res.headers.location)).body, /Saved 2 amounts/);

  const bad = await browser.post('/budget/plan', { _csrf: browser.csrf(page), month: '2026-12', [`a_${kia}`]: 'lots' });
  assert.equal(bad.statusCode, 422);
  assert.match(bad.body, /is not an amount/);
  assert.equal((await browser.post('/budget/plan', { month: '2026-12', [`a_${kia}`]: '1' })).statusCode, 403, 'needs the page token');

  await addUser(ctx.pool, { email: 'ariana@example.com', household: 'Antoniou', name: 'Ariana', role: 'member' });
  const mb = new Browser(ctx.app);
  await signIn(mb, { email: 'ariana@example.com', password: 'correct horse battery' });
  assert.equal((await mb.get('/budget/plan')).statusCode, 403);
  assert.equal((await mb.get('/budget?month=2026-12')).statusCode, 200, 'members can read the budget');
});

test("the plan form can fill empty amounts from last month's actuals", async () => {
  await addTx(hh, acct, { date: '2026-11-12', amount: -246, category: 'Groceries' });
  const plain = await browser.get('/budget/plan?month=2026-12');
  assert.match(plain.body, /last month 246\.00/);
  assert.doesNotMatch(plain.body, /value="250"/);
  const suggested = await browser.get('/budget/plan?month=2026-12&suggest=1');
  assert.match(suggested.body, /value="250"/, 'rounded to the nearest 10');
});

test('cash entries count in the budget, can be deleted, and bank lines cannot be deleted here', async () => {
  const page = await browser.get('/cash');
  assert.equal(page.statusCode, 200);
  const groceries = await cat(hh, 'Groceries');
  const res = await browser.post('/cash', { _csrf: browser.csrf(page), amount: '12,50', category_id: groceries, date: '2026-11-15', note: 'Kiosk <b>', direction: 'out' });
  assert.equal(res.headers.location, '/cash?added=1');
  await browser.post('/cash', { _csrf: browser.csrf(page), amount: '5', category_id: groceries, date: '2026-11-16', direction: 'in' });

  const accounts = (await ctx.pool.query("SELECT name, kind FROM accounts WHERE kind = 'cash'")).rows;
  assert.deepEqual(accounts, [{ name: 'Cash and manual', kind: 'cash' }], 'one cash account is created once');
  const s = await monthSummary(ctx.pool, hh, '2026-11');
  assert.equal(s.expense.flatMap((g) => g.items).find((i) => i.name === 'Groceries').actual, 7.5);

  const list = await browser.get('/cash');
  assert.match(list.body, /Kiosk &lt;b&gt;/, 'notes are escaped');
  assert.doesNotMatch(list.body, /Kiosk <b>/);
  const id = (await ctx.pool.query("SELECT id FROM bank_transactions WHERE description = 'Kiosk <b>'")).rows[0].id;
  assert.equal((await browser.post(`/cash/${id}/delete`, { _csrf: browser.csrf(list) })).headers.location, '/cash');
  assert.equal((await ctx.pool.query("SELECT count(*)::int n FROM bank_transactions WHERE source = 'manual'")).rows[0].n, 1);

  const bankLine = await addTx(hh, acct, { amount: -9, category: 'Fuel' });
  assert.equal((await browser.post(`/cash/${bankLine}/delete`, { _csrf: browser.csrf(list) })).statusCode, 404);
  assert.equal((await ctx.pool.query('SELECT count(*)::int n FROM bank_transactions WHERE id = $1', [bankLine])).rows[0].n, 1);
});

test('cash entries are checked, and need your own category and the page token', async () => {
  const page = await browser.get('/cash');
  const csrf = browser.csrf(page);
  const groceries = await cat(hh, 'Groceries');
  const base = { _csrf: csrf, amount: '10', category_id: groceries, date: '2026-11-15', direction: 'out' };
  for (const [bad, expected] of [
    [{ amount: '0' }, /greater than zero/],
    [{ amount: 'x' }, /greater than zero/],
    [{ date: '2026-02-31' }, /date/],
    [{ date: '2999-01-01' }, /date looks wrong/],
    [{ direction: 'sideways' }, /money out or money in/],
    [{ category_id: '' }, /Choose a category/],
    [{ category_id: '999999' }, /Choose a category/],
  ]) {
    const res = await browser.post('/cash', { ...base, ...bad });
    assert.equal(res.statusCode, 422, JSON.stringify(bad));
    assert.match(res.body, expected);
  }
  assert.equal((await browser.post('/cash', { ...base, _csrf: 'nope' })).statusCode, 403);

  await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  await ensureCategories(ctx.pool, otherHh);
  const foreign = await cat(otherHh, 'Groceries');
  const res = await browser.post('/cash', { ...base, category_id: foreign });
  assert.equal(res.statusCode, 422, "someone else's category is refused");
  assert.equal((await ctx.pool.query("SELECT count(*)::int n FROM bank_transactions WHERE source = 'manual'")).rows[0].n, 0);
});

test('the budget never mixes households', async () => {
  await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  await ensureCategories(ctx.pool, otherHh);
  const theirs = (await ctx.pool.query("INSERT INTO accounts (household_id, name, kind, identification_hash) VALUES ($1, 'Theirs', 'personal', 'h2') RETURNING id", [otherHh])).rows[0].id;
  await addTx(otherHh, theirs, { amount: -777, category: 'Groceries' });
  await savePlanByName(ctx.pool, otherHh, '2026-11', ['Groceries=1234']);
  const mine = await monthSummary(ctx.pool, hh, '2026-11');
  assert.equal(mine.totals.actualSpend, 0);
  assert.equal(mine.totals.plannedSpend, 0);
  assert.doesNotMatch((await browser.get('/budget?month=2026-11')).body, /777|1,234/);
});

test('the set-budget command saves by name and reports names it does not know', async () => {
  const { changed, missing } = await savePlanByName(ctx.pool, hh, '2026-12', ['kia loan=300', 'Salary=3514.69', 'No such thing=5', 'Water=abc'.replace('abc', '30')]);
  assert.equal(changed, 3);
  assert.deepEqual(missing, ['No such thing=5']);
  await assert.rejects(savePlanByName(ctx.pool, hh, '2026-12', ['Water=lots']), /not an amount/);
  await assert.rejects(savePlanByName(ctx.pool, hh, 'December', ['Water=30']), /Pick a month/);
});

test('the transactions list can be limited to one category', async () => {
  await addTx(hh, acct, { amount: -10, counterparty: 'Fuel Stop', category: 'Fuel' });
  await addTx(hh, acct, { amount: -20, counterparty: 'Lidl Mart', category: 'Groceries' });
  const fuel = await cat(hh, 'Fuel');
  const res = await browser.get(`/transactions?show=all&category=${fuel}`);
  assert.match(res.body, /Fuel Stop/);
  assert.doesNotMatch(res.body, /Lidl Mart/);
  assert.match(res.body, /Category: <strong>Fuel<\/strong>/);
  assert.equal((await browser.get('/transactions?show=all&category=abc')).statusCode, 200);
});

test('resetting a month clears bank categories and transfer matches there, and nothing else', async () => {
  const a = await addTx(hh, acct, { date: '2026-11-10', amount: -50, category: 'Groceries' });
  const b = await addTx(hh, acct, { date: '2026-11-11', amount: -20, category: 'Fuel' });
  const dec = await addTx(hh, acct, { date: '2026-12-02', amount: -30, category: 'Groceries' });
  await ctx.pool.query("UPDATE bank_transactions SET transfer_id = gen_random_uuid() WHERE id = ANY($1)", [[a, b]]);
  const page = await browser.get('/cash');
  await browser.post('/cash', { _csrf: browser.csrf(page), amount: '5', category_id: await cat(hh, 'Fuel'), date: '2026-11-12', direction: 'out' });
  await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  await ensureCategories(ctx.pool, otherHh);
  const theirs = (await ctx.pool.query("INSERT INTO accounts (household_id, name, kind, identification_hash) VALUES ($1, 'T', 'personal', 'h9') RETURNING id", [otherHh])).rows[0].id;
  const other = await addTx(otherHh, theirs, { date: '2026-11-10', amount: -9, category: 'Groceries' });

  assert.equal(await resetMonth(ctx.pool, hh, '2026-11'), 2);
  const row = async (id) => (await ctx.pool.query('SELECT category_id, transfer_id FROM bank_transactions WHERE id = $1', [id])).rows[0];
  assert.deepEqual(await row(a), { category_id: null, transfer_id: null });
  assert.equal((await row(b)).category_id, null);
  assert.notEqual((await row(dec)).category_id, null, 'other months are untouched');
  assert.notEqual((await row(other)).category_id, null, 'other households are untouched');
  assert.equal((await ctx.pool.query("SELECT count(*)::int n FROM bank_transactions WHERE source = 'manual' AND category_id IS NOT NULL")).rows[0].n, 1, 'hand-entered cash is kept');
});

test('a salary paid at the end of the month counts toward the next month', async () => {
  const salary = await cat(hh, 'Salary');
  await addTx(hh, acct, { date: '2026-11-30', amount: 3514.69, category: 'Salary' });
  await addTx(hh, acct, { date: '2026-11-03', amount: 100, category: 'Salary' });
  await addTx(hh, acct, { date: '2026-12-29', amount: 3514.69, category: 'Salary' });
  assert.equal((await monthSummary(ctx.pool, hh, '2026-12')).totals.actualIncome, 3514.69, 'before a day is set, each payment counts where it was booked');
  assert.equal((await monthSummary(ctx.pool, hh, '2026-11')).totals.actualIncome, 3614.69);

  const page = await browser.get('/categories');
  assert.match(page.body, /Income paid at the end of the month/);
  const res = await browser.post(`/categories/${salary}/shift`, { _csrf: browser.csrf(page), shift_day: '25' });
  assert.equal(res.headers.location, '/categories?added=2');
  assert.match((await browser.get('/categories')).body, /paid on or after day 25 counts toward next month/);

  assert.equal((await monthSummary(ctx.pool, hh, '2026-11')).totals.actualIncome, 100, 'the 30 Nov salary leaves November');
  assert.equal((await monthSummary(ctx.pool, hh, '2026-12')).totals.actualIncome, 3514.69, 'and funds December');
  assert.equal((await monthSummary(ctx.pool, hh, '2027-01')).totals.actualIncome, 3514.69, 'the 29 Dec salary funds January');
  const trend = await monthTrend(ctx.pool, hh, '2026-12', 3);
  assert.deepEqual(trend.map((t) => [t.month, t.income]), [['2026-10', 0], ['2026-11', 100], ['2026-12', 3514.69]]);

  assert.equal((await browser.post(`/categories/${salary}/shift`, { _csrf: browser.csrf(page), shift_day: '' })).headers.location, '/categories?added=2');
  assert.equal((await monthSummary(ctx.pool, hh, '2026-11')).totals.actualIncome, 3614.69, 'turned off again');
  for (const bad of ['1', '32', 'x', '2.5']) {
    assert.equal((await browser.post(`/categories/${salary}/shift`, { _csrf: browser.csrf(page), shift_day: bad })).statusCode, 422, bad);
  }
  assert.equal((await browser.post(`/categories/${await cat(hh, 'Groceries')}/shift`, { _csrf: browser.csrf(page), shift_day: '25' })).statusCode, 404, 'income categories only');
  assert.equal((await browser.post(`/categories/${salary}/shift`, { shift_day: '25' })).statusCode, 403, 'needs the page token');
  assert.equal(await setShiftDay(ctx.pool, hh, 'abc', '25'), false);
});

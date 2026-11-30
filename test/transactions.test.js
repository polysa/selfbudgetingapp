import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, Browser, signIn, startApp } from './helpers.js';
import { applyRules, ensureCategories, suggestPattern } from '../src/categories.js';

let ctx;
let browser;
let hh;

before(async () => { ctx = await startApp(); });
after(async () => { await ctx.close(); });

async function addAccount(householdId, name = 'Current') {
  const { rows } = await ctx.pool.query(
    "INSERT INTO accounts (household_id, name, kind, identification_hash) VALUES ($1, $2, 'personal', $3) RETURNING id",
    [householdId, name, `hash-${name}-${householdId}`],
  );
  return rows[0].id;
}

let seq = 0;
async function addTx(householdId, accountId, { date = '2026-11-20', amount = -10, counterparty = '', description = '' } = {}) {
  seq += 1;
  const { rows } = await ctx.pool.query(
    `INSERT INTO bank_transactions (household_id, account_id, external_id, booking_date, amount, currency, description, counterparty, raw)
     VALUES ($1, $2, $3, $4, $5, 'EUR', $6, $7, '{}') RETURNING id`,
    [householdId, accountId, `ext-${seq}`, date, amount, description, counterparty],
  );
  return rows[0].id;
}

const categoryId = async (householdId, name) =>
  (await ctx.pool.query('SELECT id FROM categories WHERE household_id = $1 AND name = $2', [householdId, name])).rows[0].id;
const catOf = async (txId) => (await ctx.pool.query('SELECT category_id, categorised_by FROM bank_transactions WHERE id = $1', [txId])).rows[0];

async function reset() {
  await ctx.pool.query('TRUNCATE sessions, audit_log, bank_transactions, accounts, category_rules, categories, users, households CASCADE');
  const owner = await addUser(ctx.pool, { email: 'owner@example.com', household: 'Antoniou', name: 'Polys', role: 'owner' });
  hh = (await ctx.pool.query('SELECT household_id FROM users LIMIT 1')).rows[0].household_id;
  browser = new Browser(ctx.app);
  await signIn(browser, owner);
}
beforeEach(reset);

test('signed-out visitors are sent to the login page', async () => {
  const b = new Browser(ctx.app);
  for (const url of ['/transactions', '/categories', '/rules']) {
    const res = await b.get(url);
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, '/login');
  }
});

test('the starting categories are created once and waiting lines are listed first', async () => {
  const acct = await addAccount(hh);
  await addTx(hh, acct, { counterparty: 'SUPERMARKET ALPHA', description: 'POS 123' });
  const res = await browser.get('/transactions');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /SUPERMARKET ALPHA/);
  assert.match(res.body, /1 waiting for a category/);
  assert.match(res.body, /<optgroup label="Everyday">/);
  await browser.get('/transactions');
  const n = (await ctx.pool.query('SELECT count(*)::int n FROM categories WHERE household_id = $1', [hh])).rows[0].n;
  assert.ok(n > 20 && n < 40, `seeded once, got ${n}`);
});

test('categorising a line with "do the same" also fills in the others and remembers the rule', async () => {
  const acct = await addAccount(hh);
  const a = await addTx(hh, acct, { counterparty: 'Supermarket Alpha', description: 'POS 1111' });
  const b = await addTx(hh, acct, { counterparty: 'SUPERMARKET ALPHA', description: 'POS 2222' });
  const other = await addTx(hh, acct, { counterparty: 'Petrol Station', description: 'POS 3333' });
  const page = await browser.get('/transactions');
  const groceries = await categoryId(hh, 'Groceries');

  const res = await browser.post(`/transactions/${a}/category`, {
    _csrf: browser.csrf(page), category_id: groceries, make_rule: '1', back: '/transactions',
  });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /^\/transactions\?saved=1&others=1/);

  assert.deepEqual(await catOf(a), { category_id: groceries, categorised_by: 'manual' });
  assert.deepEqual(await catOf(b), { category_id: groceries, categorised_by: 'rule' });
  assert.equal((await catOf(other)).category_id, null, 'unrelated lines stay waiting');

  const next = await browser.get('/transactions');
  assert.match(next.body, /1 waiting for a category/);
  const rules = await browser.get('/rules');
  assert.match(rules.body, /“supermarket alpha”/);
});

test('without the tick only that one line changes, and a line can be cleared again', async () => {
  const acct = await addAccount(hh);
  const a = await addTx(hh, acct, { counterparty: 'Bakery Beta' });
  const b = await addTx(hh, acct, { counterparty: 'Bakery Beta' });
  const page = await browser.get('/transactions');
  const groceries = await categoryId(hh, 'Groceries');
  await browser.post(`/transactions/${a}/category`, { _csrf: browser.csrf(page), category_id: groceries, back: '/transactions' });
  assert.equal((await catOf(a)).category_id, groceries);
  assert.equal((await catOf(b)).category_id, null);
  assert.equal((await ctx.pool.query('SELECT count(*)::int n FROM category_rules')).rows[0].n, 0);

  await browser.post(`/transactions/${a}/category`, { _csrf: browser.csrf(page), category_id: '', back: '/transactions' });
  assert.deepEqual(await catOf(a), { category_id: null, categorised_by: null });
});

test('a more specific rule wins over a shorter one, and rules only touch waiting lines', async () => {
  const acct = await addAccount(hh);
  await ensureCategories(ctx.pool, hh);
  const fuel = await categoryId(hh, 'Fuel');
  const groceries = await categoryId(hh, 'Groceries');
  const eating = await categoryId(hh, 'Eating out');
  await ctx.pool.query("INSERT INTO category_rules (household_id, pattern, category_id) VALUES ($1, 'shell', $2), ($1, 'shell shop', $3)", [hh, fuel, groceries]);
  const pump = await addTx(hh, acct, { counterparty: 'SHELL LARNACA' });
  const shop = await addTx(hh, acct, { counterparty: 'Shell Shop Larnaca' });
  const done = await addTx(hh, acct, { counterparty: 'Shell Airport' });
  await ctx.pool.query("UPDATE bank_transactions SET category_id = $2, categorised_by = 'manual' WHERE id = $1", [done, eating]);

  assert.equal(await applyRules(ctx.pool, hh), 2);
  assert.equal((await catOf(pump)).category_id, fuel);
  assert.equal((await catOf(shop)).category_id, groceries);
  assert.equal((await catOf(done)).category_id, eating, 'a hand-set category is never overwritten');
});

test('the pattern comes from the counterparty, or the description without reference numbers', () => {
  assert.equal(suggestPattern({ counterparty: '  Alpha   Mega ', description: 'x' }), 'alpha mega');
  assert.equal(suggestPattern({ counterparty: '', description: 'POS PURCHASE 4455/12 CAFE NERO' }), 'pos purchase cafe nero');
  assert.equal(suggestPattern({ counterparty: 'ab', description: '' }), '');
});

test("another household's lines and categories cannot be touched", async () => {
  const other = await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  await ensureCategories(ctx.pool, otherHh);
  await ensureCategories(ctx.pool, hh);
  const theirAcct = await addAccount(otherHh, 'Theirs');
  const theirTx = await addTx(otherHh, theirAcct, { counterparty: 'Secret Shop' });
  const myAcct = await addAccount(hh);
  const mine = await addTx(hh, myAcct, { counterparty: 'My Shop' });
  const theirCategory = await categoryId(otherHh, 'Groceries');

  const page = await browser.get('/transactions');
  assert.doesNotMatch(page.body, /Secret Shop/);
  const csrf = browser.csrf(page);
  assert.equal((await browser.post(`/transactions/${theirTx}/category`, { _csrf: csrf, category_id: await categoryId(hh, 'Groceries') })).statusCode, 404);
  assert.equal((await browser.post(`/transactions/${mine}/category`, { _csrf: csrf, category_id: theirCategory })).statusCode, 404, "someone else's category is refused");
  assert.equal((await catOf(mine)).category_id, null);
  assert.equal((await catOf(theirTx)).category_id, null);
  void other;
});

test('forms need the page token, and the return address can only be this list', async () => {
  const acct = await addAccount(hh);
  const t = await addTx(hh, acct, { counterparty: 'Some Shop' });
  const page = await browser.get('/transactions');
  const groceries = await categoryId(hh, 'Groceries');
  assert.equal((await browser.post(`/transactions/${t}/category`, { category_id: groceries })).statusCode, 403);
  assert.equal((await browser.post(`/transactions/${t}/category`, { _csrf: 'wrong', category_id: groceries })).statusCode, 403);
  const res = await browser.post(`/transactions/${t}/category`, { _csrf: browser.csrf(page), category_id: groceries, back: 'https://evil.example/x' });
  assert.match(res.headers.location, /^\/transactions\?saved=1/);
});

test('filters by month and account and pages through long lists', async () => {
  const a1 = await addAccount(hh, 'Current');
  const a2 = await addAccount(hh, 'Card');
  await addTx(hh, a1, { date: '2026-10-05', counterparty: 'October Shop' });
  await addTx(hh, a2, { date: '2026-11-05', counterparty: 'November Card Shop' });
  for (let i = 0; i < 55; i += 1) await addTx(hh, a1, { date: '2026-11-10', counterparty: `Bulk ${i}` });

  const october = await browser.get('/transactions?month=2026-10');
  assert.match(october.body, /October Shop/);
  assert.doesNotMatch(october.body, /November Card Shop/);
  const card = await browser.get(`/transactions?account=${a2}`);
  assert.match(card.body, /November Card Shop/);
  assert.doesNotMatch(card.body, /October Shop/);

  const first = await browser.get('/transactions');
  assert.equal((first.body.match(/class="card tx"/g) ?? []).length, 50);
  assert.match(first.body, />Older</);
  const second = await browser.get('/transactions?page=2');
  assert.equal((second.body.match(/class="card tx"/g) ?? []).length, 7);
  assert.match(second.body, />Newer</);
  const junk = await browser.get("/transactions?month='%3B&account=not-a-uuid&page=-3");
  assert.equal(junk.statusCode, 200);
});

test('only an owner adds categories; a member can categorise but not add', async () => {
  const page = await browser.get('/categories');
  const added = await browser.post('/categories', { _csrf: browser.csrf(page), name: 'Pets', grp: 'Everyday', kind: 'expense' });
  assert.equal(added.headers.location, '/categories?added=1');
  assert.match((await browser.get('/categories')).body, /Pets/);

  const dup = await browser.post('/categories', { _csrf: browser.csrf(page), name: 'Pets', grp: 'Everyday', kind: 'expense' });
  assert.equal(dup.statusCode, 422);
  assert.match(dup.body, /already a category/);
  assert.equal((await browser.post('/categories', { _csrf: browser.csrf(page), name: 'X', grp: 'Y', kind: 'nonsense' })).statusCode, 422);

  const member = await addUser(ctx.pool, { email: 'ariana@example.com', household: 'Antoniou', name: 'Ariana', role: 'member' });
  const mb = new Browser(ctx.app);
  await signIn(mb, member);
  const mp = await mb.get('/categories');
  assert.doesNotMatch(mp.body, /Add a category/);
  assert.equal((await mb.post('/categories', { _csrf: mb.csrf(mp), name: 'Nope', grp: 'Y', kind: 'expense' })).statusCode, 403);

  const acct = await addAccount(hh);
  const t = await addTx(hh, acct, { counterparty: 'Corner Shop' });
  const tp = await mb.get('/transactions');
  const res = await mb.post(`/transactions/${t}/category`, { _csrf: mb.csrf(tp), category_id: await categoryId(hh, 'Groceries') });
  assert.equal(res.statusCode, 302);
});

test('rules can be removed; the lines they filled in keep their category', async () => {
  const acct = await addAccount(hh);
  const t = await addTx(hh, acct, { counterparty: 'Dairy Gamma' });
  const page = await browser.get('/transactions');
  const groceries = await categoryId(hh, 'Groceries');
  await browser.post(`/transactions/${t}/category`, { _csrf: browser.csrf(page), category_id: groceries, make_rule: '1' });
  const rules = await browser.get('/rules');
  const ruleId = /action="\/rules\/(\d+)\/delete"/.exec(rules.body)[1];
  const res = await browser.post(`/rules/${ruleId}/delete`, { _csrf: browser.csrf(rules) });
  assert.equal(res.headers.location, '/rules?deleted=1');
  assert.equal((await ctx.pool.query('SELECT count(*)::int n FROM category_rules')).rows[0].n, 0);
  assert.equal((await catOf(t)).category_id, groceries);
  assert.equal((await browser.post('/rules/999999/delete', { _csrf: browser.csrf(rules) })).statusCode, 404);
});

test('names from the bank cannot inject markup', async () => {
  const acct = await addAccount(hh);
  await addTx(hh, acct, { counterparty: '<script>alert(1)</script>', description: '"><img src=x>' });
  const res = await browser.get('/transactions');
  assert.doesNotMatch(res.body, /<script>alert/);
  assert.doesNotMatch(res.body, /<img src=x>/);
  assert.match(res.body, /&lt;script&gt;/);
});

test('bank direct debits are matched on the payee name, not the bill and reference numbers', () => {
  assert.equal(
    suggestPattern({ counterparty: '', description: 'Debit-Sepa Dd Erb Asfalistiki Limited Bill 91402910ERB Ref DNF2026112400051' }),
    'erb asfalistiki limited',
  );
  assert.equal(
    suggestPattern({ counterparty: '', description: 'Debit-Sepa Dd Erb Cyprialife Limited Bill P.N. 00273669 E Ref DNF2026110200043' }),
    'erb cyprialife limited',
  );
});

test('you can edit the words to match on, and one click handles every similar payment', async () => {
  await ensureCategories(ctx.pool, hh);
  const acct = await addAccount(hh);
  const a = await addTx(hh, acct, { description: 'Debit-Sepa Dd Erb Asfalistiki Limited Bill 91402910ERB Ref DNF2026112400051' });
  const b = await addTx(hh, acct, { description: 'Debit-Sepa Dd Erb Asfalistiki Limited Bill 91402910ERB Ref DNF2026102400099' });
  const c = await addTx(hh, acct, { description: 'Debit-Sepa Dd Erb Cyprialife Limited Bill P.N. 00273669 E Ref DNF2026110200043' });
  const ins = await categoryId(hh, 'Insurance and pension');
  const page = await browser.get('/transactions');
  assert.match(page.body, /name="rule_pattern" value="erb asfalistiki limited"/);

  // Shorten the words so one rule covers both insurers.
  const res = await browser.post(`/transactions/${a}/category`, { _csrf: browser.csrf(page), category_id: String(ins), make_rule: '1', rule_pattern: ' ERB ', back: '/transactions' });
  assert.match(res.headers.location, /saved=1&others=2/);
  assert.equal(String((await catOf(b)).category_id), String(ins));
  assert.equal(String((await catOf(c)).category_id), String(ins));
  assert.equal((await ctx.pool.query('SELECT pattern FROM category_rules')).rows[0].pattern, 'erb');

  // Words that are not in the payment are refused, but the category is still saved.
  const d = await addTx(hh, acct, { description: 'Card payment Lidl' });
  const bad = await browser.post(`/transactions/${d}/category`, { _csrf: browser.csrf(page), category_id: String(ins), make_rule: '1', rule_pattern: 'completely different', back: '/transactions' });
  assert.match(bad.headers.location, /norule=1/);
  assert.equal(String((await catOf(d)).category_id), String(ins));
  assert.equal((await ctx.pool.query('SELECT count(*)::int n FROM category_rules')).rows[0].n, 1);
  assert.match((await browser.get(bad.headers.location)).body, /no rule was saved/);
});

test('the rules page previews the words, then saves a rule and fills in what is waiting', async () => {
  await ensureCategories(ctx.pool, hh);
  const acct = await addAccount(hh);
  const w1 = await addTx(hh, acct, { description: 'Debit-Sepa Dd Eurolife Limited Bill 1 Ref A' });
  const w2 = await addTx(hh, acct, { description: 'Debit-Sepa Dd Eurolife Limited Bill 2 Ref B' });
  const done = await addTx(hh, acct, { description: 'Eurolife something else' });
  await ctx.pool.query('UPDATE bank_transactions SET category_id = $2, categorised_by = $3 WHERE id = $1', [done, await categoryId(hh, 'Health'), 'manual']);
  await addTx(hh, acct, { counterparty: 'Lidl', description: 'groceries' });

  const preview = await browser.get('/rules?q=EUROLIFE');
  assert.match(preview.body, /<strong>3<\/strong> payments contain “eurolife”, <strong>2<\/strong> still waiting/);
  assert.match((await browser.get('/rules?q=ab')).body, /at least 3 letters/);

  const ins = await categoryId(hh, 'Insurance and pension');
  const res = await browser.post('/rules', { _csrf: browser.csrf(preview), pattern: 'eurolife', category_id: String(ins) });
  assert.equal(res.headers.location, '/rules?added=2');
  assert.equal(String((await catOf(w1)).category_id), String(ins));
  assert.equal(String((await catOf(w2)).category_id), String(ins));
  assert.equal(String((await catOf(done)).category_id), String(await categoryId(hh, 'Health')), 'a hand-set category is never overwritten');
  const list = await browser.get(res.headers.location);
  assert.match(list.body, /2 waiting payments were categorised/);
  assert.match(list.body, /“eurolife” → <strong>Insurance and pension/);

  const bad = await browser.post('/rules', { _csrf: browser.csrf(preview), pattern: 'ab', category_id: String(ins) });
  assert.equal(bad.statusCode, 422);
  assert.equal((await browser.post('/rules', { pattern: 'eurolife', category_id: String(ins) })).statusCode, 403, 'needs the page token');
  const foreign = await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  await ensureCategories(ctx.pool, otherHh);
  const theirs = await categoryId(otherHh, 'Health');
  assert.equal((await browser.post('/rules', { _csrf: browser.csrf(preview), pattern: 'lidl', category_id: String(theirs) })).statusCode, 422, "someone else's category is refused");
});

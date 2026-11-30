import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, Browser, signIn, startApp } from './helpers.js';
import { ensureCategories } from '../src/categories.js';
import { matchTransfer, suggestTransfers, TransferError } from '../src/transfers.js';

let ctx;
let browser;
let hh;
let current;
let revolut;

before(async () => { ctx = await startApp(); });
after(async () => { await ctx.close(); });

async function addAccount(householdId, name) {
  const { rows } = await ctx.pool.query(
    "INSERT INTO accounts (household_id, name, kind, identification_hash) VALUES ($1, $2, 'personal', $3) RETURNING id",
    [householdId, name, `hash-${name}-${householdId}`],
  );
  return rows[0].id;
}

let seq = 0;
async function addTx(householdId, accountId, { date = '2026-11-20', amount, counterparty = '', description = '' }) {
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
const row = async (id) => (await ctx.pool.query('SELECT category_id, categorised_by, transfer_id FROM bank_transactions WHERE id = $1', [id])).rows[0];

beforeEach(async () => {
  await ctx.pool.query('TRUNCATE sessions, audit_log, bank_transactions, accounts, category_rules, categories, users, households CASCADE');
  const owner = await addUser(ctx.pool, { email: 'owner@example.com', household: 'Antoniou', name: 'Polys', role: 'owner' });
  hh = (await ctx.pool.query('SELECT household_id FROM users LIMIT 1')).rows[0].household_id;
  await ensureCategories(ctx.pool, hh);
  current = await addAccount(hh, 'Bank of Cyprus');
  revolut = await addAccount(hh, 'Revolut');
  browser = new Browser(ctx.app);
  await signIn(browser, owner);
});

test('signed-out visitors are sent to the login page', async () => {
  const res = await new Browser(ctx.app).get('/transfers');
  assert.equal(res.headers.location, '/login');
});

test('the two sides of a move are found, and one click matches every obvious pair', async () => {
  const out = await addTx(hh, current, { date: '2026-11-20', amount: -100, description: 'TRANSFER TO REVOLUT' });
  const incoming = await addTx(hh, revolut, { date: '2026-11-21', amount: 100, description: 'Top-up' });
  const unrelated = await addTx(hh, current, { amount: -23.4, counterparty: 'Lidl' });

  const page = await browser.get('/transfers');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /TRANSFER TO REVOLUT/);
  assert.match(page.body, /out of Bank of Cyprus/);
  assert.match(page.body, /into Revolut/);
  assert.match(page.body, /exactly one possible match/);

  const txPage = await browser.get('/transactions');
  assert.match(txPage.body, /1 possible transfer between your own accounts to match/);

  const res = await browser.post('/transfers/match-all', { _csrf: browser.csrf(page) });
  assert.equal(res.headers.location, '/transfers?notice=all&n=1');
  const a = await row(out);
  const b = await row(incoming);
  const moves = await categoryId(hh, 'Between own accounts');
  assert.equal(String(a.category_id), String(moves));
  assert.equal(String(b.category_id), String(moves));
  assert.equal(a.transfer_id, b.transfer_id);
  assert.ok(a.transfer_id);
  assert.equal((await row(unrelated)).transfer_id, null, 'unrelated payments are left alone');

  const after = await browser.get('/transactions');
  assert.match(after.body, /1 waiting for a category/, 'only the Lidl payment is still waiting');
  assert.doesNotMatch(after.body, /possible transfer/);
});

test('savings: the outgoing side counts as saved and the incoming side is a plain move', async () => {
  const out = await addTx(hh, current, { amount: -100, description: 'Rev fund' });
  const incoming = await addTx(hh, revolut, { amount: 100 });
  const savings = await categoryId(hh, 'Savings and ETF');
  const page = await browser.get('/transfers');
  const res = await browser.post('/transfers/match', { _csrf: browser.csrf(page), out_id: out, in_id: incoming, category_id: savings });
  assert.match(res.headers.location, /^\/transfers\?notice=matched/);
  assert.equal(String((await row(out)).category_id), String(savings));
  assert.equal(String((await row(incoming)).category_id), String(await categoryId(hh, 'Between own accounts')));
});

test('when a line has several possible partners nothing is matched automatically', async () => {
  const out1 = await addTx(hh, current, { date: '2026-11-20', amount: -50 });
  const out2 = await addTx(hh, current, { date: '2026-11-21', amount: -50 });
  const incoming = await addTx(hh, revolut, { date: '2026-11-21', amount: 50 });
  const pairs = await suggestTransfers(ctx.pool, hh);
  assert.equal(pairs.length, 2);
  assert.ok(pairs.every((p) => !p.unique));

  const page = await browser.get('/transfers');
  assert.doesNotMatch(page.body, /exactly one possible match/);
  assert.match(page.body, /More than one payment could match/);
  assert.equal((await browser.post('/transfers/match-all', { _csrf: browser.csrf(page) })).headers.location, '/transfers?notice=all&n=0');
  assert.equal((await row(out1)).transfer_id, null);

  await browser.post('/transfers/match', { _csrf: browser.csrf(page), out_id: out2, in_id: incoming });
  assert.ok((await row(out2)).transfer_id);
  assert.equal((await row(out1)).transfer_id, null, 'the other outgoing payment stays unmatched');
  assert.equal((await suggestTransfers(ctx.pool, hh)).length, 0, 'the incoming line is used up');
});

test('only equal amounts in opposite directions across different accounts, within the window', async () => {
  await addTx(hh, current, { date: '2026-11-01', amount: -100 });
  await addTx(hh, revolut, { date: '2026-11-01', amount: 99 }); // other amount
  await addTx(hh, current, { date: '2026-11-01', amount: 100 }); // same account
  await addTx(hh, revolut, { date: '2026-11-08', amount: 100 }); // 7 days later
  assert.equal((await suggestTransfers(ctx.pool, hh)).length, 0);
  assert.equal((await suggestTransfers(ctx.pool, hh, { days: 4 })).length, 0);
  assert.equal((await suggestTransfers(ctx.pool, hh, { days: 10 })).length, 1, 'a wider window finds the slow one');
  const wide = await browser.get('/transfers?days=10');
  assert.match(wide.body, /7 days apart/);
});

test('invalid pairs are refused with a message', async () => {
  const o1 = await addTx(hh, current, { amount: -100 });
  const o2 = await addTx(hh, revolut, { amount: -100 });
  const i1 = await addTx(hh, current, { amount: 100 });
  await assert.rejects(matchTransfer(ctx.pool, hh, { outId: o1, inId: o2 }), TransferError);
  await assert.rejects(matchTransfer(ctx.pool, hh, { outId: o1, inId: i1 }), /different accounts/);
  await assert.rejects(matchTransfer(ctx.pool, hh, { outId: o1, inId: o1 }), TransferError);
  await assert.rejects(matchTransfer(ctx.pool, hh, { outId: 'abc', inId: i1 }), TransferError);

  const page = await browser.get('/transfers');
  const res = await browser.post('/transfers/match', { _csrf: browser.csrf(page), out_id: o1, in_id: o2 });
  assert.equal(res.statusCode, 422);
  assert.match(res.body, /one payment out and one in/);
});

test("another household's payments are never matched or shown", async () => {
  await addUser(ctx.pool, { email: 'other@example.com', household: 'Other', name: 'Other', role: 'owner' });
  const otherHh = (await ctx.pool.query("SELECT household_id FROM users WHERE email = 'other@example.com'")).rows[0].household_id;
  const oa = await addAccount(otherHh, 'Theirs A');
  const ob = await addAccount(otherHh, 'Theirs B');
  const theirOut = await addTx(otherHh, oa, { amount: -70, counterparty: 'Secret' });
  const theirIn = await addTx(otherHh, ob, { amount: 70 });
  const mineOut = await addTx(hh, current, { amount: -70 });
  const mineIn = await addTx(hh, revolut, { amount: 70 });

  const page = await browser.get('/transfers');
  assert.doesNotMatch(page.body, /Secret/);
  assert.equal((await browser.post('/transfers/match', { _csrf: browser.csrf(page), out_id: theirOut, in_id: theirIn })).statusCode, 422);
  assert.equal((await browser.post('/transfers/match', { _csrf: browser.csrf(page), out_id: mineOut, in_id: theirIn })).statusCode, 422);
  assert.equal((await row(theirOut)).transfer_id, null);
  assert.equal((await row(mineOut)).transfer_id, null);
  await browser.post('/transfers/match-all', { _csrf: browser.csrf(page) });
  assert.ok((await row(mineIn)).transfer_id);
  assert.equal((await row(theirOut)).transfer_id, null, 'match-all stays inside this household');
});

test('unmatching sends both lines back to waiting, and only for your own household', async () => {
  const out = await addTx(hh, current, { amount: -100 });
  const incoming = await addTx(hh, revolut, { amount: 100 });
  const page = await browser.get('/transfers');
  await browser.post('/transfers/match-all', { _csrf: browser.csrf(page) });
  const matchedPage = await browser.get('/transfers');
  assert.match(matchedPage.body, /Bank of Cyprus → Revolut/);
  const transferId = (await row(out)).transfer_id;

  const res = await browser.post(`/transfers/${transferId}/unmatch`, { _csrf: browser.csrf(matchedPage) });
  assert.equal(res.headers.location, '/transfers?notice=unmatched');
  assert.deepEqual(await row(out), { category_id: null, categorised_by: null, transfer_id: null });
  assert.deepEqual(await row(incoming), { category_id: null, categorised_by: null, transfer_id: null });
  assert.equal((await browser.post(`/transfers/${transferId}/unmatch`, { _csrf: browser.csrf(matchedPage) })).statusCode, 404);
  assert.equal((await browser.post('/transfers/not-a-uuid/unmatch', { _csrf: browser.csrf(matchedPage) })).statusCode, 404);
});

test('forms need the page token', async () => {
  const out = await addTx(hh, current, { amount: -100 });
  const incoming = await addTx(hh, revolut, { amount: 100 });
  assert.equal((await browser.post('/transfers/match', { out_id: out, in_id: incoming })).statusCode, 403);
  assert.equal((await browser.post('/transfers/match-all', { _csrf: 'nope' })).statusCode, 403);
  assert.equal((await browser.post('/transfers/00000000-0000-4000-8000-000000000000/unmatch', {})).statusCode, 403);
  assert.equal((await row(out)).transfer_id, null);
});

test('lines you already categorised keep an expense category such as savings when matched', async () => {
  const out = await addTx(hh, current, { amount: -100, description: 'Rev fund' });
  const incoming = await addTx(hh, revolut, { amount: 100 });
  const savings = await categoryId(hh, 'Savings and ETF');
  await ctx.pool.query("UPDATE bank_transactions SET category_id = $2, categorised_by = 'manual' WHERE id = $1", [out, savings]);

  const page = await browser.get('/transfers');
  assert.match(page.body, /currently in: Savings and ETF/);
  assert.match(page.body, new RegExp(`<option value="${savings}" selected>`));
  await browser.post('/transfers/match-all', { _csrf: browser.csrf(page) });
  assert.equal(String((await row(out)).category_id), String(savings), 'savings is kept on the outgoing side');
  assert.equal(String((await row(incoming)).category_id), String(await categoryId(hh, 'Between own accounts')));
});

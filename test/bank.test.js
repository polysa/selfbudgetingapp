import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey, createVerify } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { addUser, Browser, signIn, startApp, testConfig } from './helpers.js';
import { IBAN_PERSONAL, isoDay, startMockBank, tx } from './mock-bank.js';
import { signJwt, loadPrivateKey } from '../src/bank/jwt.js';
import { BankApiError, EnableBankingClient } from '../src/bank/client.js';
import { createBankClient } from '../src/bank/factory.js';
import { assignExternalIds, last4Of, normalizeTransaction } from '../src/bank/normalize.js';
import { dueConnections, syncConnection } from '../src/bank/sync.js';

const APP_ID = '11111111-2222-3333-4444-555555555555';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const keyFile = path.join(mkdtempSync(path.join(tmpdir(), 'bank-key-')), 'app.pem');
writeFileSync(keyFile, privatePem, { mode: 0o600 });

let mock;
let initialTransactions;
let ctx;
let client;
let owner;
let browser;

const bankConfig = () => testConfig({
  publicUrl: 'https://budget.test',
  enableBanking: { appId: APP_ID, keyFile, apiBase: mock.url },
  bankName: 'Bank of Cyprus',
  bankCountry: 'CY',
  syncHour: 5,
});

before(async () => {
  mock = await startMockBank({ publicKeyPem: publicPem, appId: APP_ID });
  initialTransactions = structuredClone(mock.state.transactions);
  client = createBankClient(bankConfig());
  ctx = await startApp({ config: bankConfig(), bankClient: client });
});
after(async () => {
  await ctx.close();
  await mock.close();
});

async function reset() {
  await ctx.pool.query('TRUNCATE sessions, audit_log, bank_transactions, accounts, bank_connections, category_rules, categories, users, households CASCADE');
  mock.state.requests.length = 0;
  mock.state.failNext = null;
  mock.state.pageSize = 2;
  mock.state.transactions = structuredClone(initialTransactions);
  owner = await addUser(ctx.pool, { email: 'owner@example.com', household: 'Antoniou', name: 'Polys', role: 'owner' });
  browser = new Browser(ctx.app);
  await signIn(browser, owner);
}
beforeEach(reset);

// The address of the bank login, taken from the "Continue" page.
const bankLink = (res) => /href="(https:\/\/[^"]+)"/.exec(res.body)[1].replaceAll('&amp;', '&');

// Runs the whole connect flow and returns the pending state used.
async function connect(b = browser, code = 'GOOD') {
  const page = await b.get('/bank');
  const started = await b.post('/bank/connect', { _csrf: b.csrf(page) });
  assert.equal(started.statusCode, 200, 'a page with a link to the bank, not a redirect the form policy would block');
  const bankUrl = new URL(bankLink(started));
  const state = bankUrl.searchParams.get('state');
  const back = await b.get(`/bank/callback?code=${code}&state=${encodeURIComponent(state)}`);
  return { started, state, back };
}
const count = async (sql, params = []) => (await ctx.pool.query(sql, params)).rows[0].n;

// ---------- signing and client ----------

test('JWT is RS256 with the application id as kid and verifies with the public key', () => {
  const token = signJwt({ appId: APP_ID, privateKey: loadPrivateKey(privatePem), nowMs: 1_700_000_000_000 });
  const [h, c, s] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { typ: 'JWT', alg: 'RS256', kid: APP_ID });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), {
    iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: 1_700_000_000, exp: 1_700_003_600,
  });
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(createPublicKey(publicPem), Buffer.from(s, 'base64url')));
  assert.throws(() => signJwt({ appId: APP_ID, privateKey: loadPrivateKey(privatePem), lifetimeSeconds: 90000 }), /24 hours/);
});

test('client follows every page of transactions and asks for booked ones only', async () => {
  const txs = await client.getTransactions('uid-personal', { dateFrom: isoDay(-30), dateTo: isoDay(0) });
  assert.deepEqual(txs.map((t) => t.entry_reference), ['P1', 'P2', 'P3']);
  const calls = mock.calls('GET', /transactions$/);
  assert.equal(calls.length, 2, 'two pages of two');
  assert.equal(calls[0].query.transaction_status, 'BOOK');
  assert.equal(calls[1].query.continuation_key, '2');
});

test('client reports bad keys and rate limits distinctly', async () => {
  const wrongKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const bad = new EnableBankingClient({ appId: APP_ID, privateKey: wrongKey, apiBase: mock.url });
  await assert.rejects(bad.getApplication(), (e) => e instanceof BankApiError && e.isAuthProblem && e.status === 401);

  mock.state.failNext = { match: /balances/, status: 429, body: { error: 'ASPSP_RATE_LIMIT_EXCEEDED' }, times: 1 };
  await assert.rejects(client.getBalances('uid-personal'), (e) => e.isRateLimit && e.code === 'ASPSP_RATE_LIMIT_EXCEEDED');
});

test('the key file is validated at startup', () => {
  assert.throws(() => createBankClient({ enableBanking: { appId: 'x', keyFile: '/nonexistent/key.pem', apiBase: mock.url } }), /Cannot read/);
  const junk = path.join(path.dirname(keyFile), 'junk.pem');
  writeFileSync(junk, 'not a key');
  assert.throws(() => createBankClient({ enableBanking: { appId: 'x', keyFile: junk, apiBase: mock.url } }), /not a valid RSA private key/);
  assert.equal(createBankClient({ enableBanking: null }), null);
});

// ---------- normalising ----------

test('money out is negative, money in positive, and text and names are tidied', () => {
  const out = normalizeTransaction(tx('A', '2026-11-02', '25.5', 'DBIT', 'LIDL', 'Lidl Cyprus'));
  assert.equal(out.amount, '-25.50');
  assert.equal(out.counterparty, 'Lidl Cyprus');
  const inn = normalizeTransaction(tx('B', '2026-11-03', '100', 'CRDT', 'Salary', 'Employer'));
  assert.equal(inn.amount, '100.00');
  assert.equal(inn.counterparty, 'Employer');
  assert.equal(normalizeTransaction({ booking_date: '2026-01-01' }), null);
  assert.equal(normalizeTransaction({ transaction_amount: { amount: 'abc', currency: 'EUR' }, booking_date: '2026-01-01' }), null);
});

test('transactions without a bank reference get stable ids, and identical ones stay separate', () => {
  const make = () => [
    { ...tx(null, '2026-11-02', '4.00', 'DBIT', 'Coffee', 'Cafe'), entry_reference: undefined },
    { ...tx(null, '2026-11-02', '4.00', 'DBIT', 'Coffee', 'Cafe'), entry_reference: undefined },
    { ...tx(null, '2026-11-02', '9.00', 'DBIT', 'Lunch', 'Cafe'), entry_reference: undefined },
  ].map(normalizeTransaction);
  const first = assignExternalIds(make());
  const again = assignExternalIds(make());
  assert.deepEqual(first.map((r) => r.externalId), again.map((r) => r.externalId), 'same ids every fetch');
  assert.equal(new Set(first.map((r) => r.externalId)).size, 3, 'two identical coffees are two lines');
});

test('only the last four characters of an account number are kept', () => {
  assert.equal(last4Of({ iban: IBAN_PERSONAL }), '7600');
  assert.equal(last4Of({ other: { identification: '4111 1111 1111 4444' } }), '4444');
  assert.equal(last4Of(undefined), null);
});

// ---------- connect flow ----------

test('owner connects the bank, accounts are saved and the first sync runs', async () => {
  const { started, back } = await connect();
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, '/bank?notice=connected');

  const auth = mock.calls('POST', /^\/auth$/)[0].body;
  assert.equal(auth.redirect_url, 'https://budget.test/bank/callback');
  assert.deepEqual(auth.aspsp, { name: 'Bank of Cyprus', country: 'CY' });
  assert.equal(auth.psu_type, 'personal');
  const days = (new Date(auth.access.valid_until) - Date.now()) / 86_400_000;
  assert.ok(days > 179 && days <= 180, `consent length ${days}`);
  assert.match(bankLink(started), /^https:\/\/bank\.example\/login/);
  assert.match(started.headers.refresh, /^0; url=https:\/\/bank\.example\/login/);

  assert.equal(await count("SELECT count(*)::int n FROM accounts WHERE household_id = (SELECT household_id FROM users LIMIT 1)"), 3);
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions'), 6, '3 + 1 + 2 booked lines');
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  assert.equal(conn.status, 'active');
  assert.equal(conn.state, null, 'the one-time state is cleared');
  assert.ok(conn.last_sync_at);

  const salary = (await ctx.pool.query("SELECT amount FROM bank_transactions WHERE external_id = 'P2'")).rows[0];
  assert.equal(salary.amount, '3514.69');
  const bal = (await ctx.pool.query("SELECT balances FROM accounts WHERE provider_uid = 'uid-personal'")).rows[0];
  assert.equal(bal.balances[0].balance_amount.amount, '1234.56');

  const page = await browser.get('/bank');
  assert.match(page.body, /Current account/);
  assert.match(page.body, /…7600/);
  assert.match(page.body, /3 transactions saved/);
  assert.doesNotMatch(page.body, new RegExp(IBAN_PERSONAL), 'no full account number on the page');
  const stored = JSON.stringify((await ctx.pool.query('SELECT * FROM accounts')).rows);
  assert.doesNotMatch(stored, new RegExp(IBAN_PERSONAL), 'no full account number in the accounts table');
});

test('a wrong or reused state is refused and never reaches the bank', async () => {
  const bad = await browser.get('/bank/callback?code=GOOD&state=not-a-real-state');
  assert.equal(bad.headers.location, '/bank?notice=expired');
  assert.equal(mock.calls('POST', /sessions/).length, 0);

  const { state } = await connect();
  const replay = await browser.get(`/bank/callback?code=GOOD&state=${encodeURIComponent(state)}`);
  assert.equal(replay.headers.location, '/bank?notice=expired', 'a used state cannot be replayed');
  assert.equal(mock.calls('POST', /sessions/).length, 1);
});

test("another household cannot finish someone else's bank login", async () => {
  const page = await browser.get('/bank');
  const started = await browser.post('/bank/connect', { _csrf: browser.csrf(page) });
  const state = new URL(bankLink(started)).searchParams.get('state');

  const other = await addUser(ctx.pool, { email: 'other@example.com', household: 'Other family', role: 'owner' });
  const b2 = new Browser(ctx.app);
  await signIn(b2, other);
  const res = await b2.get(`/bank/callback?code=GOOD&state=${encodeURIComponent(state)}`);
  assert.equal(res.headers.location, '/bank?notice=expired');
  assert.equal(await count('SELECT count(*)::int n FROM accounts'), 0);
});

test('a cancelled bank login is recorded and nothing is saved', async () => {
  const page = await browser.get('/bank');
  const started = await browser.post('/bank/connect', { _csrf: browser.csrf(page) });
  const state = new URL(bankLink(started)).searchParams.get('state');
  const res = await browser.get(`/bank/callback?error=access_denied&state=${encodeURIComponent(state)}`);
  assert.equal(res.headers.location, '/bank?notice=denied');
  assert.equal((await ctx.pool.query('SELECT status FROM bank_connections')).rows[0].status, 'failed');
  assert.equal(await count('SELECT count(*)::int n FROM accounts'), 0);
});

test('a bank answer with no accounts explains how to fix it', async () => {
  const page = await browser.get('/bank');
  const started = await browser.post('/bank/connect', { _csrf: browser.csrf(page) });
  const state = new URL(bankLink(started)).searchParams.get('state');
  const original = mock.state.sessionCounter;
  mock.state.failNext = null;
  // Make the mock return an empty account list once.
  const realFetch = client.fetch;
  client.fetch = async (url, init) => {
    if (String(url).endsWith('/sessions') && init.method === 'POST') {
      return new Response(JSON.stringify({ session_id: 's', accounts: [] }), { status: 200 });
    }
    return realFetch(url, init);
  };
  try {
    const res = await browser.get(`/bank/callback?code=GOOD&state=${encodeURIComponent(state)}`);
    assert.equal(res.statusCode, 422);
    assert.match(res.body, /Link your accounts in the Enable Banking portal first/);
  } finally {
    client.fetch = realFetch;
    mock.state.sessionCounter = original;
  }
});

test('members can look but not connect, change or disconnect', async () => {
  await connect();
  const member = await addUser(ctx.pool, { email: 'ariana@example.com', household: 'Antoniou', name: 'Ariana', role: 'member' });
  const b2 = new Browser(ctx.app);
  await signIn(b2, member);
  const page = await b2.get('/bank');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Only an owner can connect/);
  assert.doesNotMatch(page.body, /Disconnect/);
  const csrf = b2.csrf(await b2.get('/'));
  assert.equal((await b2.post('/bank/connect', { _csrf: csrf })).statusCode, 403);
  const conn = (await ctx.pool.query('SELECT id FROM bank_connections')).rows[0];
  assert.equal((await b2.post(`/bank/disconnect/${conn.id}`, { _csrf: csrf })).statusCode, 403);
  assert.equal((await b2.post(`/bank/sync/${conn.id}`, { _csrf: csrf })).statusCode, 403);
});

test('bank forms need the page token', async () => {
  assert.equal((await browser.post('/bank/connect', {})).statusCode, 403);
  assert.equal((await browser.post('/bank/connect', { _csrf: 'wrong' })).statusCode, 403);
  assert.equal(mock.calls('POST', /auth/).length, 0);
});

test('signed-out visitors cannot see the bank page or the callback', async () => {
  const anon = new Browser(ctx.app);
  assert.equal((await anon.get('/bank')).headers.location, '/login');
  assert.equal((await anon.get('/bank/callback?code=GOOD&state=x')).headers.location, '/login');
});

test('without bank settings the page says so and connecting is refused', async () => {
  const bare = await startApp({ config: testConfig() });
  try {
    const user = await addUser(bare.pool, { email: 'a@example.com', role: 'owner' });
    const b = new Browser(bare.app);
    await signIn(b, user);
    const page = await b.get('/bank');
    assert.match(page.body, /not set up on this server/);
    assert.equal((await b.post('/bank/connect', { _csrf: b.csrf(page) })).statusCode, 403);
  } finally {
    await bare.close();
  }
});

// ---------- syncing ----------

test('syncing again adds nothing twice, picks up new lines, and refetches a week of overlap', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  mock.state.requests.length = 0;

  let r = await syncConnection({ pool: ctx.pool, client, connection: conn });
  assert.equal(r.inserted, 0);
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions'), 6);
  const personal = mock.calls('GET', /uid-personal\/transactions/)[0].query;
  assert.equal(personal.date_from, isoDay(-7), 'week of overlap');

  mock.state.transactions['uid-personal'].push(tx('P4', isoDay(0), '8.80', 'DBIT', 'Bakery', 'Bakery'));
  r = await syncConnection({ pool: ctx.pool, client, connection: conn });
  assert.equal(r.inserted, 1);
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions'), 7);
});

test('two identical lines on one day are both kept (no bank reference)', async () => {
  mock.state.transactions['uid-joint'] = [
    { ...tx(null, isoDay(-1), '4.00', 'DBIT', 'Coffee', 'Cafe'), entry_reference: undefined },
    { ...tx(null, isoDay(-1), '4.00', 'DBIT', 'Coffee', 'Cafe'), entry_reference: undefined },
  ];
  await connect();
  assert.equal(await count("SELECT count(*)::int n FROM bank_transactions t JOIN accounts a ON a.id = t.account_id WHERE a.provider_uid = 'uid-joint'"), 2);
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  await syncConnection({ pool: ctx.pool, client, connection: conn });
  assert.equal(await count("SELECT count(*)::int n FROM bank_transactions t JOIN accounts a ON a.id = t.account_id WHERE a.provider_uid = 'uid-joint'"), 2, 'still two after a re-sync');
});

test('a bank that refuses two years of history gets a 90-day request instead', async () => {
  mock.state.failNext = { match: /uid-personal\/transactions/, status: 400, body: { error: 'DATE_FROM_TOO_OLD' }, times: 1 };
  await connect();
  const dates = mock.calls('GET', /uid-personal\/transactions/).map((c) => c.query.date_from);
  assert.equal(dates[0], isoDay(-730));
  assert.equal(dates[1], isoDay(-90));
  assert.equal(await count("SELECT count(*)::int n FROM bank_transactions t JOIN accounts a ON a.id = t.account_id WHERE a.provider_uid = 'uid-personal'"), 3);
});

test('when the bank rejects the consent the connection is marked expired', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  mock.state.failNext = { match: /transactions/, status: 401, body: { error: 'SESSION_EXPIRED' }, times: 99 };
  const r = await syncConnection({ pool: ctx.pool, client, connection: conn });
  assert.equal(r.status, 'expired');
  const row = (await ctx.pool.query('SELECT status, last_error FROM bank_connections')).rows[0];
  assert.equal(row.status, 'expired');
  assert.match(row.last_error, /Reconnect/);
  const page = await browser.get('/bank');
  assert.match(page.body, /expired/);
  assert.match(page.body, /Reconnect/);
});

test('a bank rate limit keeps the connection active and is not treated as a failure of consent', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  const before = (await ctx.pool.query('SELECT last_sync_at FROM bank_connections')).rows[0].last_sync_at;
  mock.state.failNext = { match: /transactions/, status: 429, body: { error: 'ASPSP_RATE_LIMIT_EXCEEDED' }, times: 99 };
  const r = await syncConnection({ pool: ctx.pool, client, connection: conn });
  assert.equal(r.status, 'active');
  const row = (await ctx.pool.query('SELECT status, last_error, last_sync_at FROM bank_connections')).rows[0];
  assert.equal(row.status, 'active');
  assert.match(row.last_error, /try again later/);
  assert.deepEqual(row.last_sync_at, before, 'last successful sync time is not moved');
});

test('"Sync now" runs a sync and shows the result', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT id FROM bank_connections')).rows[0];
  const csrf = browser.csrf(await browser.get('/bank'));
  const res = await browser.post(`/bank/sync/${conn.id}`, { _csrf: csrf });
  assert.equal(res.headers.location, '/bank?notice=synced');
  assert.match((await browser.get('/bank?notice=synced')).body, /Sync finished/);
});

test('reconnecting reuses the same accounts and retires the old connection', async () => {
  await connect();
  const firstConn = (await ctx.pool.query('SELECT id FROM bank_connections')).rows[0].id;
  await ctx.pool.query("UPDATE accounts SET name = 'My own name', kind = 'personal' WHERE identification_hash = 'hash-personal'");
  await connect();
  assert.equal(await count('SELECT count(*)::int n FROM accounts'), 3, 'no duplicate accounts');
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions'), 6, 'no duplicate transactions');
  const old = (await ctx.pool.query('SELECT status FROM bank_connections WHERE id = $1', [firstConn])).rows[0];
  assert.equal(old.status, 'replaced');
  const acct = (await ctx.pool.query("SELECT name, kind, connection_id FROM accounts WHERE identification_hash = 'hash-personal'")).rows[0];
  assert.equal(acct.name, 'My own name', 'your label survives');
  assert.notEqual(acct.connection_id, firstConn);
});

test('disconnect asks the bank to end the consent and keeps saved transactions', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT id FROM bank_connections')).rows[0];
  const csrf = browser.csrf(await browser.get('/bank'));
  const res = await browser.post(`/bank/disconnect/${conn.id}`, { _csrf: csrf });
  assert.equal(res.headers.location, '/bank?notice=disconnected');
  assert.equal(mock.calls('DELETE', /^\/sessions\/sess-/).length, 1);
  assert.equal((await ctx.pool.query('SELECT status FROM bank_connections')).rows[0].status, 'revoked');
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions'), 6);
});

test('account name and type can be changed, but only for your own household', async () => {
  await connect();
  const acct = (await ctx.pool.query("SELECT id FROM accounts WHERE provider_uid = 'uid-joint'")).rows[0];
  const csrf = browser.csrf(await browser.get('/bank'));
  assert.equal((await browser.post(`/bank/accounts/${acct.id}`, { _csrf: csrf, name: 'Joint with Ariana', kind: 'joint' })).headers.location, '/bank?notice=labelled');
  assert.equal((await ctx.pool.query('SELECT name, kind FROM accounts WHERE id = $1', [acct.id])).rows[0].name, 'Joint with Ariana');
  assert.equal((await browser.post(`/bank/accounts/${acct.id}`, { _csrf: csrf, name: 'x', kind: 'bogus' })).headers.location, '/bank?notice=failed');
  assert.equal((await browser.post('/bank/accounts/not-a-uuid', { _csrf: csrf, name: 'x', kind: 'joint' })).headers.location, '/bank?notice=failed');

  const other = await addUser(ctx.pool, { email: 'other@example.com', household: 'Other family', role: 'owner' });
  const b2 = new Browser(ctx.app);
  await signIn(b2, other);
  const csrf2 = b2.csrf(await b2.get('/bank'));
  await b2.post(`/bank/accounts/${acct.id}`, { _csrf: csrf2, name: 'Hacked', kind: 'cash' });
  assert.equal((await ctx.pool.query('SELECT name FROM accounts WHERE id = $1', [acct.id])).rows[0].name, 'Joint with Ariana');
});

test('another household sees none of this household\'s bank data', async () => {
  await connect();
  const other = await addUser(ctx.pool, { email: 'other@example.com', household: 'Other family', role: 'owner' });
  const b2 = new Browser(ctx.app);
  await signIn(b2, other);
  const page = await b2.get('/bank');
  assert.doesNotMatch(page.body, /Current account|Joint|Visa|…7600/);
  assert.match(page.body, /No bank connected yet/);
});

// ---------- daily schedule ----------

test('a sync is due once a day, after the sync hour, and ended consents are retired', async () => {
  await connect();
  const hour = (h, daysAhead = 0) => new Date(new Date(2030, 0, 15 + daysAhead, h, 0, 0));
  await ctx.pool.query("UPDATE bank_connections SET last_sync_at = '2030-01-14 03:00+00', valid_until = '2030-06-01'");

  assert.equal((await dueConnections(ctx.pool, { now: hour(4), syncHour: 5 })).length, 0, 'too early in the day');
  assert.equal((await dueConnections(ctx.pool, { now: hour(6), syncHour: 5 })).length, 1, 'due after the sync hour');

  await ctx.pool.query("UPDATE bank_connections SET last_sync_at = $1", [hour(5)]);
  assert.equal((await dueConnections(ctx.pool, { now: hour(9), syncHour: 5 })).length, 0, 'already synced today');

  assert.equal((await dueConnections(ctx.pool, { now: new Date(2030, 6, 1, 9), syncHour: 5 })).length, 0);
  assert.equal((await ctx.pool.query('SELECT status FROM bank_connections')).rows[0].status, 'expired', 'consent end date passed');
});

test('the notice in the address bar can only show the fixed messages', async () => {
  for (const bad of ['constructor', '__proto__', '<script>alert(1)</script>', 'toString']) {
    const page = await browser.get(`/bank?notice=${encodeURIComponent(bad)}`);
    assert.equal(page.statusCode, 200);
    assert.doesNotMatch(page.body, /<script>alert/);
    assert.doesNotMatch(page.body, /role="status"/);
  }
  assert.match((await browser.get('/bank?notice=denied')).body, /cancelled or refused/);
});

test('a second bank can be offered, connected on its own, and leaves the first one alone', async () => {
  await connect();
  const twoBanks = { ...ctx.config, banks: [{ name: 'Bank of Cyprus', country: 'CY' }, { name: 'Revolut', country: 'LT' }] };
  const saved = ctx.config;
  Object.assign(ctx.config, twoBanks);
  try {
    const page = await browser.get('/bank');
    assert.match(page.body, /Reconnect Bank of Cyprus/);
    assert.match(page.body, /Connect Revolut/);

    const started = await browser.post('/bank/connect', { _csrf: browser.csrf(page), bank: '1' });
    assert.equal(started.statusCode, 200);
    const auth = mock.calls('POST', /^\/auth$/).at(-1).body;
    assert.deepEqual(auth.aspsp, { name: 'Revolut', country: 'LT' });
    assert.equal(auth.access.valid_until.slice(0, 4) >= '2026', true);

    const bad = await browser.post('/bank/connect', { _csrf: browser.csrf(page), bank: '7' });
    assert.equal(bad.statusCode, 403, 'only configured banks can be chosen');

    const state = new URL(bankLink(started)).searchParams.get('state');
    const back = await browser.get(`/bank/callback?code=GOOD&state=${encodeURIComponent(state)}`);
    assert.equal(back.headers.location, '/bank?notice=connected');
    const boc = (await ctx.pool.query("SELECT status FROM bank_connections WHERE aspsp_name = 'Bank of Cyprus'")).rows[0];
    assert.equal(boc.status, 'active', 'connecting Revolut does not retire the Bank of Cyprus consent');
  } finally {
    delete ctx.config.banks;
    Object.assign(ctx.config, { bankName: saved.bankName });
  }
});

test('a sync puts new lines into the category their saved rule says', async () => {
  await connect();
  const conn = (await ctx.pool.query('SELECT * FROM bank_connections')).rows[0];
  const hh = conn.household_id;
  const { ensureCategories } = await import('../src/categories.js');
  await ensureCategories(ctx.pool, hh);
  const groceries = (await ctx.pool.query("SELECT id FROM categories WHERE household_id = $1 AND name = 'Groceries'", [hh])).rows[0].id;
  await ctx.pool.query("INSERT INTO category_rules (household_id, pattern, category_id) VALUES ($1, 'bakery', $2)", [hh, groceries]);

  mock.state.transactions['uid-personal'].push(tx('P9', isoDay(0), '8.80', 'DBIT', 'Bakery', 'Bakery'));
  await syncConnection({ pool: ctx.pool, client, connection: conn });
  const row = (await ctx.pool.query("SELECT category_id, categorised_by FROM bank_transactions WHERE external_id = 'P9' OR external_id LIKE 'P9%'")).rows[0];
  assert.equal(String(row.category_id), String(groceries));
  assert.equal(row.categorised_by, 'rule');
  assert.equal(await count('SELECT count(*)::int n FROM bank_transactions WHERE category_id IS NULL'), 6, 'the older lines are still waiting');
});

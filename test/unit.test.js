import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { base32Decode, base32Encode, codeForStep, generateSecret, verifyCode, stepFor } from '../src/auth/totp.js';
import { decrypt, encrypt } from '../src/auth/secrets.js';
import { esc, html, raw } from '../src/views/html.js';
import { banksOf, loadConfig, parseBanks } from '../src/config.js';
import { freshDb } from './helpers.js';
import { migrate } from '../src/migrate.js';

test('password hashes verify, and wrong passwords do not', async () => {
  const hash = await hashPassword('a long passphrase');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(await verifyPassword('a long passphrase', hash), true);
  assert.equal(await verifyPassword('a long passphrasf', hash), false);
  assert.notEqual(hash, await hashPassword('a long passphrase'), 'salt makes every hash different');
});

test('TOTP matches the RFC 6238 SHA-1 test vectors', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(secret, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  const cases = [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [2000000000, '279037']];
  for (const [seconds, expected] of cases) {
    assert.equal(codeForStep(secret, Math.floor(seconds / 30)), expected);
  }
});

test('base32 round trip', () => {
  const buf = Buffer.from([1, 2, 3, 250, 251, 252, 0, 9]);
  assert.deepEqual(base32Decode(base32Encode(buf)), buf);
});

test('verifyCode accepts one step of drift, rejects others and replays', () => {
  const secret = generateSecret();
  const now = 1_700_000_000_000;
  const step = stepFor(now);
  assert.equal(verifyCode(secret, codeForStep(secret, step), { nowMs: now }), step);
  assert.equal(verifyCode(secret, codeForStep(secret, step - 1), { nowMs: now }), step - 1);
  assert.equal(verifyCode(secret, codeForStep(secret, step + 2), { nowMs: now }), null);
  assert.equal(verifyCode(secret, codeForStep(secret, step), { nowMs: now, lastStep: step }), null, 'replay refused');
  assert.equal(verifyCode(secret, '12345', { nowMs: now }), null);
  assert.equal(verifyCode(secret, 'abcdef', { nowMs: now }), null);
});

test('encrypted secrets round trip and detect tampering', () => {
  const key = Buffer.alloc(32, 9);
  const sealed = encrypt('JBSWY3DPEHPK3PXP', key);
  assert.equal(decrypt(sealed, key), 'JBSWY3DPEHPK3PXP');
  assert.throws(() => decrypt(sealed, Buffer.alloc(32, 1)));
  const parts = sealed.split(':');
  parts[3] = Buffer.from('tampered').toString('base64');
  assert.throws(() => decrypt(parts.join(':'), key));
});

test('html template escapes values unless marked raw', () => {
  const evil = '<script>alert("x")</script>';
  assert.equal(html`<p>${evil}</p>`.toString(), '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>');
  assert.equal(html`<p>${raw('<b>ok</b>')}</p>`.toString(), '<p><b>ok</b></p>');
  assert.equal(html`<ul>${['a', '<b>'].map((x) => html`<li>${x}</li>`)}</ul>`.toString(), '<ul><li>a</li><li>&lt;b&gt;</li></ul>');
  assert.equal(esc("O'Brien & co"), 'O&#39;Brien &amp; co');
});

test('config refuses a missing or short APP_KEY', () => {
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', APP_KEY: 'short' }), /APP_KEY/);
  assert.throws(() => loadConfig({ APP_KEY: Buffer.alloc(32).toString('base64') }), /DATABASE_URL/);
  const ok = loadConfig({ DATABASE_URL: 'x', APP_KEY: Buffer.alloc(32).toString('base64') });
  assert.equal(ok.cookieSecure, true, 'secure cookies are the default');
});

test('migrations apply once and can be re-run safely', async () => {
  const pool = await freshDb();
  assert.deepEqual(await migrate(pool), []);
  const { rows } = await pool.query('SELECT name FROM schema_migrations');
  assert.deepEqual(rows.map((r) => r.name), ['001_foundation.sql', '002_bank.sql', '003_categories.sql', '004_transfers.sql', '005_budget.sql', '006_income_month.sql']);
  await pool.end();
});

test('the BANKS setting lists banks with their country, and falls back to the single bank', () => {
  assert.deepEqual(parseBanks('Bank of Cyprus:CY, Revolut:lt'), [
    { name: 'Bank of Cyprus', country: 'CY' },
    { name: 'Revolut', country: 'LT' },
  ]);
  assert.equal(parseBanks(''), null);
  assert.throws(() => parseBanks('Revolut'), /Bank name:CC/);
  assert.throws(() => parseBanks('Revolut:LTU'), /Bank name:CC/);
  assert.deepEqual(banksOf({ bankName: 'Bank of Cyprus', bankCountry: 'CY' }), [{ name: 'Bank of Cyprus', country: 'CY' }]);
  assert.equal(banksOf({ banks: [{ name: 'A', country: 'CY' }] }).length, 1);
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, Browser, startApp, testConfig } from './helpers.js';
import { codeForStep, stepFor } from '../src/auth/totp.js';
import { decrypt } from '../src/auth/secrets.js';
import { listMembers } from '../src/households.js';

let ctx;
before(async () => { ctx = await startApp(); });
after(async () => { await ctx.close(); });

const newBrowser = () => new Browser(ctx.app);
const reset = async () => {
  await ctx.pool.query('TRUNCATE sessions, audit_log, users, households CASCADE');
};

// Logs in with password only; returns the browser parked on the 2FA step.
async function passwordStep(browser, user) {
  return browser.post('/login', { email: user.email, password: user.password });
}

// Full signup flow: password, scan secret, enter code. Returns the secret.
async function enrolAndLogin(browser, user) {
  const login = await passwordStep(browser, user);
  assert.equal(login.headers.location, '/2fa/setup');
  const setup = await browser.get('/2fa/setup');
  const secret = /class="secret">([A-Z2-7]+)</.exec(setup.body)[1];
  const done = await browser.post('/2fa/setup', {
    _csrf: browser.csrf(setup),
    code: codeForStep(secret, stepFor(Date.now())),
  });
  assert.equal(done.statusCode, 302);
  assert.equal(done.headers.location, '/');
  return secret;
}

test('signed-out visitors are sent to the login page', async () => {
  await reset();
  const res = await newBrowser().get('/');
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/login');
});

test('wrong password and unknown email give the same message', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const wrong = await newBrowser().post('/login', { email: user.email, password: 'nope nope nope' });
  const unknown = await newBrowser().post('/login', { email: 'nobody@example.com', password: 'nope nope nope' });
  assert.equal(wrong.statusCode, 401);
  assert.equal(unknown.statusCode, 401);
  assert.match(wrong.body, /Wrong email or password/);
  assert.match(unknown.body, /Wrong email or password/);
});

test('first login forces 2FA setup, then reaches the household home page', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com', household: 'Antoniou', name: 'Polys' });
  const b = newBrowser();
  const setupPage = await (async () => { await passwordStep(b, user); return b.get('/2fa/setup'); })();
  assert.match(setupPage.body, /<svg/, 'QR code is drawn inline');
  assert.match(setupPage.body, /Set up two-factor login/);

  // Before 2FA is finished the home page stays closed.
  const early = await b.get('/');
  assert.equal(early.headers.location, '/2fa/setup');

  const secret = /class="secret">([A-Z2-7]+)</.exec(setupPage.body)[1];
  const bad = await b.post('/2fa/setup', { _csrf: b.csrf(setupPage), code: '000000' });
  assert.equal(bad.statusCode, 401);
  const ok = await b.post('/2fa/setup', { _csrf: b.csrf(setupPage), code: codeForStep(secret, stepFor(Date.now())) });
  assert.equal(ok.headers.location, '/');

  const home = await b.get('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Antoniou/);
  assert.match(home.body, /Polys/);

  const stored = (await ctx.pool.query('SELECT totp_secret, totp_enabled FROM users')).rows[0];
  assert.equal(stored.totp_enabled, true);
  assert.notEqual(stored.totp_secret, secret, 'the 2FA seed is stored encrypted');
  assert.equal(decrypt(stored.totp_secret, ctx.config.appKey), secret);
});

test('later logins need a fresh code; a used code cannot be replayed', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const first = newBrowser();
  const secret = await enrolAndLogin(first, user);
  const usedStep = stepFor(Date.now());

  const b = newBrowser();
  const login = await passwordStep(b, user);
  assert.equal(login.headers.location, '/2fa');
  const page = await b.get('/2fa');
  const csrf = b.csrf(page);

  const replay = await b.post('/2fa', { _csrf: csrf, code: codeForStep(secret, usedStep) });
  assert.equal(replay.statusCode, 401, 'the code used at setup is refused');
  const next = await b.post('/2fa', { _csrf: csrf, code: codeForStep(secret, usedStep + 1) });
  assert.equal(next.headers.location, '/');
  assert.equal((await b.get('/')).statusCode, 200);
});

test('five wrong codes end the login attempt', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  await enrolAndLogin(newBrowser(), user);
  const b = newBrowser();
  await passwordStep(b, user);
  const csrf = b.csrf(await b.get('/2fa'));
  let last;
  for (let i = 0; i < 5; i++) last = await b.post('/2fa', { _csrf: csrf, code: '111111' });
  assert.equal(last.statusCode, 302);
  assert.equal(last.headers.location, '/login');
  assert.equal((await b.get('/')).headers.location, '/login', 'session is gone');
});

test('five wrong passwords lock the account, even for the right password', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  for (let i = 0; i < 5; i++) await newBrowser().post('/login', { email: user.email, password: 'wrong wrong wrong' });
  const res = await newBrowser().post('/login', { email: user.email, password: user.password });
  assert.equal(res.statusCode, 401);
  assert.match(res.body, /Too many failed attempts/);
});

test('logout ends the session', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const b = newBrowser();
  await enrolAndLogin(b, user);
  const home = await b.get('/');
  const out = await b.post('/logout', { _csrf: b.csrf(home) });
  assert.equal(out.headers.location, '/login');
  assert.equal((await b.get('/')).headers.location, '/login');
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM sessions')).rows[0].n, 0);
});

test('cross-site and token-less posts are refused', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const b = newBrowser();
  await enrolAndLogin(b, user);

  const foreign = await b.post('/login', { email: user.email, password: user.password }, { origin: 'https://evil.example' });
  assert.equal(foreign.statusCode, 403);

  const noOrigin = await ctx.app.inject({
    method: 'POST', url: '/login',
    headers: { host: 'budget.test', 'content-type': 'application/x-www-form-urlencoded' },
    payload: `email=${user.email}&password=${user.password}`,
  });
  assert.equal(noOrigin.statusCode, 403);

  const noToken = await b.post('/logout', {});
  assert.equal(noToken.statusCode, 403);
  assert.equal((await b.get('/')).statusCode, 200, 'still signed in after the refused logout');
});

test('households cannot see each other', async () => {
  await reset();
  const a = await addUser(ctx.pool, { household: 'Family A', email: 'a@example.com', name: 'Alice' });
  const bUser = await addUser(ctx.pool, { household: 'Family B', email: 'b@example.com', name: 'Bob' });
  assert.deepEqual((await listMembers(ctx.pool, a.household_id)).map((m) => m.name), ['Alice']);
  assert.deepEqual((await listMembers(ctx.pool, bUser.household_id)).map((m) => m.name), ['Bob']);

  const browser = newBrowser();
  await enrolAndLogin(browser, bUser);
  const home = await browser.get('/');
  assert.match(home.body, /Family B/);
  assert.doesNotMatch(home.body, /Alice|Family A/);
});

test('security headers and cookie flags are set', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const b = newBrowser();
  const login = await b.get('/login');
  assert.match(login.headers['content-security-policy'], /default-src 'self'/);
  assert.match(login.headers['content-security-policy'], /script-src 'self'/);
  assert.match(login.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(login.headers['cache-control'], 'no-store');
  assert.equal(login.headers['x-content-type-options'], 'nosniff');

  const res = await b.post('/login', { email: user.email, password: user.password });
  const cookie = res.cookies.find((c) => c.name === 'sid');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, 'Lax');
});

test('with secure cookies on, the cookie is __Host- prefixed and Secure', async () => {
  const secure = await startApp({ config: testConfig({ cookieSecure: true }) });
  try {
    const user = await addUser(secure.pool, { email: 'a@example.com' });
    const b = new Browser(secure.app, { cookieName: '__Host-sid' });
    const res = await b.post('/login', { email: user.email, password: user.password });
    const cookie = res.cookies.find((c) => c.name === '__Host-sid');
    assert.ok(cookie, 'cookie uses the __Host- prefix');
    assert.equal(cookie.secure, true);
    assert.equal(cookie.path, '/');
    assert.match((await b.get('/login')).headers['strict-transport-security'], /max-age=31536000/);
  } finally {
    await secure.close();
  }
});

test('login attempts are rate limited per IP', async () => {
  const limited = await startApp({ config: testConfig({ loginRateMax: 3 }) });
  try {
    const b = new Browser(limited.app);
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await b.post('/login', { email: 'x@example.com', password: 'whatever whatever' })).statusCode);
    assert.deepEqual(codes, [401, 401, 401, 429, 429]);
  } finally {
    await limited.close();
  }
});

test('health check, static files and the service worker are served', async () => {
  const b = newBrowser();
  assert.equal((await b.get('/healthz')).json().status, 'ok');
  const privacy = await b.get('/privacy');
  assert.equal(privacy.statusCode, 200);
  assert.match(privacy.body, /Privacy notice/);
  assert.equal((await b.get('/terms')).statusCode, 200);
  const manifest = await b.get('/static/manifest.webmanifest');
  assert.equal(manifest.statusCode, 200);
  assert.equal(JSON.parse(manifest.body).display, 'standalone');
  assert.equal((await b.get('/static/icons/icon-192.png')).statusCode, 200);
  const sw = await b.get('/sw.js');
  assert.equal(sw.statusCode, 200);
  assert.match(sw.headers['content-type'], /javascript/);
  assert.equal((await b.get('/nothing-here')).statusCode, 404);
});

test('the 2FA seed and password hash never appear in a page', async () => {
  await reset();
  const user = await addUser(ctx.pool, { email: 'a@example.com' });
  const b = newBrowser();
  await enrolAndLogin(b, user);
  const home = (await b.get('/')).body;
  assert.doesNotMatch(home, /scrypt\$/);
  assert.doesNotMatch(home, /totp/i);
});

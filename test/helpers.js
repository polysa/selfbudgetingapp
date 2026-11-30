import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { buildApp } from '../src/server.js';
import { hashPassword } from '../src/auth/password.js';

export const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5433/budget_test';

export const testConfig = (overrides = {}) => ({
  databaseUrl,
  appKey: Buffer.alloc(32, 7),
  port: 0,
  host: '127.0.0.1',
  cookieSecure: false,
  trustProxy: false,
  appName: 'Test Budget',
  sessionIdleDays: 30,
  loginRateMax: 1000,
  ...overrides,
});

export async function freshDb() {
  const pool = createPool(databaseUrl);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  return pool;
}

export async function addUser(pool, { household = 'Test family', email, name = 'Tester', role = 'owner', password = 'correct horse battery' }) {
  let h = await pool.query('SELECT id FROM households WHERE name = $1', [household]);
  if (!h.rows[0]) h = await pool.query('INSERT INTO households (name) VALUES ($1) RETURNING id', [household]);
  const { rows } = await pool.query(
    'INSERT INTO users (household_id, email, name, role, password_hash) VALUES ($1, $2, $3, $4, $5) RETURNING id, household_id',
    [h.rows[0].id, email, name, role, await hashPassword(password)],
  );
  return { ...rows[0], email, password };
}

export async function startApp({ config = testConfig(), bankClient = null } = {}) {
  const pool = await freshDb();
  const app = await buildApp({ config, pool, bankClient });
  return { app, pool, config, close: async () => { await app.close(); await pool.end(); } };
}

// A tiny browser: keeps cookies and sends the same-site Origin header a real browser would.
export class Browser {
  constructor(app, { host = 'budget.test', cookieName = 'sid' } = {}) {
    this.app = app;
    this.host = host;
    this.cookieName = cookieName;
    this.jar = {};
  }

  headers(extra = {}) {
    const cookie = Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    return { host: this.host, origin: `http://${this.host}`, ...(cookie ? { cookie } : {}), ...extra };
  }

  async send(method, url, { form, headers } = {}) {
    const res = await this.app.inject({
      method,
      url,
      headers: this.headers(headers),
      ...(form ? { payload: new URLSearchParams(form).toString(), headers: { ...this.headers(headers), 'content-type': 'application/x-www-form-urlencoded' } } : {}),
    });
    for (const c of res.cookies) {
      if (c.value === '' || c.maxAge === 0 || (c.expires && c.expires < new Date())) delete this.jar[c.name];
      else this.jar[c.name] = c.value;
    }
    return res;
  }

  get(url, opts) { return this.send('GET', url, opts); }
  post(url, form, headers) { return this.send('POST', url, { form, headers }); }

  csrf(res) {
    return /name="_csrf" value="([^"]+)"/.exec(res.body)?.[1];
  }
}

// Signs a user in all the way (password, 2FA setup, code). Returns the 2FA secret.
export async function signIn(browser, user) {
  const { codeForStep, stepFor } = await import('../src/auth/totp.js');
  await browser.post('/login', { email: user.email, password: user.password });
  const setup = await browser.get('/2fa/setup');
  const secret = /class="secret">([A-Z2-7]+)</.exec(setup.body)[1];
  const done = await browser.post('/2fa/setup', { _csrf: browser.csrf(setup), code: codeForStep(secret, stepFor(Date.now())) });
  if (done.statusCode !== 302) throw new Error(`sign-in failed: ${done.statusCode}`);
  return secret;
}

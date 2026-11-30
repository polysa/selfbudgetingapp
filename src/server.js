import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import QRCode from 'qrcode';

import { burnPasswordTime, verifyPassword } from './auth/password.js';
import { decrypt, encrypt } from './auth/secrets.js';
import { createSession, destroySession, findSession } from './auth/sessions.js';
import { generateSecret, otpauthUri, verifyCode } from './auth/totp.js';
import { audit, listMembers } from './households.js';
import { page } from './views/layout.js';
import { codePage, homePage, loginPage, notFoundPage, privacyPage, setupPage, termsPage } from './views/pages.js';
import { registerBankRoutes } from './routes/bank.js';
import { registerTransactionRoutes } from './routes/transactions.js';
import { registerTransferRoutes } from './routes/transfers.js';
import { registerBudgetRoutes } from './routes/budget.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

const sameString = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export async function buildApp({ config, pool, logger = false, bankClient = null }) {
  const app = Fastify({ logger, trustProxy: config.trustProxy, bodyLimit: 100 * 1024 });
  const cookieName = config.cookieSecure ? '__Host-sid' : 'sid';

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: config.cookieSecure ? [] : null,
      },
    },
    hsts: config.cookieSecure ? { maxAge: 31536000 } : false,
    referrerPolicy: { policy: 'same-origin' },
  });
  await app.register(cookie);
  await app.register(formbody);
  await app.register(rateLimit, { global: false });
  await app.register(fastifyStatic, { root: publicDir, prefix: '/static/', maxAge: '1h' });

  const limitLogin = { config: { rateLimit: { max: config.loginRateMax, timeWindow: '1 minute' } } };

  // Authenticated pages must never be stored by the browser or a proxy.
  app.addHook('onSend', async (request, reply, payload) => {
    if (String(reply.getHeader('content-type') ?? '').startsWith('text/html')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  // Blocks cross-site form posts: the Origin (or Referer) must be this site.
  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'POST') return;
    const source = request.headers.origin ?? request.headers.referer;
    let host = null;
    try {
      host = source ? new URL(source).host : null;
    } catch {
      host = null;
    }
    if (!host || host !== request.host) {
      return reply.code(403).type('text/plain').send('Forbidden');
    }
  });

  // Loads the session from the cookie, if there is one.
  app.addHook('onRequest', async (request) => {
    const token = request.cookies[cookieName];
    request.sess = await findSession(pool, token, { idleDays: config.sessionIdleDays });
  });

  const render = (reply, request, { title, body, code = 200 }) => {
    const s = request.sess;
    return reply
      .code(code)
      .type('text/html; charset=utf-8')
      .send(
        page({
          title,
          appName: config.appName,
          user: s && !s.pending_2fa ? s : null,
          csrf: s?.csrf_token,
          body,
        }).toString(),
      );
  };

  const setSessionCookie = (reply, token, { persistent }) =>
    reply.setCookie(cookieName, token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      ...(persistent ? { maxAge: config.sessionIdleDays * 24 * 60 * 60 } : {}),
    });

  const clientInfo = (request) => ({ ip: request.ip, userAgent: request.headers['user-agent'] });

  // True when the posted form carries this session's token.
  const csrfOk = (request) => request.sess && sameString(request.body?._csrf ?? '', request.sess.csrf_token);

  async function startFullSession(request, reply, userId) {
    if (request.sess) await destroySession(pool, request.sess.session_id);
    const token = await createSession(pool, {
      userId,
      pending2fa: false,
      idleDays: config.sessionIdleDays,
      ...clientInfo(request),
    });
    setSessionCookie(reply, token, { persistent: true });
  }

  async function recordFailure(userId) {
    await pool.query(
      `UPDATE users
          SET locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END,
              failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END
        WHERE id = $1`,
      [userId, MAX_FAILURES, LOCK_MINUTES],
    );
  }

  const isLocked = async (userId) =>
    (await pool.query('SELECT 1 FROM users WHERE id = $1 AND locked_until > now()', [userId])).rowCount > 0;

  // ---------- public ----------

  app.get('/healthz', async (request, reply) => {
    await pool.query('SELECT 1');
    return reply.type('application/json').send({ status: 'ok' });
  });

  app.get('/privacy', async (request, reply) =>
    render(reply, request, { title: 'Privacy notice', body: privacyPage({ appName: config.appName, contactEmail: config.contactEmail }) }),
  );
  app.get('/terms', async (request, reply) =>
    render(reply, request, { title: 'Terms of use', body: termsPage({ appName: config.appName, contactEmail: config.contactEmail }) }),
  );

  app.get('/sw.js', async (request, reply) => {
    const body = await readFile(path.join(publicDir, 'sw.js'));
    return reply.type('application/javascript').header('Cache-Control', 'no-cache').send(body);
  });

  // ---------- login ----------

  app.get('/login', async (request, reply) => {
    if (request.sess && !request.sess.pending_2fa) return reply.redirect('/');
    return render(reply, request, { title: 'Log in', body: loginPage({}) });
  });

  app.post('/login', limitLogin, async (request, reply) => {
    const email = String(request.body?.email ?? '').trim().toLowerCase();
    const password = String(request.body?.password ?? '');
    const fail = (error) => render(reply, request, { title: 'Log in', code: 401, body: loginPage({ error, email }) });

    const { rows } = await pool.query('SELECT * FROM users WHERE lower(email) = $1', [email]);
    const user = rows[0];
    if (!user) {
      await burnPasswordTime(password);
      await audit(pool, { action: 'login_unknown_email', ip: request.ip });
      return fail('Wrong email or password.');
    }
    const locked = await isLocked(user.id);
    const valid = await verifyPassword(password, user.password_hash);
    if (locked) {
      await audit(pool, { householdId: user.household_id, userId: user.id, action: 'login_while_locked', ip: request.ip });
      return fail('Too many failed attempts. Try again in 15 minutes.');
    }
    if (!valid) {
      await recordFailure(user.id);
      await audit(pool, { householdId: user.household_id, userId: user.id, action: 'login_wrong_password', ip: request.ip });
      return fail('Wrong email or password.');
    }

    if (request.sess) await destroySession(pool, request.sess.session_id);
    const token = await createSession(pool, {
      userId: user.id,
      pending2fa: true,
      idleDays: config.sessionIdleDays,
      ...clientInfo(request),
    });
    setSessionCookie(reply, token, { persistent: false });
    return reply.redirect(user.totp_enabled ? '/2fa' : '/2fa/setup');
  });

  // ---------- two-factor ----------

  app.get('/2fa', async (request, reply) => {
    const s = request.sess;
    if (!s) return reply.redirect('/login');
    if (!s.pending_2fa) return reply.redirect('/');
    if (!s.totp_enabled) return reply.redirect('/2fa/setup');
    return render(reply, request, { title: 'Two-factor code', body: codePage({ csrf: s.csrf_token }) });
  });

  app.post('/2fa', limitLogin, async (request, reply) => {
    const s = request.sess;
    if (!s || !s.pending_2fa || !s.totp_enabled) return reply.redirect('/login');
    if (!csrfOk(request)) return reply.code(403).type('text/plain').send('Forbidden');

    const again = (error) =>
      render(reply, request, { title: 'Two-factor code', code: 401, body: codePage({ error, csrf: s.csrf_token }) });

    if (await isLocked(s.user_id)) {
      await destroySession(pool, s.session_id);
      return reply.redirect('/login');
    }
    const step = verifyCode(decrypt(s.totp_secret, config.appKey), request.body?.code ?? '', {
      lastStep: Number(s.totp_last_step),
    });
    if (step === null) {
      await recordFailure(s.user_id);
      await pool.query('UPDATE sessions SET attempts = attempts + 1 WHERE id = $1', [s.session_id]);
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: '2fa_failed', ip: request.ip });
      if (s.attempts + 1 >= MAX_FAILURES) {
        await destroySession(pool, s.session_id);
        return reply.redirect('/login');
      }
      return again('That code is not right. Try the newest code.');
    }
    // The conditional update makes a replayed or simultaneous use of one code fail.
    const used = await pool.query(
      `UPDATE users SET totp_last_step = $2, failed_logins = 0, locked_until = NULL
        WHERE id = $1 AND totp_last_step < $2`,
      [s.user_id, step],
    );
    if (used.rowCount === 0) return again('That code was already used. Wait for the next one.');

    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'login_success', ip: request.ip });
    await startFullSession(request, reply, s.user_id);
    return reply.redirect('/');
  });

  app.get('/2fa/setup', async (request, reply) => {
    const s = request.sess;
    if (!s) return reply.redirect('/login');
    if (!s.pending_2fa) return reply.redirect('/');
    if (s.totp_enabled) return reply.redirect('/2fa');

    let secret;
    if (s.totp_secret) {
      secret = decrypt(s.totp_secret, config.appKey);
    } else {
      secret = generateSecret();
      await pool.query('UPDATE users SET totp_secret = $2 WHERE id = $1', [s.user_id, encrypt(secret, config.appKey)]);
    }
    const uri = otpauthUri({ secret, account: s.email, issuer: config.appName });
    const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, width: 220 });
    return render(reply, request, { title: 'Set up two-factor', body: setupPage({ csrf: s.csrf_token, qrSvg, secret }) });
  });

  app.post('/2fa/setup', limitLogin, async (request, reply) => {
    const s = request.sess;
    if (!s || !s.pending_2fa || s.totp_enabled || !s.totp_secret) return reply.redirect('/login');
    if (!csrfOk(request)) return reply.code(403).type('text/plain').send('Forbidden');

    const secret = decrypt(s.totp_secret, config.appKey);
    const step = verifyCode(secret, request.body?.code ?? '', { lastStep: 0 });
    if (step === null) {
      await pool.query('UPDATE sessions SET attempts = attempts + 1 WHERE id = $1', [s.session_id]);
      if (s.attempts + 1 >= MAX_FAILURES) {
        await destroySession(pool, s.session_id);
        return reply.redirect('/login');
      }
      const uri = otpauthUri({ secret, account: s.email, issuer: config.appName });
      const qrSvg = await QRCode.toString(uri, { type: 'svg', margin: 1, width: 220 });
      return render(reply, request, {
        title: 'Set up two-factor',
        code: 401,
        body: setupPage({ error: 'That code is not right. Check the time on your phone and try again.', csrf: s.csrf_token, qrSvg, secret }),
      });
    }
    await pool.query(
      'UPDATE users SET totp_enabled = true, totp_last_step = $2, failed_logins = 0, locked_until = NULL WHERE id = $1',
      [s.user_id, step],
    );
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: '2fa_enabled', ip: request.ip });
    await startFullSession(request, reply, s.user_id);
    return reply.redirect('/');
  });

  // ---------- signed in ----------

  app.post('/logout', async (request, reply) => {
    const s = request.sess;
    if (s) {
      if (!csrfOk(request)) return reply.code(403).type('text/plain').send('Forbidden');
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'logout', ip: request.ip });
      await destroySession(pool, s.session_id);
    }
    reply.clearCookie(cookieName, { path: '/' });
    return reply.redirect('/login');
  });

  app.get('/', async (request, reply) => {
    const s = request.sess;
    if (!s) return reply.redirect('/login');
    if (s.pending_2fa) return reply.redirect(s.totp_enabled ? '/2fa' : '/2fa/setup');
    const members = await listMembers(pool, s.household_id);
    return render(reply, request, { title: 'Home', body: homePage({ user: s, members }) });
  });

  registerBankRoutes({ app, pool, config, bank: bankClient, render, csrfOk });
  registerTransactionRoutes({ app, pool, render, csrfOk });
  registerTransferRoutes({ app, pool, render, csrfOk });
  registerBudgetRoutes({ app, pool, render, csrfOk });

  app.setNotFoundHandler((request, reply) => render(reply, request, { title: 'Not found', code: 404, body: notFoundPage() }));

  app.setErrorHandler((error, request, reply) => {
    if (error.statusCode === 429) return reply.code(429).type('text/plain').send('Too many requests. Wait a minute and try again.');
    request.log.error(error);
    return reply.code(error.statusCode && error.statusCode < 500 ? error.statusCode : 500).type('text/plain').send('Something went wrong.');
  });

  return app;
}

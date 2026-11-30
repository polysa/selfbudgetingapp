import { beginConnection, completeConnection, ConnectError } from '../bank/connect.js';
import { BankApiError } from '../bank/client.js';
import { syncConnection } from '../bank/sync.js';
import { banksOf } from '../config.js';
import { audit } from '../households.js';
import { bankPage, bankRedirectPage } from '../views/bank.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ['personal', 'joint', 'card', 'cash', 'other'];

export function registerBankRoutes({ app, pool, config, bank, render, csrfOk }) {
  const forbidden = (reply) => reply.code(403).type('text/plain').send('Forbidden');

  // Returns the signed-in session, or sends the person to the right login step.
  const signedIn = (request, reply) => {
    const s = request.sess;
    if (!s) return void reply.redirect('/login');
    if (s.pending_2fa) return void reply.redirect(s.totp_enabled ? '/2fa' : '/2fa/setup');
    return s;
  };

  async function showPage(request, reply, { error = null, code = 200 } = {}) {
    const s = request.sess;
    const { rows: connections } = await pool.query(
      `SELECT * FROM bank_connections
        WHERE household_id = $1 AND status IN ('active', 'expired', 'revoked')
        ORDER BY created_at DESC`,
      [s.household_id],
    );
    const ids = connections.map((c) => c.id);
    const { rows: accounts } = ids.length
      ? await pool.query(
          `SELECT a.*, (SELECT count(*)::int FROM bank_transactions t WHERE t.account_id = a.id AND t.household_id = a.household_id) AS tx_count
             FROM accounts a WHERE a.household_id = $1 AND a.connection_id = ANY($2) ORDER BY a.created_at`,
          [s.household_id, ids],
        )
      : { rows: [] };
    for (const c of connections) c.accounts = accounts.filter((a) => a.connection_id === c.id);

    return render(reply, request, {
      title: 'Bank',
      code,
      body: bankPage({
        configured: Boolean(bank),
        notice: request.query?.notice,
        error,
        csrf: s.csrf_token,
        isOwner: s.role === 'owner',
        banks: banksOf(config).map((b, index) => ({
          ...b,
          index,
          connected: connections.some((c) => c.status === 'active' && c.aspsp_name === b.name),
        })),
        connections,
      }),
    });
  }

  const friendly = (err) =>
    err instanceof ConnectError ? err.message : err instanceof BankApiError ? `The bank service said no (${err.status}). ${err.code ?? ''}`.trim() : 'Something went wrong talking to the bank service.';

  app.get('/bank', async (request, reply) => {
    if (!signedIn(request, reply)) return;
    return showPage(request, reply);
  });

  app.post('/bank/connect', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner' || !bank) return forbidden(reply);
    const choices = banksOf(config);
    const picked = choices[Number(request.body?.bank ?? 0)];
    if (!picked || !/^\d+$/.test(String(request.body?.bank ?? '0'))) return forbidden(reply);
    try {
      const { url } = await beginConnection({ pool, client: bank, config, householdId: s.household_id, userId: s.user_id, bank: picked });
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'bank_connect_started', detail: picked.name, ip: request.ip });
      if (!/^https:\/\/[^\s"<>]+$/.test(url)) throw new ConnectError('The bank service returned an unexpected address.');
      // Not a redirect: browsers apply the form-action policy to redirects after a form post and would block it.
      // A link (and a Refresh header) is a normal navigation, so it is allowed.
      reply.header('Refresh', `0; url=${url}`);
      return render(reply, request, { title: 'Continue to your bank', body: bankRedirectPage({ url, bankName: picked.name }) });
    } catch (err) {
      request.log.error(err);
      return showPage(request, reply, { error: friendly(err), code: 422 });
    }
  });

  // The bank sends the person back here with ?code=...&state=...
  app.get('/bank/callback', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s || !bank) return;
    if (s.role !== 'owner') return forbidden(reply);
    const { code, state, error } = request.query ?? {};
    if (typeof state !== 'string' || state.length > 200) return reply.redirect('/bank?notice=expired');

    if (error || typeof code !== 'string' || !code) {
      await pool.query(
        "UPDATE bank_connections SET status = 'failed', state = NULL, last_error = $3 WHERE state = $1 AND household_id = $2 AND status = 'pending'",
        [state, s.household_id, 'The bank login was cancelled or refused.'],
      );
      return reply.redirect('/bank?notice=denied');
    }
    try {
      const connection = await completeConnection({ pool, client: bank, householdId: s.household_id, state, code });
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'bank_connected', detail: `accounts=${connection.accounts}`, ip: request.ip });
      await syncConnection({ pool, client: bank, connection, log: (m) => request.log.warn(m) });
      return reply.redirect('/bank?notice=connected');
    } catch (err) {
      request.log.error(err);
      if (err instanceof ConnectError && /expired|not started/.test(err.message)) return reply.redirect('/bank?notice=expired');
      return showPage(request, reply, { error: friendly(err), code: 422 });
    }
  });

  // Loads one of this household's connections from an :id path segment.
  async function ownConnection(request, s) {
    const id = request.params.id;
    if (!UUID.test(id)) return null;
    const { rows } = await pool.query('SELECT * FROM bank_connections WHERE id = $1 AND household_id = $2', [id, s.household_id]);
    return rows[0] ?? null;
  }

  app.post('/bank/sync/:id', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner' || !bank) return forbidden(reply);
    const connection = await ownConnection(request, s);
    if (!connection || connection.status !== 'active') return reply.redirect('/bank?notice=failed');
    const result = await syncConnection({ pool, client: bank, connection, log: (m) => request.log.warn(m) });
    return reply.redirect(result.error ? '/bank?notice=failed' : '/bank?notice=synced');
  });

  app.post('/bank/disconnect/:id', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner' || !bank) return forbidden(reply);
    const connection = await ownConnection(request, s);
    if (!connection) return reply.redirect('/bank?notice=failed');
    if (connection.session_id) {
      // Ask the bank to end the consent; if that fails we still stop using it.
      await bank.deleteSession(connection.session_id).catch((err) => request.log.warn(`deleteSession: ${err.message}`));
    }
    await pool.query("UPDATE bank_connections SET status = 'revoked' WHERE id = $1 AND household_id = $2", [connection.id, s.household_id]);
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'bank_disconnected', ip: request.ip });
    return reply.redirect('/bank?notice=disconnected');
  });

  app.post('/bank/accounts/:id', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner') return forbidden(reply);
    const name = String(request.body?.name ?? '').trim().slice(0, 60);
    const kind = String(request.body?.kind ?? '');
    if (!UUID.test(request.params.id) || !name || !KINDS.includes(kind)) return reply.redirect('/bank?notice=failed');
    await pool.query('UPDATE accounts SET name = $3, kind = $4 WHERE id = $1 AND household_id = $2', [request.params.id, s.household_id, name, kind]);
    return reply.redirect('/bank?notice=labelled');
  });
}

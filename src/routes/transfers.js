import { ensureCategories, listCategories } from '../categories.js';
import { currentMonth, validMonth } from '../budget.js';
import { audit } from '../households.js';
import {
  DEFAULT_WINDOW_DAYS,
  listMatchedTransfers,
  matchObviousTransfers,
  matchTransfer,
  suggestTransfers,
  TransferError,
  unmatchTransfer,
  WINDOWS,
} from '../transfers.js';
import { transfersPage } from '../views/transfers.js';

const NOTICES = {
  matched: 'Matched.',
  unmatched: 'Unmatched. Both payments are waiting for a category again.',
};

export function registerTransferRoutes({ app, pool, render, csrfOk, now = () => new Date() }) {
  const forbidden = (reply) => reply.code(403).type('text/plain').send('Forbidden');
  const signedIn = (request, reply) => {
    const s = request.sess;
    if (!s) return void reply.redirect('/login');
    if (s.pending_2fa) return void reply.redirect(s.totp_enabled ? '/2fa' : '/2fa/setup');
    return s;
  };
  // '' means every month; no month given means the current one.
  const monthOf = (value) => (value === 'all' ? '' : validMonth(value) ?? currentMonth(now()));
  const windowOf = (value) => (WINDOWS.includes(Number(value)) ? Number(value) : DEFAULT_WINDOW_DAYS);

  async function show(request, reply, s, { notice = null, error = null, code = 200 } = {}) {
    await ensureCategories(pool, s.household_id);
    const days = windowOf(request.query?.days ?? request.body?.days);
    const month = monthOf(request.query?.month ?? request.body?.month);
    const categories = await listCategories(pool, s.household_id);
    const defaultCategory = categories.find((c) => c.name === 'Between own accounts') ?? categories.find((c) => c.kind === 'transfer');
    return render(reply, request, {
      title: 'Transfers',
      code,
      body: transfersPage({
        csrf: s.csrf_token,
        pairs: await suggestTransfers(pool, s.household_id, { days, month: month || null }),
        matched: await listMatchedTransfers(pool, s.household_id, 30, { month: month || null }),
        categories,
        defaultCategoryId: defaultCategory?.id,
        days,
        month,
        notice,
        error,
      }),
    });
  }

  app.get('/transfers', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    const n = request.query?.n;
    let notice = Object.hasOwn(NOTICES, request.query?.notice ?? '') ? NOTICES[request.query.notice] : null;
    if (request.query?.notice === 'all' && /^\d{1,5}$/.test(n ?? '')) notice = `${Number(n)} ${Number(n) === 1 ? 'transfer' : 'transfers'} matched.`;
    return show(request, reply, s, { notice });
  });

  app.post('/transfers/match', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    try {
      await matchTransfer(pool, s.household_id, {
        outId: request.body?.out_id,
        inId: request.body?.in_id,
        categoryId: request.body?.category_id ?? null,
      });
    } catch (err) {
      if (!(err instanceof TransferError)) throw err;
      return show(request, reply, s, { error: err.message, code: 422 });
    }
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'transfer_matched', ip: request.ip });
    return reply.redirect(`/transfers?notice=matched&days=${windowOf(request.body?.days)}&month=${monthOf(request.body?.month) || 'all'}`);
  });

  app.post('/transfers/match-all', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    const month = monthOf(request.body?.month);
    const n = await matchObviousTransfers(pool, s.household_id, { month: month || null });
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'transfers_matched_all', detail: `n=${n}`, ip: request.ip });
    return reply.redirect(`/transfers?notice=all&n=${n}&month=${month || 'all'}`);
  });

  app.post('/transfers/:id/unmatch', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    if (!(await unmatchTransfer(pool, s.household_id, request.params.id))) return reply.code(404).type('text/plain').send('Not found');
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'transfer_unmatched', ip: request.ip });
    return reply.redirect('/transfers?notice=unmatched');
  });
}

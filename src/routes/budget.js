import { BudgetError, currentMonth, monthSummary, monthTrend, planEditor, savePlan, spendByDay, todayIso, validMonth } from '../budget.js';
import { addCashEntry, CashError, deleteCashEntry, listCashEntries } from '../cash.js';
import { ensureCategories, listCategories } from '../categories.js';
import { audit } from '../households.js';
import { budgetPage, cashPage, planPage } from '../views/budget.js';

export function registerBudgetRoutes({ app, pool, render, csrfOk, now = () => new Date() }) {
  const forbidden = (reply) => reply.code(403).type('text/plain').send('Forbidden');
  const signedIn = (request, reply) => {
    const s = request.sess;
    if (!s) return void reply.redirect('/login');
    if (s.pending_2fa) return void reply.redirect(s.totp_enabled ? '/2fa' : '/2fa/setup');
    return s;
  };

  app.get('/budget', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    await ensureCategories(pool, s.household_id);
    const month = validMonth(request.query?.month) ?? currentMonth(now());
    const today = todayIso(now());
    const daysInMonth = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
    const upTo = today.slice(0, 7) === month ? Number(today.slice(8, 10)) : today.slice(0, 7) > month ? daysInMonth : 0;
    const summary = await monthSummary(pool, s.household_id, month);
    // With a plan, the pace line follows only the categories that have one, so it is comparable with the plan.
    const planned = summary.expense.flatMap((g) => g.items).filter((i) => i.hasPlan).map((i) => i.id);
    return render(reply, request, {
      title: 'Budget',
      body: budgetPage({
        summary,
        trend: await monthTrend(pool, s.household_id, month),
        daily: await spendByDay(pool, s.household_id, month, summary.hasAnyPlan && planned.length ? planned : null),
        upTo,
        csrf: s.csrf_token,
        isOwner: s.role === 'owner',
      }),
    });
  });

  async function showPlan(request, reply, s, { month, error = null, saved = null, code = 200 }) {
    await ensureCategories(pool, s.household_id);
    return render(reply, request, {
      title: 'Plan',
      code,
      body: planPage({
        month,
        rows: await planEditor(pool, s.household_id, month),
        csrf: s.csrf_token,
        error,
        saved,
        suggest: request.query?.suggest === '1',
      }),
    });
  }

  app.get('/budget/plan', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (s.role !== 'owner') return forbidden(reply);
    const month = validMonth(request.query?.month) ?? currentMonth(now());
    const saved = /^\d{1,3}$/.test(request.query?.saved ?? '') ? Number(request.query.saved) : null;
    return showPlan(request, reply, s, { month, saved });
  });

  app.post('/budget/plan', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner') return forbidden(reply);
    const month = validMonth(request.body?.month);
    if (!month) return reply.redirect('/budget/plan');
    const amounts = {};
    for (const [key, value] of Object.entries(request.body ?? {})) {
      const m = /^a_(\d+)$/.exec(key);
      if (m) amounts[m[1]] = value;
    }
    try {
      const changed = await savePlan(pool, s.household_id, month, amounts);
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'budget_plan_saved', detail: `month=${month} changed=${changed}`, ip: request.ip });
      return reply.redirect(`/budget/plan?month=${month}&saved=${changed}`);
    } catch (err) {
      if (!(err instanceof BudgetError)) throw err;
      return showPlan(request, reply, s, { month, error: err.message, code: 422 });
    }
  });

  async function showCash(request, reply, s, { error = null, added = false, form = {}, code = 200 } = {}) {
    await ensureCategories(pool, s.household_id);
    const categories = (await listCategories(pool, s.household_id)).filter((c) => c.kind === 'expense' || c.kind === 'income');
    return render(reply, request, {
      title: 'Add a payment',
      code,
      body: cashPage({
        csrf: s.csrf_token,
        categories,
        today: todayIso(now()),
        entries: await listCashEntries(pool, s.household_id),
        error,
        added,
        form,
      }),
    });
  }

  app.get('/cash', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    return showCash(request, reply, s, { added: request.query?.added === '1' });
  });

  app.post('/cash', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    try {
      const b = request.body ?? {};
      await addCashEntry(pool, s.household_id, s.user_id, { ...b, categoryId: b.category_id ?? b.categoryId }, now());
    } catch (err) {
      if (!(err instanceof CashError)) throw err;
      return showCash(request, reply, s, { error: err.message, form: request.body ?? {}, code: 422 });
    }
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'manual_payment_added', ip: request.ip });
    return reply.redirect('/cash?added=1');
  });

  app.post('/cash/:id/delete', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    if (!(await deleteCashEntry(pool, s.household_id, request.params.id))) return reply.code(404).type('text/plain').send('Not found');
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'manual_payment_deleted', ip: request.ip });
    return reply.redirect('/cash');
  });
}

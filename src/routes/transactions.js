import {
  addCategory,
  addRule,
  categoriseTransaction,
  CategoryError,
  deleteRule,
  ensureCategories,
  listCategories,
  listRules,
  previewPattern,
  setShiftDay,
} from '../categories.js';
import { audit } from '../households.js';
import { countObviousTransfers } from '../transfers.js';
import { categoriesPage, rulesPage, transactionsPage } from '../views/transactions.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 50;

// Only ever go back to this app's own transactions list.
const safeBack = (value) => (typeof value === 'string' && /^\/transactions(\?[A-Za-z0-9=&_%.-]{0,200})?$/.test(value) ? value : '/transactions');

export function registerTransactionRoutes({ app, pool, render, csrfOk }) {
  const forbidden = (reply) => reply.code(403).type('text/plain').send('Forbidden');

  const signedIn = (request, reply) => {
    const s = request.sess;
    if (!s) return void reply.redirect('/login');
    if (s.pending_2fa) return void reply.redirect(s.totp_enabled ? '/2fa' : '/2fa/setup');
    return s;
  };

  app.get('/transactions', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    const q = request.query ?? {};
    const filters = {
      show: q.show === 'all' ? 'all' : 'todo',
      month: /^\d{4}-\d{2}$/.test(q.month ?? '') ? q.month : '',
      account: UUID.test(q.account ?? '') ? q.account : '',
      category: /^\d{1,12}$/.test(q.category ?? '') ? q.category : '',
    };
    const pageNo = Math.min(Math.max(Number.parseInt(q.page, 10) || 1, 1), 1000);

    await ensureCategories(pool, s.household_id);
    const where = ['t.household_id = $1'];
    const params = [s.household_id];
    if (filters.show === 'todo') where.push('t.category_id IS NULL');
    if (filters.month) {
      params.push(filters.month);
      where.push(`to_char(t.booking_date, 'YYYY-MM') = $${params.length}`);
    }
    if (filters.account) {
      params.push(filters.account);
      where.push(`t.account_id = $${params.length}`);
    }
    if (filters.category) {
      params.push(filters.category);
      where.push(`t.category_id = $${params.length}`);
    }
    params.push(PAGE_SIZE + 1, (pageNo - 1) * PAGE_SIZE);
    const { rows } = await pool.query(
      `SELECT t.*, a.name AS account_name
         FROM bank_transactions t JOIN accounts a ON a.id = t.account_id
        WHERE ${where.join(' AND ')}
        ORDER BY t.booking_date DESC, t.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const hasMore = rows.length > PAGE_SIZE;
    const [categories, accounts, months, todo] = await Promise.all([
      listCategories(pool, s.household_id),
      pool.query('SELECT id, name FROM accounts WHERE household_id = $1 ORDER BY created_at', [s.household_id]).then((r) => r.rows),
      pool
        .query("SELECT DISTINCT to_char(booking_date, 'YYYY-MM') AS m FROM bank_transactions WHERE household_id = $1 ORDER BY m DESC LIMIT 24", [s.household_id])
        .then((r) => r.rows.map((x) => x.m)),
      pool.query('SELECT count(*)::int AS n FROM bank_transactions WHERE household_id = $1 AND category_id IS NULL', [s.household_id]).then((r) => r.rows[0].n),
    ]);

    const here = new URLSearchParams(Object.entries({ ...filters, ...(pageNo > 1 ? { page: pageNo } : {}) }).filter(([k, v]) => v !== '' && !(k === 'show' && v === 'todo')));
    return render(reply, request, {
      title: 'Transactions',
      body: transactionsPage({
        csrf: s.csrf_token,
        rows: rows.slice(0, PAGE_SIZE),
        categories,
        accounts,
        months,
        filters,
        categoryName: filters.category
          ? (await pool.query('SELECT name FROM categories WHERE id = $1 AND household_id = $2', [filters.category, s.household_id])).rows[0]?.name ?? null
          : null,
        todoCount: todo,
        transferHint: await countObviousTransfers(pool, s.household_id),
        saved: q.saved === '1',
        noRule: q.norule === '1',
        others: Math.min(Number.parseInt(q.others, 10) || 0, 100000),
        page: pageNo,
        hasMore,
        back: here.toString() ? `/transactions?${here}` : '/transactions',
      }),
    });
  });

  app.post('/transactions/:id/category', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    const result = await categoriseTransaction(pool, s.household_id, {
      txId: request.params.id,
      categoryId: request.body?.category_id ?? '',
      makeRule: request.body?.make_rule === '1',
      rulePattern: request.body?.rule_pattern ?? null,
      userId: s.user_id,
    });
    if (!result) return reply.code(404).type('text/plain').send('Not found');
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'transaction_categorised', detail: `tx=${request.params.id}`, ip: request.ip });
    const back = safeBack(request.body?.back);
    const sep = back.includes('?') ? '&' : '?';
    return reply.redirect(`${back}${sep}saved=1&others=${result.others}${result.ruleRefused ? '&norule=1' : ''}#top`);
  });

  app.get('/categories', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    await ensureCategories(pool, s.household_id);
    return render(reply, request, {
      title: 'Categories',
      body: categoriesPage({
        csrf: s.csrf_token,
        isOwner: s.role === 'owner',
        categories: await listCategories(pool, s.household_id),
        added: request.query?.added ?? '',
      }),
    });
  });

  app.post('/categories', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner') return forbidden(reply);
    try {
      await addCategory(pool, s.household_id, request.body ?? {});
      return reply.redirect('/categories?added=1');
    } catch (err) {
      if (!(err instanceof CategoryError)) throw err;
      return render(reply, request, {
        title: 'Categories',
        code: 422,
        body: categoriesPage({
          csrf: s.csrf_token,
          isOwner: true,
          categories: await listCategories(pool, s.household_id),
          error: err.message,
        }),
      });
    }
  });

  async function showRules(request, reply, s, { error = null, code = 200, form = {} } = {}) {
    await ensureCategories(pool, s.household_id);
    const q = String(form.pattern ?? request.query?.q ?? '').slice(0, 80);
    const added = /^\d{1,6}$/.test(request.query?.added ?? '') ? Number(request.query.added) : null;
    return render(reply, request, {
      title: 'Rules',
      code,
      body: rulesPage({
        csrf: s.csrf_token,
        rules: await listRules(pool, s.household_id),
        categories: await listCategories(pool, s.household_id),
        deleted: request.query?.deleted === '1',
        added,
        error,
        q,
        preview: q ? await previewPattern(pool, s.household_id, q) : null,
        categoryId: form.category_id ?? '',
      }),
    });
  }

  app.post('/categories/:id/shift', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request) || s.role !== 'owner') return forbidden(reply);
    try {
      if (!(await setShiftDay(pool, s.household_id, request.params.id, request.body?.shift_day))) return reply.code(404).type('text/plain').send('Not found');
    } catch (err) {
      if (!(err instanceof CategoryError)) throw err;
      return render(reply, request, {
        title: 'Categories',
        code: 422,
        body: categoriesPage({ csrf: s.csrf_token, isOwner: true, categories: await listCategories(pool, s.household_id), error: err.message }),
      });
    }
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'category_shift_set', detail: `category=${request.params.id}`, ip: request.ip });
    return reply.redirect('/categories?added=2');
  });

  app.get('/rules', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    return showRules(request, reply, s);
  });

  app.post('/rules', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    try {
      const n = await addRule(pool, s.household_id, { pattern: request.body?.pattern, categoryId: request.body?.category_id, userId: s.user_id });
      await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'rule_added', detail: `n=${n}`, ip: request.ip });
      return reply.redirect(`/rules?added=${n}`);
    } catch (err) {
      if (!(err instanceof CategoryError)) throw err;
      return showRules(request, reply, s, { error: err.message, code: 422, form: request.body ?? {} });
    }
  });

  app.post('/rules/:id/delete', async (request, reply) => {
    const s = signedIn(request, reply);
    if (!s) return;
    if (!csrfOk(request)) return forbidden(reply);
    if (!(await deleteRule(pool, s.household_id, request.params.id))) return reply.code(404).type('text/plain').send('Not found');
    await audit(pool, { householdId: s.household_id, userId: s.user_id, action: 'rule_deleted', detail: `rule=${request.params.id}`, ip: request.ip });
    return reply.redirect('/rules?deleted=1');
  });
}

import { html } from './html.js';
import { suggestPattern } from '../categories.js';

const money = (amount, currency) =>
  `${Number(amount).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

// Categories grouped under their headings, in list order.
function groupOf(categories) {
  const groups = [];
  for (const c of categories) {
    let g = groups.find((x) => x.name === c.grp);
    if (!g) groups.push((g = { name: c.grp, items: [] }));
    g.items.push(c);
  }
  return groups;
}

const query = (filters, extra = {}) => {
  const p = new URLSearchParams();
  const all = { ...filters, ...extra };
  for (const [k, v] of Object.entries(all)) {
    if (v === '' || v == null) continue;
    if (k === 'page' && Number(v) <= 1) continue;
    if (k === 'show' && v === 'todo') continue;
    p.set(k, v);
  }
  const s = p.toString();
  return s ? `?${s}` : '';
};

export function transactionsPage({ csrf, rows, categories, accounts, months, filters, categoryName = null, todoCount, transferHint = 0, saved, others, page, hasMore, back }) {
  const groups = groupOf(categories);
  return html`<h1 id="top">Transactions</h1>
${saved ? html`<p class="ok" role="status">Saved.${others > 0 ? ` ${others} similar ${others === 1 ? 'payment was' : 'payments were'} categorised too.` : ''}</p>` : ''}
${transferHint > 0 ? html`<p class="card"><a href="/transfers">${transferHint} possible ${transferHint === 1 ? 'transfer' : 'transfers'} between your own accounts to match</a></p>` : ''}
<p class="muted">${todoCount === 0 ? 'Everything is categorised.' : `${todoCount} waiting for a category.`}</p>
${categoryName ? html`<p class="card">Category: <strong>${categoryName}</strong> · <a href="/transactions${query({ ...filters, category: '' })}">show all categories</a></p>` : ''}
<form method="get" action="/transactions" class="filters">
  ${filters.category ? html`<input type="hidden" name="category" value="${filters.category}">` : ''}
  <label>Show
    <select name="show">
      <option value="todo" ${filters.show === 'todo' ? 'selected' : ''}>Waiting for a category</option>
      <option value="all" ${filters.show === 'all' ? 'selected' : ''}>Everything</option>
    </select>
  </label>
  <label>Month
    <select name="month">
      <option value="">All months</option>
      ${months.map((m) => html`<option value="${m}" ${filters.month === m ? 'selected' : ''}>${m}</option>`)}
    </select>
  </label>
  <label>Account
    <select name="account">
      <option value="">All accounts</option>
      ${accounts.map((a) => html`<option value="${a.id}" ${filters.account === a.id ? 'selected' : ''}>${a.name}</option>`)}
    </select>
  </label>
  <button type="submit" class="secondary">Show</button>
</form>
${rows.length === 0 ? html`<section class="card"><p>Nothing to show here.</p></section>` : ''}
${rows.map((t) => {
  const pattern = suggestPattern(t);
  return html`<form method="post" action="/transactions/${t.id}/category" class="card tx" id="t${t.id}">
  <input type="hidden" name="_csrf" value="${csrf}">
  <input type="hidden" name="back" value="${back}">
  <div class="tx-top">
    <span class="muted">${t.booking_date} · ${t.account_name}</span>
    <strong class="${Number(t.amount) < 0 ? 'out' : 'in'}">${money(t.amount, t.currency)}</strong>
  </div>
  <div class="tx-what">${t.counterparty || t.description || '(no description)'}</div>
  ${t.counterparty && t.description ? html`<div class="muted tx-desc">${t.description}</div>` : ''}
  <div class="tx-set">
    <select name="category_id" aria-label="Category">
      <option value="">${t.category_id ? 'No category' : 'Choose a category…'}</option>
      ${groups.map((g) => html`<optgroup label="${g.name}">${g.items.map((c) => html`<option value="${c.id}" ${String(t.category_id) === String(c.id) ? 'selected' : ''}>${c.name}</option>`)}</optgroup>`)}
    </select>
    <button type="submit">Save</button>
  </div>
  ${pattern.length >= 3
    ? html`<label class="check"><input type="checkbox" name="make_rule" value="1" checked> Do the same for anything matching “${pattern}”</label>`
    : ''}
  ${t.category_id ? html`<p class="muted tx-by">${t.categorised_by === 'rule' ? 'Filled in by a rule' : 'Set by hand'}</p>` : ''}
</form>`;
})}
<p class="row">
  ${page > 1 ? html`<a class="button secondary" href="/transactions${query(filters, { page: page - 1 })}">Newer</a>` : ''}
  ${hasMore ? html`<a class="button secondary" href="/transactions${query(filters, { page: page + 1 })}">Older</a>` : ''}
</p>
<p class="muted"><a href="/transfers">Transfers</a> · <a href="/categories">Categories</a> · <a href="/rules">Rules</a></p>`;
}

export function categoriesPage({ csrf, isOwner, categories, error, added }) {
  const groups = groupOf(categories);
  return html`<h1>Categories</h1>
${added ? html`<p class="ok" role="status">Category added.</p>` : ''}
${error ? html`<p class="error" role="alert">${error}</p>` : ''}
${groups.map(
  (g) => html`<section class="card"><h2>${g.name}</h2>
  <ul>${g.items.map((c) => html`<li>${c.name} <span class="muted">· ${c.kind}${c.uses ? ` · ${c.uses} payments` : ''}</span></li>`)}</ul></section>`,
)}
${isOwner
  ? html`<section class="card"><h2>Add a category</h2>
  <form method="post" action="/categories">
    <input type="hidden" name="_csrf" value="${csrf}">
    <label>Name <input name="name" maxlength="40" required></label>
    <label>Heading <input name="grp" maxlength="40" list="headings" required placeholder="Everyday"></label>
    <datalist id="headings">${groups.map((g) => html`<option value="${g.name}">`)}</datalist>
    <label>Kind
      <select name="kind">
        <option value="expense">Expense (counts in the budget)</option>
        <option value="income">Income</option>
        <option value="transfer">Money move (between own accounts, card payments)</option>
        <option value="ignore">Not household (left out of the budget)</option>
      </select>
    </label>
    <button type="submit">Add</button>
  </form></section>`
  : html`<p class="muted">Only an owner can add categories.</p>`}
<p class="muted"><a href="/transactions">Back to transactions</a></p>`;
}

export function rulesPage({ csrf, rules, deleted }) {
  return html`<h1>Rules</h1>
${deleted ? html`<p class="ok" role="status">Rule removed. Lines it already categorised keep their category.</p>` : ''}
<p class="muted">A rule fills in the category of new payments whose counterparty or description contains the words below. Rules are created when you tick “Do the same…” while categorising.</p>
${rules.length === 0 ? html`<section class="card"><p>No rules yet.</p></section>` : ''}
${rules.map(
  (r) => html`<form method="post" action="/rules/${r.id}/delete" class="card tx">
  <input type="hidden" name="_csrf" value="${csrf}">
  <div class="tx-what">“${r.pattern}” → <strong>${r.category}</strong></div>
  <div class="muted">Matches ${r.matches} payments so far</div>
  <button type="submit" class="danger">Remove rule</button>
</form>`,
)}
<p class="muted"><a href="/transactions">Back to transactions</a></p>`;
}

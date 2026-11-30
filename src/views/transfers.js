import { html } from './html.js';
import { WINDOWS } from '../transfers.js';

const money = (amount, currency) =>
  `${Number(amount).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

function groupOf(categories) {
  const groups = [];
  for (const c of categories) {
    let g = groups.find((x) => x.name === c.grp);
    if (!g) groups.push((g = { name: c.grp, items: [] }));
    g.items.push(c);
  }
  return groups;
}

const leg = (date, account, counterparty, description) => html`<div class="leg">
  <span class="muted">${date} · ${account}</span>
  <div class="tx-what">${counterparty || description || '(no description)'}</div>
  ${counterparty && description ? html`<div class="muted tx-desc">${description}</div>` : ''}
</div>`;

export function transfersPage({ csrf, pairs, matched, categories, defaultCategoryId, days, month, notice, error }) {
  const groups = groupOf(categories);
  const obvious = pairs.filter((p) => p.unique).length;
  return html`<h1>Transfers between your accounts</h1>
${notice ? html`<p class="ok" role="status">${notice}</p>` : ''}
${error ? html`<p class="error" role="alert">${error}</p>` : ''}
<p class="muted">Money you move between your own accounts shows up twice: once going out, once coming in. Only payments you have already put in <strong>Between own accounts</strong> (or another money-move category) are listed here, so categorise both sides on <a href="/transactions">Transactions</a> first. An outgoing payment you put in an expense category such as Savings and ETF is also listed when its incoming side is marked as a transfer.</p>
<form method="get" action="/transfers" class="filters">
  <label>Month
    <input type="month" name="month" value="${month}">
  </label>
  <a class="button secondary" href="/transfers?month=all&days=${days}">All months</a>
  <label>Look for matches within
    <select name="days">${WINDOWS.map((d) => html`<option value="${d}" ${days === d ? 'selected' : ''}>${d} days</option>`)}</select>
  </label>
  <button type="submit" class="secondary">Show</button>
</form>
${obvious > 0
  ? html`<form method="post" action="/transfers/match-all" class="card">
  <input type="hidden" name="_csrf" value="${csrf}">
  <input type="hidden" name="month" value="${month || 'all'}">
  <p><strong>${obvious}</strong> ${obvious === 1 ? 'pair has' : 'pairs have'} exactly one possible match each.</p>
  <button type="submit">Match ${obvious === 1 ? 'it' : `all ${obvious}`} as moves between accounts</button>
</form>`
  : ''}
<h2>Possible matches</h2>
${pairs.length === 0 ? html`<section class="card"><p>No marked pairs found${month ? ` for ${month}` : ''}. Put both sides of a move in Between own accounts on the Transactions page, then come back.</p></section>` : ''}
${pairs.map(
  (p) => html`<form method="post" action="/transfers/match" class="card tx">
  <input type="hidden" name="_csrf" value="${csrf}">
  <input type="hidden" name="out_id" value="${p.o_id}">
  <input type="hidden" name="in_id" value="${p.i_id}">
  <input type="hidden" name="days" value="${days}">
  <input type="hidden" name="month" value="${month || 'all'}">
  <div class="tx-top"><strong>${money(-p.out_amount, p.currency)}</strong><span class="muted">${p.days_apart === 0 ? 'same day' : `${p.days_apart} ${p.days_apart === 1 ? 'day' : 'days'} apart`}</span></div>
  <div class="pair">
    ${leg(p.o_date, `out of ${p.o_account}`, p.o_counterparty, p.o_description)}
    ${leg(p.i_date, `into ${p.i_account}`, p.i_counterparty, p.i_description)}
  </div>
  ${p.o_category ? html`<p class="muted">The outgoing payment is currently in: ${p.o_category}.</p>` : ''}
  ${p.unique ? '' : html`<p class="muted">More than one payment could match this one. Check that these are the right two.</p>`}
  <div class="tx-set">
    <select name="category_id" aria-label="How it counts">
      ${groups.map((g) => html`<optgroup label="${g.name}">${g.items.map((c) => html`<option value="${c.id}" ${String(c.id) === String(p.o_category_kind === 'expense' || p.o_category_kind === 'transfer' ? p.o_category_id : defaultCategoryId) ? 'selected' : ''}>${c.name}</option>`)}</optgroup>`)}
    </select>
    <button type="submit">Match</button>
  </div>
</form>`,
)}
<h2>Matched</h2>
${matched.length === 0 ? html`<p class="muted">Nothing matched yet.</p>` : ''}
${matched.map(
  (m) => html`<form method="post" action="/transfers/${m.transfer_id}/unmatch" class="card tx">
  <input type="hidden" name="_csrf" value="${csrf}">
  <div class="tx-top"><strong>${money(m.amount, m.currency)}</strong><span class="muted">${m.out_date}</span></div>
  <div class="tx-what">${m.out_account} → ${m.in_account}</div>
  <div class="muted">Counts as: ${m.category ?? 'no category'}</div>
  <button type="submit" class="danger">Unmatch</button>
</form>`,
)}
<p class="muted"><a href="/transactions">Back to transactions</a></p>`;
}

import { html } from './html.js';
import { shiftMonth } from '../budget.js';

const money = (n) => Number(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (m) => `${MONTH_NAMES[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

function groupOf(categories) {
  const groups = [];
  for (const c of categories) {
    let g = groups.find((x) => x.name === c.grp);
    if (!g) groups.push((g = { name: c.grp, items: [] }));
    g.items.push(c);
  }
  return groups;
}

const row = (item, month, isIncome) => {
  const over = !isIncome && item.hasPlan && item.actual > item.planned;
  const left = item.planned - item.actual;
  return html`<div class="brow">
  <div class="brow-top">
    <a href="/transactions?show=all&month=${month}&category=${item.id}">${item.name}</a>
    <span class="${over ? 'over-text' : ''}">${money(item.actual)}${item.hasPlan ? html` <span class="muted">of ${money(item.planned)}</span>` : ''}</span>
  </div>
  ${item.hasPlan && item.planned > 0
    ? html`<progress class="${over ? 'over' : ''}" max="${item.planned}" value="${Math.min(Math.max(item.actual, 0), item.planned)}" aria-label="${item.name}"></progress>
  <div class="muted brow-note">${isIncome ? (left > 0 ? `${money(left)} still to come` : 'received') : over ? `${money(-left)} over` : `${money(left)} left`}</div>`
    : ''}
</div>`;
};

export function budgetPage({ summary, csrf, isOwner }) {
  const { month, totals, waiting } = summary;
  const nav = html`<div class="monthnav">
  <a class="button secondary" href="/budget?month=${shiftMonth(month, -1)}">‹ ${monthLabel(shiftMonth(month, -1)).split(' ')[0]}</a>
  <h1>${monthLabel(month)}</h1>
  <a class="button secondary" href="/budget?month=${shiftMonth(month, 1)}">${monthLabel(shiftMonth(month, 1)).split(' ')[0]} ›</a>
</div>`;
  const hasData = summary.income.length + summary.expense.length > 0;
  return html`${nav}
${waiting.count > 0
  ? html`<p class="card warn"><a href="/transactions?month=${month}">${waiting.count} ${waiting.count === 1 ? 'payment' : 'payments'} from this month (${money(waiting.out)} out) not categorised yet</a>. They are not counted below.</p>`
  : ''}
<section class="card totals">
  <div><span class="muted">Income</span><strong>${money(totals.actualIncome)}</strong>${totals.plannedIncome > 0 ? html`<span class="muted">of ${money(totals.plannedIncome)}</span>` : ''}</div>
  <div><span class="muted">Spent</span><strong>${money(totals.actualSpend)}</strong>${totals.plannedSpend > 0 ? html`<span class="muted">of ${money(totals.plannedSpend)}</span>` : ''}</div>
  <div><span class="muted">Left so far</span><strong class="${totals.actualLeft < 0 ? 'over-text' : ''}">${money(totals.actualLeft)}</strong>${summary.hasAnyPlan ? html`<span class="muted">plan ${money(totals.plannedLeft)}</span>` : ''}</div>
</section>
${!summary.hasAnyPlan
  ? html`<p class="card"><a href="/budget/plan?month=${month}">Set your monthly plan</a> to see planned against actual for each category.</p>`
  : ''}
${!hasData ? html`<section class="card"><p>Nothing in ${monthLabel(month)} yet. Categorise payments on the <a href="/transactions">Transactions</a> page, or add one with <a href="/cash">Add</a>.</p></section>` : ''}
${summary.income.length
  ? html`<h2>Income</h2>${summary.income.map((g) => html`<section class="card">${g.items.map((i) => row(i, month, true))}</section>`)}`
  : ''}
${summary.expense.length ? html`<h2>Spending</h2>` : ''}
${summary.expense.map(
  (g) => html`<section class="card"><h3>${g.name}<span class="muted gtotal">${money(g.actual)}${g.planned > 0 ? ` of ${money(g.planned)}` : ''}</span></h3>${g.items.map((i) => row(i, month, false))}</section>`,
)}
${summary.leftOut.length
  ? html`<h2>Left out of the budget</h2><section class="card"><ul>${summary.leftOut.map(
      (o) => html`<li>${o.name} <span class="muted">· ${o.lines} ${o.lines === 1 ? 'line' : 'lines'}, net ${money(o.net)}${o.kind === 'transfer' ? ' (money moves between your own accounts)' : ''}</span></li>`,
    )}</ul></section>`
  : ''}
<p class="row">
  ${isOwner ? html`<a class="button secondary" href="/budget/plan?month=${month}">Edit the plan</a>` : ''}
  <a class="button secondary" href="/cash">Add a payment</a>
</p>`;
}

export function planPage({ month, rows, csrf, error, saved, suggest }) {
  const groups = groupOf(rows);
  return html`<h1>Plan</h1>
${saved !== null && saved !== undefined ? html`<p class="ok" role="status">${saved === 0 ? 'Nothing changed.' : `Saved ${saved} ${saved === 1 ? 'amount' : 'amounts'}.`}</p>` : ''}
${error ? html`<p class="error" role="alert">${error}</p>` : ''}
<p class="muted">Monthly amounts for <strong>${monthLabel(month)}</strong> and the months after it. Change an amount in a later month and earlier months keep theirs. Leave a box empty to keep it as it is; use 0 to plan nothing.</p>
<form method="get" action="/budget/plan" class="filters">
  <label>From month <input type="month" name="month" value="${month}" required></label>
  <button type="submit" class="secondary">Show</button>
  <a class="button secondary" href="/budget/plan?month=${month}&suggest=1">Fill empty ones from last month</a>
</form>
<form method="post" action="/budget/plan">
  <input type="hidden" name="_csrf" value="${csrf}">
  <input type="hidden" name="month" value="${month}">
  ${groups.map(
    (g) => html`<section class="card"><h2>${g.name}</h2>
    ${g.items.map(
      (c) => html`<label class="planrow">
      <span>${c.name}${c.lastActual > 0 ? html` <span class="muted">· last month ${money(c.lastActual)}</span>` : ''}</span>
      <input name="a_${c.id}" inputmode="decimal" autocomplete="off" placeholder="${c.planned === null ? '0' : money(c.planned).replace(',', '')}" value="${suggest && c.planned === null && c.suggestion ? c.suggestion : ''}">
    </label>`,
    )}</section>`,
  )}
  <button type="submit">Save plan from ${monthLabel(month)}</button>
</form>
<p class="muted"><a href="/budget?month=${month}">Back to the budget</a></p>`;
}

export function cashPage({ csrf, categories, today, entries, error, added, form = {} }) {
  const groups = groupOf(categories);
  return html`<h1>Add a payment</h1>
${added ? html`<p class="ok" role="status">Added.</p>` : ''}
${error ? html`<p class="error" role="alert">${error}</p>` : ''}
<p class="muted">For cash and anything that does not show up from the bank. Bank payments appear by themselves.</p>
<form method="post" action="/cash" class="card">
  <input type="hidden" name="_csrf" value="${csrf}">
  <label>Amount (€) <input name="amount" inputmode="decimal" autocomplete="off" required autofocus value="${form.amount ?? ''}" placeholder="12.50"></label>
  <label>Category
    <select name="category_id" required>
      <option value="">Choose…</option>
      ${groups.map((g) => html`<optgroup label="${g.name}">${g.items.map((c) => html`<option value="${c.id}" ${String(form.category_id) === String(c.id) ? 'selected' : ''}>${c.name}</option>`)}</optgroup>`)}
    </select>
  </label>
  <label>Date <input type="date" name="date" value="${form.date ?? today}" required></label>
  <label>Note <input name="note" maxlength="120" value="${form.note ?? ''}" placeholder="Optional"></label>
  <label>Direction
    <select name="direction">
      <option value="out" ${form.direction !== 'in' ? 'selected' : ''}>Money out (spent)</option>
      <option value="in" ${form.direction === 'in' ? 'selected' : ''}>Money in (received)</option>
    </select>
  </label>
  <button type="submit">Add</button>
</form>
<h2>Recent</h2>
${entries.length === 0 ? html`<p class="muted">Nothing added by hand yet.</p>` : ''}
${entries.map(
  (e) => html`<form method="post" action="/cash/${e.id}/delete" class="card tx">
  <input type="hidden" name="_csrf" value="${csrf}">
  <div class="tx-top"><span class="muted">${e.booking_date}${e.who ? ` · ${e.who}` : ''}</span><strong class="${Number(e.amount) < 0 ? 'out' : 'in'}">${money(e.amount)}</strong></div>
  <div class="tx-what">${e.category ?? 'No category'}${e.description ? html` <span class="muted">· ${e.description}</span>` : ''}</div>
  <button type="submit" class="danger">Delete</button>
</form>`,
)}`;
}

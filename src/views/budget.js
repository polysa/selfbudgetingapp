import { html } from './html.js';
import { shiftMonth } from '../budget.js';
import { bar, donut, groupSlots, paceChart, ring, trendChart } from './charts.js';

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
    ? html`${bar({ actual: Math.max(item.actual, 0), planned: item.planned, over })}
  <div class="muted brow-note">${isIncome ? (left > 0 ? `${money(left)} still to come` : 'received') : over ? `▲ ${money(-left)} over` : `${money(left)} left`}</div>`
    : ''}
</div>`;
};

export function budgetPage({ summary, trend, daily, upTo, csrf, isOwner }) {
  const { month, totals, waiting } = summary;
  const nav = html`<div class="monthnav">
  <a class="button secondary" href="/budget?month=${shiftMonth(month, -1)}">‹ ${monthLabel(shiftMonth(month, -1)).split(' ')[0]}</a>
  <h1>${monthLabel(month)}</h1>
  <a class="button secondary" href="/budget?month=${shiftMonth(month, 1)}">${monthLabel(shiftMonth(month, 1)).split(' ')[0]} ›</a>
</div>`;
  const hasData = summary.income.length + summary.expense.length > 0;
  const slots = groupSlots(summary.expense.map((g) => g.name));
  const slices = summary.expense.filter((g) => g.actual > 0).map((g) => ({ name: g.name, actual: g.actual, slot: slots.get(g.name) }));
  const sliceTotal = slices.reduce((a, g) => a + g.actual, 0);
  const days = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const paceNow = totals.plannedSpend > 0 && upTo > 0 ? (totals.plannedSpend * upTo) / days : 0;
  const ahead = totals.actualPlanned - paceNow;
  const maxGroup = Math.max(...summary.expense.flatMap((g) => [g.actual, g.planned]), 1);
  return html`${nav}
${waiting.count > 0
  ? html`<p class="card warn"><a href="/transactions?month=${month}">${waiting.count} ${waiting.count === 1 ? 'payment' : 'payments'} from this month (${money(waiting.out)} out) not categorised yet</a>. They are not counted below.</p>`
  : ''}
<section class="card hero">
  ${ring({ spent: totals.actualPlanned, planned: totals.plannedSpend })}
  <div class="totals">
    <div><span class="muted">Income</span><strong class="in">${money(totals.actualIncome)}</strong>${totals.plannedIncome > 0 ? html`<span class="muted">of ${money(totals.plannedIncome)}</span>` : ''}</div>
    <div><span class="muted">Spent</span><strong>${money(totals.actualSpend)}</strong>${totals.plannedSpend > 0 ? html`<span class="muted">${money(totals.actualPlanned)} of ${money(totals.plannedSpend)} planned</span>` : ''}${totals.plannedSpend > 0 && totals.actualUnplanned > 0 ? html`<span class="muted">${money(totals.actualUnplanned)} not planned</span>` : ''}</div>
    <div><span class="muted">Left so far</span><strong class="${totals.actualLeft < 0 ? 'over-text' : 'in'}">${money(totals.actualLeft)}</strong>${summary.hasAnyPlan ? html`<span class="muted">plan ${money(totals.plannedLeft)}</span>` : ''}</div>
  </div>
</section>
${!summary.hasAnyPlan
  ? html`<p class="card"><a href="/budget/plan?month=${month}">Set your monthly plan</a> to see planned against actual for each category.</p>`
  : ''}
${!hasData ? html`<section class="card"><p>Nothing in ${monthLabel(month)} yet. Categorise payments on the <a href="/transactions">Transactions</a> page, or add one with <a href="/cash">Add</a>.</p></section>` : ''}
${slices.length
  ? html`<section class="card"><h2>Where the money went</h2>
  <div class="donutwrap">
    ${donut({ groups: slices, total: sliceTotal })}
    <ul class="legend">${slices.map((g) => html`<li><span class="sw s${g.slot}"></span><span class="lname">${g.name}</span><span class="lval">${money(g.actual)}<span class="muted"> · ${Math.round((g.actual / sliceTotal) * 100)}%</span></span></li>`)}</ul>
  </div></section>`
  : ''}
${upTo > 0 && Object.keys(daily).length
  ? html`<section class="card"><h2>Spending through the month</h2>${totals.plannedSpend > 0 ? html`<p class="muted legendline">Categories with a plan only.</p>` : ''}
  ${paceChart({ month, daily, upTo, planned: totals.plannedSpend })}
  <p class="legendline"><span class="sw line"></span> Spent so far ${totals.plannedSpend > 0 ? html`<span class="sw plan"></span> Plan pace` : ''}</p>
  ${paceNow > 0 ? html`<p class="${ahead > 0 ? 'over-text' : 'in'} pacenote">${ahead > 0 ? `▲ ${money(ahead)} ahead of plan pace` : `✓ ${money(-ahead)} under plan pace`}<span class="muted"> by day ${upTo}</span></p>` : ''}
</section>`
  : ''}
${summary.expense.length && summary.hasAnyPlan
  ? html`<section class="card"><h2>Plan against actual</h2>
  ${summary.expense.map((g) => {
    const over = g.planned > 0 && g.actual > g.planned;
    return html`<div class="grow">
    <div class="brow-top"><span><span class="sw s${slots.get(g.name)}"></span> ${g.name}</span><span class="${over ? 'over-text' : ''}">${money(g.actual)}<span class="muted"> of ${money(g.planned)}</span></span></div>
    <svg class="gbar" viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label="${g.name}"><rect class="track" width="100" height="8" rx="2"/><rect class="fill s${slots.get(g.name)}" width="${Math.max(0, Math.min((g.actual / maxGroup) * 100, 100)).toFixed(2)}" height="4" rx="2"/><rect class="planmark" y="4.5" width="${Math.max(0, Math.min((g.planned / maxGroup) * 100, 100)).toFixed(2)}" height="3" rx="1.5"/><title>${g.name}: ${money(g.actual)} spent, ${money(g.planned)} planned</title></svg>
  </div>`;
  })}
  <p class="legendline"><span class="sw solid"></span> Spent <span class="sw planbar"></span> Planned</p></section>`
  : ''}
${trend.some((t) => t.income > 0 || t.spend > 0)
  ? html`<section class="card"><h2>Last 6 months</h2>
  ${trendChart({ rows: trend, current: month })}
  <p class="legendline"><span class="sw income"></span> Income <span class="sw spend"></span> Spending</p></section>`
  : ''}
${summary.income.length
  ? html`<h2 class="sect">Income</h2>${summary.income.map((g) => html`<section class="card">${g.items.map((i) => row(i, month, true))}</section>`)}`
  : ''}
${summary.expense.length ? html`<h2 class="sect">Spending in detail</h2>` : ''}
${summary.expense.map(
  (g) => html`<section class="card"><h3><span class="sw s${slots.get(g.name)}"></span> ${g.name}<span class="muted gtotal">${money(g.actual)}${g.planned > 0 ? ` of ${money(g.planned)}` : ''}</span></h3>${g.items.map((i) => row(i, month, false))}</section>`,
)}
${summary.leftOut.length
  ? html`<h2 class="sect">Left out of the budget</h2><section class="card"><ul>${summary.leftOut.map(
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

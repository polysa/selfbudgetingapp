import { html } from './html.js';

// Charts are drawn on the server as plain SVG. Colours come from CSS classes (s1..s8, income, spend, ...)
// because the Content-Security-Policy forbids inline styles and scripts. Hover text uses <title>.

const money = (n) => Number(n).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (n) => {
  const v = Math.abs(n);
  const s = v >= 10000 ? `${Math.round(v / 1000)}k` : v >= 1000 ? `${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : String(Math.round(v));
  return n < 0 ? `-${s}` : s;
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const num = (n) => Math.round(n * 100) / 100;

// Each spending group keeps its own colour slot so a colour never changes meaning from month to month.
const GROUP_SLOTS = ['Fixed', 'Insurance', 'Savings', 'Bills', 'Everyday'];
export function groupSlots(names) {
  const slots = new Map();
  let next = 6;
  for (const name of names) {
    const i = GROUP_SLOTS.indexOf(name);
    if (i >= 0) slots.set(name, i + 1);
    else {
      slots.set(name, Math.min(next, 8));
      next += 1;
    }
  }
  return slots;
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  const n = v / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

// A thin bar for one category: how much of the plan is used.
export function bar({ actual, planned, over }) {
  const w = planned > 0 ? Math.max(0, Math.min(actual / planned, 1)) * 100 : 0;
  return html`<svg class="bar ${over ? 'over' : ''}" viewBox="0 0 100 5" preserveAspectRatio="none" role="img" aria-label="${planned > 0 ? `${Math.round((actual / planned) * 100)}% of plan` : 'no plan'}"><rect class="track" width="100" height="5" rx="2.5"/>${w > 0 ? html`<rect class="fill" width="${num(w)}" height="5" rx="2.5"/>` : ''}</svg>`;
}

// Ring showing how much of the planned spending is used.
export function ring({ spent, planned }) {
  const pct = planned > 0 ? (spent / planned) * 100 : 0;
  const over = planned > 0 && spent > planned;
  const arc = Math.max(0, Math.min(pct, 100));
  return html`<svg class="ring ${over ? 'over' : ''}" viewBox="0 0 42 42" role="img" aria-label="${planned > 0 ? `${Math.round(pct)}% of planned spending used` : 'No plan set'}">
  <circle class="track" cx="21" cy="21" r="15.9155" fill="none" stroke-width="4"/>
  ${arc > 0 ? html`<circle class="arc" cx="21" cy="21" r="15.9155" fill="none" stroke-width="4" stroke-linecap="round" pathLength="100" stroke-dasharray="${num(arc)} ${num(100 - arc)}" transform="rotate(-90 21 21)"/>` : ''}
  <text class="big" x="21" y="${planned > 0 ? 21.5 : 23}" text-anchor="middle">${planned > 0 ? `${Math.round(pct)}%` : '–'}</text>
  <text class="small" x="21" y="27" text-anchor="middle">${planned > 0 ? (over ? 'over plan' : 'of plan') : 'no plan yet'}</text>
</svg>`;
}

// Donut of where the money went, one slice per group. groups: [{name, actual, slot}]
export function donut({ groups, total }) {
  const GAP = 0.6;
  let start = 0;
  const slices = groups.map((g) => {
    const len = (g.actual / total) * 100;
    const s = { g, len, start };
    start += len;
    return s;
  });
  return html`<svg class="donut" viewBox="0 0 42 42" role="img" aria-label="Spending by group">
  <circle class="track" cx="21" cy="21" r="15.9155" fill="none" stroke-width="5.5"/>
  ${slices.map(({ g, len, start: st }) => html`<circle class="seg s${g.slot}" cx="21" cy="21" r="15.9155" fill="none" stroke-width="5.5" pathLength="100" stroke-dasharray="${num(Math.max(len - GAP, 0.01))} ${num(100 - Math.max(len - GAP, 0.01))}" stroke-dashoffset="${num(25 - st)}"><title>${g.name}: ${money(g.actual)} (${Math.round(len)}%)</title></circle>`)}
  <text class="small" x="21" y="19.5" text-anchor="middle">Spent</text>
  <text class="big" x="21" y="25.5" text-anchor="middle">${short(total)}</text>
</svg>`;
}

// Cumulative spending through the month against a straight plan line.
export function paceChart({ month, daily, upTo, planned }) {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cum = [];
  let run = 0;
  for (let d = 1; d <= upTo; d += 1) {
    run += daily[d] ?? 0;
    cum.push(num(run));
  }
  const W = 320, H = 170, L = 38, R = 10, T = 10, B = 24;
  const top = niceMax(Math.max(planned, cum[cum.length - 1] ?? 0) * 1.05);
  const x = (d) => L + ((d - 1) / Math.max(days - 1, 1)) * (W - L - R);
  const yy = (v) => T + (1 - v / top) * (H - T - B);
  const pts = cum.map((v, i) => `${num(x(i + 1))},${num(yy(v))}`);
  const line = pts.length ? `M${pts.join(' L')}` : '';
  const area = pts.length ? `${line} L${num(x(cum.length))},${num(yy(0))} L${num(x(1))},${num(yy(0))} Z` : '';
  const ticks = [0, top / 2, top];
  const xl = [1, 8, 15, 22, days].filter((d, i, a) => a.indexOf(d) === i && d <= days);
  const step = (W - L - R) / Math.max(days - 1, 1);
  const last = cum.length;
  const over = planned > 0 && last > 0 && cum[last - 1] > (planned * last) / days;
  return html`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Spending through the month against plan">
  ${ticks.map((t) => html`<line class="grid" x1="${L}" x2="${W - R}" y1="${num(yy(t))}" y2="${num(yy(t))}"/><text class="axis" x="${L - 6}" y="${num(yy(t) + 3)}" text-anchor="end">${short(t)}</text>`)}
  ${xl.map((d) => html`<text class="axis" x="${num(x(d))}" y="${H - 6}" text-anchor="middle">${d}</text>`)}
  ${planned > 0 ? html`<line class="planline" x1="${num(x(1))}" y1="${num(yy(0))}" x2="${num(x(days))}" y2="${num(yy(planned))}" stroke-dasharray="4 3"/>` : ''}
  ${area ? html`<path class="area ${over ? 'over' : ''}" d="${area}"/>` : ''}
  ${line ? html`<path class="line ${over ? 'over' : ''}" d="${line}" fill="none"/>` : ''}
  ${last > 0 ? html`<circle class="dot ${over ? 'over' : ''}" cx="${num(x(last))}" cy="${num(yy(cum[last - 1]))}" r="4"/>` : ''}
  ${cum.map((v, i) => html`<rect class="hit" x="${num(x(i + 1) - step / 2)}" y="${T}" width="${num(step)}" height="${H - T - B}"><title>${i + 1} ${MONTHS[m - 1]}: ${money(v)} spent so far${planned > 0 ? `, plan pace ${money((planned * (i + 1)) / days)}` : ''}</title></rect>`)}
</svg>`;
}

// Income against spending for the last months. rows: [{month, income, spend}]
export function trendChart({ rows, current }) {
  const W = 320, H = 170, L = 38, R = 8, T = 10, B = 24;
  const top = niceMax(Math.max(...rows.flatMap((r) => [r.income, r.spend]), 1) * 1.05);
  const slot = (W - L - R) / rows.length;
  const bw = Math.min(14, slot / 3);
  const yy = (v) => T + (1 - v / top) * (H - T - B);
  const base = yy(0);
  const col = (cx, v, cls, label) => (v > 0 ? html`<rect class="b ${cls}" x="${num(cx)}" y="${num(yy(v))}" width="${num(bw)}" height="${num(base - yy(v))}" rx="3"><title>${label}: ${money(v)}</title></rect>` : '');
  return html`<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Income and spending, last months">
  ${[0, top / 2, top].map((t) => html`<line class="grid" x1="${L}" x2="${W - R}" y1="${num(yy(t))}" y2="${num(yy(t))}"/><text class="axis" x="${L - 6}" y="${num(yy(t) + 3)}" text-anchor="end">${short(t)}</text>`)}
  ${rows.map((r, i) => {
    const mid = L + slot * i + slot / 2;
    const name = MONTHS[Number(r.month.slice(5, 7)) - 1];
    return html`${col(mid - bw - 1, r.income, 'income', `${name} income`)}${col(mid + 1, r.spend, 'spend', `${name} spending`)}<text class="axis ${r.month === current ? 'now' : ''}" x="${num(mid)}" y="${H - 6}" text-anchor="middle">${name}</text>`;
  })}
</svg>`;
}

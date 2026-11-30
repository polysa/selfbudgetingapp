import { html } from './html.js';

export const NOTICES = {
  connected: ['ok', 'Bank connected. The first sync has run.'],
  synced: ['ok', 'Sync finished.'],
  disconnected: ['ok', 'Connection removed. Your saved transactions are kept.'],
  labelled: ['ok', 'Account saved.'],
  denied: ['error', 'The bank login was cancelled or refused.'],
  failed: ['error', 'That did not work. See the message under the connection.'],
  expired: ['error', 'That bank login expired. Start again.'],
};

const KINDS = ['personal', 'joint', 'card', 'cash', 'other'];
const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '–');
const daysLeft = (d) => (d ? Math.ceil((new Date(d).getTime() - Date.now()) / 86_400_000) : null);

function balanceText(account) {
  const list = account.balances;
  if (!Array.isArray(list) || list.length === 0) return '';
  const first = list.find((b) => b.balance_type === 'CLBD') ?? list[0];
  const amount = first?.balance_amount;
  return amount ? `${amount.amount} ${amount.currency}` : '';
}

export function bankPage({ configured, notice, error, csrf, isOwner, banks, connections }) {
  const note = typeof notice === 'string' && Object.hasOwn(NOTICES, notice) ? NOTICES[notice] : null;
  return html`<h1>Bank connection</h1>
${note ? html`<p class="${note[0] === 'ok' ? 'ok' : 'error'}" role="status">${note[1]}</p>` : ''}
${error ? html`<p class="error" role="alert">${error}</p>` : ''}
${!configured
  ? html`<section class="card"><p>Bank sync is not set up on this server yet.</p>
      <p class="muted">An administrator needs to add the Enable Banking application (see the README, "Bank sync").</p></section>`
  : html`
${isOwner
  ? html`<div class="row">${banks.map(
      (b) => html`<form method="post" action="/bank/connect">
      <input type="hidden" name="_csrf" value="${csrf}">
      <input type="hidden" name="bank" value="${b.index}">
      <button type="submit">${b.connected ? 'Reconnect' : 'Connect'} ${b.name}</button>
    </form>`,
    )}</div>
    <p class="muted">You will log in at the bank and approve read-only access to your accounts. The app can never move money.</p>`
  : html`<p class="muted">Only an owner can connect or change bank connections.</p>`}
${connections.length === 0 ? html`<p>No bank connected yet.</p>` : ''}
${connections.map((c) => {
  const left = daysLeft(c.valid_until);
  return html`<section class="card">
  <h2>${c.aspsp_name} <span class="badge ${c.status}">${c.status}</span></h2>
  <p class="muted">Approved until ${fmtDate(c.valid_until)}${left !== null && c.status === 'active' ? ` (${left} days left)` : ''}
    · Last sync ${c.last_sync_at ? new Date(c.last_sync_at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : 'never'}</p>
  ${c.status === 'active' && left !== null && left <= 14
    ? html`<p class="error">The bank approval ends soon. Press Reconnect for this bank above to renew it.</p>`
    : ''}
  ${c.last_error ? html`<p class="error">${c.last_error}</p>` : ''}
  ${c.accounts.map(
    (a) => html`<form method="post" action="/bank/accounts/${a.id}" class="account">
      <input type="hidden" name="_csrf" value="${csrf}">
      <label>Name <input name="name" value="${a.name}" maxlength="60" required ${isOwner ? '' : 'readonly'}></label>
      <label>Type
        <select name="kind" ${isOwner ? '' : 'disabled'}>
          ${KINDS.map((k) => html`<option value="${k}" ${a.kind === k ? 'selected' : ''}>${k}</option>`)}
        </select>
      </label>
      <p class="muted">${a.last4 ? `…${a.last4} · ` : ''}${a.currency}${balanceText(a) ? ` · balance ${balanceText(a)}` : ''} · ${a.tx_count} transactions saved</p>
      ${isOwner ? html`<button type="submit" class="secondary">Save</button>` : ''}
    </form>`,
  )}
  ${isOwner && c.status === 'active'
    ? html`<div class="row">
        <form method="post" action="/bank/sync/${c.id}"><input type="hidden" name="_csrf" value="${csrf}"><button type="submit" class="secondary">Sync now</button></form>
        <form method="post" action="/bank/disconnect/${c.id}"><input type="hidden" name="_csrf" value="${csrf}"><button type="submit" class="danger">Disconnect</button></form>
      </div>
      <p class="muted">Syncs also run by themselves once a day. Banks usually allow about 4 background fetches a day.</p>`
    : ''}
</section>`;
})}`}`;
}

export function bankRedirectPage({ url, bankName }) {
  return html`<h1>Continue to ${bankName}</h1>
<p>You are being taken to the bank to log in and approve read-only access. If nothing happens, use the button.</p>
<p><a class="button" href="${url}" rel="noopener noreferrer">Go to ${bankName}</a></p>
<p class="muted">Only the bank sees your login. This app never sees your bank password.</p>`;
}

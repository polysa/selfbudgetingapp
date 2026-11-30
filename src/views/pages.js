import { html, raw } from './html.js';

const errorBox = (error) => (error ? html`<p class="error" role="alert">${error}</p>` : '');

export function loginPage({ error, email = '' }) {
  return html`<h1>Log in</h1>
${errorBox(error)}
<form method="post" action="/login" autocomplete="on">
  <label>Email <input name="email" type="email" value="${email}" autocomplete="username" required autofocus></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">Continue</button>
</form>`;
}

export function codePage({ error, csrf }) {
  return html`<h1>Two-factor code</h1>
<p>Enter the 6-digit code from your authenticator app.</p>
${errorBox(error)}
<form method="post" action="/2fa">
  <input type="hidden" name="_csrf" value="${csrf}">
  <label>Code <input name="code" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" autocomplete="one-time-code" required autofocus></label>
  <button type="submit">Log in</button>
</form>`;
}

export function setupPage({ error, csrf, qrSvg, secret }) {
  return html`<h1>Set up two-factor login</h1>
<p>Two-factor login is required. Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Apple Passwords), then enter the 6-digit code it shows.</p>
<div class="qr">${raw(qrSvg)}</div>
<p>Can't scan? Enter this key by hand: <code class="secret">${secret}</code></p>
${errorBox(error)}
<form method="post" action="/2fa/setup">
  <input type="hidden" name="_csrf" value="${csrf}">
  <label>Code <input name="code" inputmode="numeric" pattern="[0-9 ]*" maxlength="7" autocomplete="one-time-code" required></label>
  <button type="submit">Turn on and continue</button>
</form>`;
}

export function homePage({ user, members }) {
  return html`<h1>${user.household_name}</h1>
<p>Signed in as <strong>${user.name}</strong>.</p>
<section class="card">
  <h2>Members</h2>
  <ul>${members.map((m) => html`<li>${m.name} <span class="muted">· ${m.role}${m.totp_enabled ? '' : ' · 2FA not set up'}</span></li>`)}</ul>
</section>
<p class="muted">The monthly budget and quick expense entry arrive in the next stage.</p>`;
}

export function notFoundPage() {
  return html`<h1>Not found</h1><p><a href="/">Back to start</a></p>`;
}

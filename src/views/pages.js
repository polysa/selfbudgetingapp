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

const contactLine = (email) =>
  email ? html`<p>Contact for data protection questions: <a href="mailto:${email}">${email}</a>.</p>` : '';

export function privacyPage({ appName, contactEmail }) {
  return html`<h1>Privacy notice</h1>
<p>${appName} is a private household budgeting tool run by one family for its own use. It is not offered to the public and has no public sign-up.</p>
<h2>What it processes</h2>
<ul>
  <li>Account details of the household members who use it (name, email, a hashed password, two-factor settings).</li>
  <li>Budget entries typed in by the household.</li>
  <li>With the account holder's consent, read-only bank account information (account names, balances and transactions) obtained through the Enable Banking open banking service.</li>
</ul>
<h2>Why and how</h2>
<p>The data is used only to track the household's own spending and plan its budget. It is stored on a server controlled by the household, encrypted in transit and backed up in encrypted form. It is not sold, shared with third parties or used for advertising. The app can only read account information: it cannot make payments or change anything at the bank.</p>
<h2>Bank access and your rights</h2>
<p>Bank access is granted by the account holder and can be withdrawn at any time, from the app (Bank page, Disconnect) or at the bank. Access expires automatically at the end of the consent period unless it is renewed. Household members can ask to see, correct or delete their data.</p>
${contactLine(contactEmail)}
<p><a href="/terms">Terms of use</a></p>`;
}

export function termsPage({ appName, contactEmail }) {
  return html`<h1>Terms of use</h1>
<p>${appName} is a private household budgeting tool. Only people invited by the household owner may use it, and only for managing that household's own finances.</p>
<ul>
  <li>Accounts are created by the owner. Keep your password and two-factor device to yourself.</li>
  <li>Bank connections are read-only and are made only with the account holder's consent.</li>
  <li>The tool is provided as it is, without warranty. Figures come from the bank and from entries made by the household and should be checked against the bank's own statements.</li>
  <li>Access may be withdrawn at any time by the owner.</li>
</ul>
${contactLine(contactEmail)}
<p><a href="/privacy">Privacy notice</a></p>`;
}

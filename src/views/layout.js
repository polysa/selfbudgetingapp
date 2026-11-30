import { html } from './html.js';

// Page shell shared by every screen. Scripts and styles are external files so the
// Content-Security-Policy can forbid inline code.
export function page({ title, appName, user, csrf, body }) {
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#1f6f5c">
  <meta name="robots" content="noindex">
  <title>${title} · ${appName}</title>
  <link rel="manifest" href="/static/manifest.webmanifest">
  <link rel="icon" href="/static/icons/icon-192.png">
  <link rel="apple-touch-icon" href="/static/icons/icon-180.png">
  <link rel="stylesheet" href="/static/app.css">
  <script src="/static/app.js" defer></script>
</head>
<body>
  <header class="topbar">
    <a class="brand" href="/">${appName}</a>
    ${user
      ? html`<nav class="nav">
          <a href="/budget">Budget</a>
          <a href="/cash">Add</a>
          <a href="/transactions">Transactions</a>
          <a href="/transfers">Transfers</a>
          <a href="/categories">Categories</a>
          <a href="/bank">Bank</a>
          <form method="post" action="/logout" class="inline">
            <input type="hidden" name="_csrf" value="${csrf}">
            <button class="link" type="submit">Log out</button>
          </form>
        </nav>`
      : ''}
  </header>
  <main>${body}</main>
</body>
</html>`;
}

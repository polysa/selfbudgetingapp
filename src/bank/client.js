import { signJwt } from './jwt.js';

export class BankApiError extends Error {
  constructor(status, body, path) {
    const detail = body?.message ?? body?.error ?? (typeof body === 'string' ? body.slice(0, 200) : '');
    super(`Bank API ${status} on ${path}${detail ? `: ${detail}` : ''}`);
    this.name = 'BankApiError';
    this.status = status;
    this.code = typeof body?.error === 'string' ? body.error : null;
    this.body = body;
  }
  // The consent or the application key is no longer accepted.
  get isAuthProblem() {
    return this.status === 401 || this.status === 403;
  }
  // The bank limits background fetches (often 4 a day); retry later.
  get isRateLimit() {
    return this.status === 429 || this.code === 'ASPSP_RATE_LIMIT_EXCEEDED';
  }
}

const MAX_PAGES = 50;

export class EnableBankingClient {
  #token = null;
  #tokenAt = 0;

  constructor({ appId, privateKey, apiBase = 'https://api.enablebanking.com', fetchImpl = fetch, now = Date.now }) {
    this.appId = appId;
    this.privateKey = privateKey;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.now = now;
  }

  // One token is reused for 50 minutes, then replaced (each token lives 60 minutes).
  #bearer() {
    if (!this.#token || this.now() - this.#tokenAt > 50 * 60 * 1000) {
      this.#token = signJwt({ appId: this.appId, privateKey: this.privateKey, nowMs: this.now() });
      this.#tokenAt = this.now();
    }
    return this.#token;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(this.apiBase + path);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    const res = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${this.#bearer()}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let parsed = text;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      /* keep the raw text for the error */
    }
    if (!res.ok) throw new BankApiError(res.status, parsed, path);
    return parsed;
  }

  getApplication() {
    return this.request('GET', '/application');
  }

  async listAspsps(country) {
    const data = await this.request('GET', '/aspsps', { query: { country } });
    return data.aspsps ?? [];
  }

  // Starts the bank login. Returns { url, authorization_id }: send the person to url.
  startAuth({ aspspName, aspspCountry, redirectUrl, state, validUntil, psuType = 'personal', language = 'en' }) {
    return this.request('POST', '/auth', {
      body: {
        access: { valid_until: validUntil.toISOString() },
        aspsp: { name: aspspName, country: aspspCountry },
        state,
        redirect_url: redirectUrl,
        psu_type: psuType,
        language,
      },
    });
  }

  // Exchanges the code from the bank redirect for a session with its accounts.
  createSession(code) {
    return this.request('POST', '/sessions', { body: { code } });
  }

  deleteSession(sessionId) {
    return this.request('DELETE', `/sessions/${encodeURIComponent(sessionId)}`);
  }

  async getBalances(accountUid) {
    const data = await this.request('GET', `/accounts/${encodeURIComponent(accountUid)}/balances`);
    return data.balances ?? [];
  }

  // Booked transactions between two dates (inclusive, YYYY-MM-DD), following every page.
  async getTransactions(accountUid, { dateFrom, dateTo }) {
    const all = [];
    let continuationKey;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await this.request('GET', `/accounts/${encodeURIComponent(accountUid)}/transactions`, {
        query: { date_from: dateFrom, date_to: dateTo, transaction_status: 'BOOK', continuation_key: continuationKey },
      });
      const batch = data.transactions ?? [];
      all.push(...batch);
      continuationKey = data.continuation_key;
      if (!continuationKey || batch.length === 0) return all;
    }
    throw new Error(`Stopped after ${MAX_PAGES} pages of transactions`);
  }
}

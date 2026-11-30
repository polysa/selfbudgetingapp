import http from 'node:http';
import { createPublicKey, createVerify } from 'node:crypto';

// A stand-in for the Enable Banking API, used by the tests. It checks the JWT signature
// exactly as the real service would, and answers with data shaped like the real responses.

export const IBAN_PERSONAL = 'CY17002001280000001200527600';

export function isoDay(offsetDays = 0) {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

export const tx = (ref, date, amount, dir, text, party) => ({
  entry_reference: ref,
  booking_date: date,
  transaction_amount: { currency: 'EUR', amount },
  credit_debit_indicator: dir,
  status: 'BOOK',
  remittance_information: [text],
  ...(dir === 'DBIT' ? { creditor: { name: party } } : { debtor: { name: party } }),
});

export async function startMockBank({ publicKeyPem, appId }) {
  const publicKey = createPublicKey(publicKeyPem);
  const state = {
    requests: [],
    pageSize: 2,
    failNext: null, // { match: /regex on path/, status, body, times }
    transactions: {
      'uid-personal': [
        tx('P1', isoDay(-3), '25.00', 'DBIT', 'LIDL', 'Lidl Cyprus'),
        tx('P2', isoDay(-2), '3514.69', 'CRDT', 'Salary', 'Competitive Edge Digital LTD'),
        tx('P3', isoDay(-1), '60.00', 'DBIT', 'Fuel', 'Petrolina'),
      ],
      'uid-joint': [tx('J1', isoDay(-2), '100.00', 'CRDT', 'Transfer', 'Polys')],
      'uid-card': [tx('C1', isoDay(-4), '12.50', 'DBIT', 'Wolt', 'Wolt'), tx('C2', isoDay(-4), '12.50', 'DBIT', 'Wolt', 'Wolt')],
    },
    sessionCounter: 0,
  };

  const accountsFor = () => [
    { uid: `uid-personal`, account_id: { iban: IBAN_PERSONAL }, name: 'Current account', currency: 'EUR', identification_hash: 'hash-personal' },
    { uid: `uid-joint`, account_id: { iban: 'CY42002001280000001200999999' }, name: 'Joint', currency: 'EUR', identification_hash: 'hash-joint' },
    { uid: `uid-card`, account_id: { other: { identification: '4111111111114444' } }, name: 'Visa', currency: 'EUR', identification_hash: 'hash-card' },
  ];

  function authorised(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!m) return false;
    const [h, c, sig] = m[1].split('.');
    if (!sig) return false;
    const ok = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url'));
    const header = JSON.parse(Buffer.from(h, 'base64url'));
    const claims = JSON.parse(Buffer.from(c, 'base64url'));
    const now = Math.floor(Date.now() / 1000);
    return ok && header.alg === 'RS256' && header.kid === appId && claims.iss === 'enablebanking.com' &&
      claims.aud === 'api.enablebanking.com' && claims.exp > now && claims.exp - claims.iat <= 86400;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body };
    state.requests.push(record);

    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (!authorised(req)) return send(401, { error: 'UNAUTHORIZED', message: 'bad token' });

    if (state.failNext && state.failNext.match.test(url.pathname) && state.failNext.times > 0) {
      state.failNext.times -= 1;
      return send(state.failNext.status, state.failNext.body ?? { error: 'INJECTED' });
    }

    if (req.method === 'GET' && url.pathname === '/application') {
      return send(200, { name: 'Home budget', kid: appId, environment: 'PRODUCTION', active: true, redirect_urls: ['https://budget.test/bank/callback'] });
    }
    if (req.method === 'GET' && url.pathname === '/aspsps') {
      const all = [
        { name: 'Bank of Cyprus', country: 'CY', maximum_consent_validity: 15552000 },
        { name: 'Hellenic Bank', country: 'CY', maximum_consent_validity: 7776000 },
        { name: 'Revolut', country: 'LT', maximum_consent_validity: 7776000 },
      ];
      const wanted = url.searchParams.get('country');
      return send(200, { aspsps: wanted ? all.filter((a) => a.country === wanted) : all });
    }
    if (req.method === 'POST' && url.pathname === '/auth') {
      return send(200, { url: `https://bank.example/login?state=${encodeURIComponent(body.state)}`, authorization_id: 'auth-1' });
    }
    if (req.method === 'POST' && url.pathname === '/sessions') {
      if (body.code !== 'GOOD') return send(422, { error: 'WRONG_CODE', message: 'code is not valid' });
      state.sessionCounter += 1;
      return send(200, {
        session_id: `sess-${state.sessionCounter}`,
        accounts: accountsFor(),
        access: { valid_until: new Date(Date.now() + 179 * 86_400_000).toISOString() },
      });
    }
    let m = /^\/accounts\/([^/]+)\/transactions$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      const from = url.searchParams.get('date_from');
      const to = url.searchParams.get('date_to');
      const all = (state.transactions[m[1]] ?? []).filter((t) => t.booking_date >= from && t.booking_date <= to);
      const start = Number(url.searchParams.get('continuation_key') ?? 0);
      const page = all.slice(start, start + state.pageSize);
      const next = start + state.pageSize < all.length ? String(start + state.pageSize) : null;
      return send(200, { transactions: page, continuation_key: next });
    }
    m = /^\/accounts\/([^/]+)\/balances$/.exec(url.pathname);
    if (req.method === 'GET' && m) {
      return send(200, { balances: [{ name: 'Booked', balance_type: 'CLBD', balance_amount: { currency: 'EUR', amount: '1234.56' } }] });
    }
    m = /^\/sessions\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && m) return send(200, { message: 'OK' });
    return send(404, { error: 'NOT_FOUND' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    calls: (method, pathRegex) => state.requests.filter((r) => r.method === method && pathRegex.test(r.path)),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

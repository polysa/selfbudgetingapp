// Reads settings from environment variables (see .env.example).
// Fails fast on anything unsafe so a bad install never starts quietly.

export function loadConfig(env = process.env) {
  const appKeyB64 = env.APP_KEY ?? '';
  const appKey = Buffer.from(appKeyB64, 'base64');
  if (appKey.length !== 32) {
    throw new Error('APP_KEY must be 32 random bytes, base64 encoded (generate: openssl rand -base64 32)');
  }
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is required');

  return {
    databaseUrl: env.DATABASE_URL,
    appKey,
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '127.0.0.1',
    // Cookies are marked Secure unless explicitly disabled (local tests only).
    cookieSecure: (env.COOKIE_SECURE ?? 'true') !== 'false',
    // True when running behind Cloudflare Tunnel or another reverse proxy.
    trustProxy: (env.TRUST_PROXY ?? 'false') === 'true',
    appName: env.APP_NAME ?? 'Household Budget',
    sessionIdleDays: Number(env.SESSION_IDLE_DAYS ?? 30),
    // Login and 2FA attempts allowed per IP per minute.
    loginRateMax: Number(env.LOGIN_RATE_MAX ?? 10),

    // Public https address people use to reach the app (needed for the bank redirect).
    contactEmail: (env.CONTACT_EMAIL ?? '').trim(),
    publicUrl: (env.PUBLIC_URL ?? '').replace(/\/+$/, ''),
    // Bank sync is switched on only when the Enable Banking application is configured.
    enableBanking:
      env.ENABLE_BANKING_APP_ID && env.ENABLE_BANKING_KEY_FILE
        ? {
            appId: env.ENABLE_BANKING_APP_ID,
            keyFile: env.ENABLE_BANKING_KEY_FILE,
            apiBase: env.ENABLE_BANKING_API ?? 'https://api.enablebanking.com',
          }
        : null,
    // The exact bank name in Enable Banking's list (run the bank-check command to confirm it).
    bankName: env.BANK_ASPSP_NAME ?? 'Bank of Cyprus',
    bankCountry: env.BANK_ASPSP_COUNTRY ?? 'CY',
    // Banks offered on the Bank page, as "Name:CC,Name:CC". Revolut accounts of Cyprus residents are
    // held by Revolut Bank UAB, which Enable Banking lists under LT (run "budget-admin bank-list LT").
    banks: parseBanks(env.BANKS),
    // Local hour (0-23) after which the daily sync may run.
    syncHour: Number(env.SYNC_HOUR ?? 5),
  };
}

// "Bank of Cyprus:CY,Revolut:LT" -> [{ name, country }]. Empty means the single-bank settings above.
export function parseBanks(text) {
  if (!text || !text.trim()) return null;
  return text.split(',').map((part) => {
    const i = part.lastIndexOf(':');
    const name = part.slice(0, i).trim();
    const country = part.slice(i + 1).trim().toUpperCase();
    if (i < 1 || !name || !/^[A-Z]{2}$/.test(country)) {
      throw new Error(`BANKS entry "${part.trim()}" must look like "Bank name:CC"`);
    }
    return { name, country };
  });
}

// The banks the Bank page offers: the BANKS list, or the one bank from BANK_ASPSP_NAME.
export function banksOf(config) {
  return config.banks?.length ? config.banks : [{ name: config.bankName, country: config.bankCountry }];
}

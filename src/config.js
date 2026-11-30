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
    // Local hour (0-23) after which the daily sync may run.
    syncHour: Number(env.SYNC_HOUR ?? 5),
  };
}

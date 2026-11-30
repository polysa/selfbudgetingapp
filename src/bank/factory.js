import { readFileSync } from 'node:fs';
import { EnableBankingClient } from './client.js';
import { loadPrivateKey } from './jwt.js';

// Builds the bank client from settings, or returns null when bank sync is not configured.
// Fails loudly if it IS configured but the key file is unreadable, so a typo is noticed at startup.
export function createBankClient(config) {
  if (!config.enableBanking) return null;
  const { appId, keyFile, apiBase } = config.enableBanking;
  let pem;
  try {
    pem = readFileSync(keyFile, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read ENABLE_BANKING_KEY_FILE (${keyFile}): ${err.code ?? err.message}`);
  }
  let privateKey;
  try {
    privateKey = loadPrivateKey(pem);
  } catch {
    throw new Error(`ENABLE_BANKING_KEY_FILE (${keyFile}) is not a valid RSA private key in PEM format`);
  }
  return new EnableBankingClient({ appId, privateKey, apiBase });
}

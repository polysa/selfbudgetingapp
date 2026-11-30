import { createPrivateKey, createSign } from 'node:crypto';

const b64url = (input) => Buffer.from(input).toString('base64url');

export function loadPrivateKey(pem) {
  return createPrivateKey(pem);
}

// Enable Banking authenticates every request with a short-lived JWT signed by our private key:
// RS256, header kid = application id, claims iss/aud/iat/exp (exp at most 24 hours ahead).
export function signJwt({ appId, privateKey, nowMs = Date.now(), lifetimeSeconds = 3600 }) {
  if (lifetimeSeconds > 86400) throw new Error('JWT lifetime must be 24 hours or less');
  const iat = Math.floor(nowMs / 1000);
  const header = { typ: 'JWT', alg: 'RS256', kid: appId };
  const claims = { iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + lifetimeSeconds };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey);
  return `${signingInput}.${signature.toString('base64url')}`;
}

import { createHash, randomBytes } from 'node:crypto';

const PENDING_MINUTES = 10; // time allowed between password and 2FA code

export const hashToken = (token) => createHash('sha256').update(token).digest('hex');

// Creates a session and returns the raw token for the cookie. Only its hash is stored.
export async function createSession(pool, { userId, pending2fa, ip, userAgent, idleDays }) {
  const token = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  const minutes = pending2fa ? PENDING_MINUTES : idleDays * 24 * 60;
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, pending_2fa, csrf_token, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
    [hashToken(token), userId, pending2fa, csrf, ip, (userAgent ?? '').slice(0, 300), minutes],
  );
  return token;
}

// Returns the session and its user, or null if missing or expired.
export async function findSession(pool, token, { idleDays }) {
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT s.id AS session_id, s.pending_2fa, s.csrf_token, s.attempts, s.last_seen,
            u.id AS user_id, u.household_id, u.email, u.name, u.role, u.totp_enabled, u.totp_secret,
            u.totp_last_step, h.name AS household_name
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       JOIN households h ON h.id = u.household_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  // Sliding expiry for full sessions, refreshed at most once a minute.
  if (!row.pending_2fa && Date.now() - new Date(row.last_seen).getTime() > 60_000) {
    await pool.query(
      `UPDATE sessions SET last_seen = now(), expires_at = now() + make_interval(days => $2) WHERE id = $1`,
      [row.session_id, idleDays],
    );
  }
  return row;
}

export async function destroySession(pool, sessionId) {
  await pool.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
}

export async function destroyUserSessions(pool, userId) {
  await pool.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
}

export async function purgeExpired(pool) {
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
}

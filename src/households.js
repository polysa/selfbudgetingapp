// Data access that is always limited to one household. Every later query function follows
// this shape: householdId is a required argument and is part of the WHERE clause.

export async function listMembers(pool, householdId) {
  const { rows } = await pool.query(
    `SELECT id, name, role, totp_enabled
       FROM users
      WHERE household_id = $1
      ORDER BY created_at`,
    [householdId],
  );
  return rows;
}

export async function audit(pool, { householdId = null, userId = null, action, detail = null, ip = null }) {
  await pool.query(
    'INSERT INTO audit_log (household_id, user_id, action, detail, ip) VALUES ($1, $2, $3, $4, $5)',
    [householdId, userId, action, detail, ip],
  );
}

import pg from 'pg';

// Return DATE columns as plain 'YYYY-MM-DD' text. Converting them to JavaScript dates would shift
// them by a day on a server whose time zone is ahead of UTC (such as Cyprus).
pg.types.setTypeParser(1082, (value) => value);

export function createPool(databaseUrl) {
  return new pg.Pool({ connectionString: databaseUrl, max: 10 });
}

// Runs fn inside a transaction; rolls back if it throws.
export async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

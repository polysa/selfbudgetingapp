// Server-side admin commands. There is no public sign-up: accounts are created here.
//
//   node --env-file=.env src/cli.js create-household "Antoniou"
//   node --env-file=.env src/cli.js create-user --household "Antoniou" --email a@b.com --name "Polys" --role owner
//   node --env-file=.env src/cli.js set-password --email a@b.com
//   node --env-file=.env src/cli.js reset-2fa --email a@b.com
//   node --env-file=.env src/cli.js bank-check
//
// Passwords are asked for with hidden input, or read from the variable named by --password-env.

import readline from 'node:readline';
import { banksOf, loadConfig } from './config.js';
import { createPool } from './db.js';
import { migrate } from './migrate.js';
import { hashPassword, MIN_PASSWORD_LENGTH } from './auth/password.js';
import { destroyUserSessions } from './auth/sessions.js';
import { audit } from './households.js';
import { createBankClient } from './bank/factory.js';
import { applyRules, ensureCategories, resetMonth } from './categories.js';
import { savePlanByName, validMonth } from './budget.js';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) args[argv[i].slice(2)] = argv[++i];
    else args._.push(argv[i]);
  }
  return args;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (text) => {
      if (text.includes(question)) rl.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.output.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

async function readPassword(args) {
  if (args['password-env']) return process.env[args['password-env']] ?? '';
  const first = await askHidden('Password (min 12 characters): ');
  const second = await askHidden('Repeat password: ');
  if (first !== second) throw new Error('Passwords do not match');
  return first;
}

function need(value, name) {
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

const commands = {
  async 'create-household'(pool, args) {
    const name = need(args._[1], 'household name');
    const { rows } = await pool.query('INSERT INTO households (name) VALUES ($1) RETURNING id', [name]);
    console.log(`Created household "${name}" (${rows[0].id})`);
  },

  async 'create-user'(pool, args) {
    const email = need(args.email, '--email').toLowerCase();
    const name = need(args.name, '--name');
    const role = args.role ?? 'member';
    if (!['owner', 'member'].includes(role)) throw new Error('--role must be owner or member');
    const household = await pool.query('SELECT id FROM households WHERE name = $1', [need(args.household, '--household')]);
    if (household.rowCount !== 1) throw new Error('Household not found (or the name is not unique)');
    const password = await readPassword(args);
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    await pool.query(
      'INSERT INTO users (household_id, email, name, role, password_hash) VALUES ($1, $2, $3, $4, $5)',
      [household.rows[0].id, email, name, role, await hashPassword(password)],
    );
    console.log(`Created ${role} ${email}. They will set up two-factor at first login.`);
  },

  async 'set-password'(pool, args) {
    const email = need(args.email, '--email').toLowerCase();
    const password = await readPassword(args);
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    const { rows } = await pool.query(
      'UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE lower(email) = $1 RETURNING id, household_id',
      [email, await hashPassword(password)],
    );
    if (!rows[0]) throw new Error('No such user');
    await destroyUserSessions(pool, rows[0].id);
    await audit(pool, { householdId: rows[0].household_id, userId: rows[0].id, action: 'password_reset_cli' });
    console.log('Password changed and all sessions ended.');
  },

  async 'reset-2fa'(pool, args) {
    const email = need(args.email, '--email').toLowerCase();
    const { rows } = await pool.query(
      `UPDATE users SET totp_secret = NULL, totp_enabled = false, totp_last_step = 0
        WHERE lower(email) = $1 RETURNING id, household_id`,
      [email],
    );
    if (!rows[0]) throw new Error('No such user');
    await destroyUserSessions(pool, rows[0].id);
    await audit(pool, { householdId: rows[0].household_id, userId: rows[0].id, action: '2fa_reset_cli' });
    console.log('Two-factor removed. The user sets it up again at next login.');
  },
};

// Sets planned monthly amounts by category name, from a month onward:
//   set-budget --household "Antoniou" --from 2026-12 "Kia loan=300" "Salary=3514.69"
commands['set-budget'] = async (pool, args) => {
  const month = validMonth(args.from);
  if (!month) throw new Error('--from must be a month like 2026-12');
  const pairs = args._.slice(1);
  if (pairs.length === 0) throw new Error('Give at least one "Category name=amount"');
  const household = await pool.query('SELECT id FROM households WHERE name = $1', [need(args.household, '--household')]);
  if (household.rowCount !== 1) throw new Error('Household not found (or the name is not unique)');
  await ensureCategories(pool, household.rows[0].id);
  const { changed, missing } = await savePlanByName(pool, household.rows[0].id, month, pairs);
  console.log(`Saved ${changed} amount${changed === 1 ? '' : 's'} from ${month}.`);
  if (missing.length) {
    console.log(`Not found (check the category names): ${missing.join('; ')}`);
    process.exitCode = 1;
  }
};

// Starts a month's categorising over:
//   reset-month --household "Antoniou" --month 2026-11 [--rules apply|keep|delete]
// --rules apply (default) re-applies your saved rules afterwards; keep leaves them for the next sync; delete removes every rule first.
commands['reset-month'] = async (pool, args) => {
  const month = validMonth(args.month);
  if (!month) throw new Error('--month must be a month like 2026-11');
  const mode = args.rules ?? 'apply';
  if (!['apply', 'keep', 'delete'].includes(mode)) throw new Error('--rules must be apply, keep or delete');
  const household = await pool.query('SELECT id FROM households WHERE name = $1', [need(args.household, '--household')]);
  if (household.rowCount !== 1) throw new Error('Household not found (or the name is not unique)');
  const id = household.rows[0].id;
  const reset = await resetMonth(pool, id, month);
  console.log(`Reset ${reset} bank line${reset === 1 ? '' : 's'} in ${month} (cash entries added by hand were kept).`);
  if (mode === 'delete') {
    const gone = await pool.query('DELETE FROM category_rules WHERE household_id = $1', [id]);
    console.log(`Deleted ${gone.rowCount} rule${gone.rowCount === 1 ? '' : 's'}.`);
  } else if (mode === 'apply') {
    const applied = await applyRules(pool, id);
    console.log(`Re-applied rules: ${applied} line${applied === 1 ? '' : 's'} categorised.`);
  }
};

commands['bank-check'] = async () => {
  const config = loadConfig();
  const client = createBankClient(config);
  if (!client) throw new Error('Bank sync is not configured (set ENABLE_BANKING_APP_ID and ENABLE_BANKING_KEY_FILE)');
  const app = await client.getApplication();
  console.log(`Application: ${app.name ?? '(unnamed)'}  environment: ${app.environment}  active: ${app.active}`);
  console.log(`Redirect URLs registered: ${(app.redirect_urls ?? []).join(', ') || '(none)'}`);
  console.log(`Redirect URL this app will send: ${config.publicUrl}/bank/callback`);
  for (const bank of banksOf(config)) {
    const list = await client.listAspsps(bank.country);
    const wanted = list.find((a) => a.name === bank.name);
    console.log(`\nBanks listed for ${bank.country}: ${list.length}`);
    if (wanted) {
      const days = Math.floor(Number(wanted.maximum_consent_validity) / 86400);
      console.log(`OK: "${bank.name}" is available. Longest consent: ${Number.isFinite(days) ? `${days} days` : 'unknown'}.`);
    } else {
      const first = bank.name.split(' ')[0].toLowerCase();
      const similar = list.map((a) => a.name).filter((n) => n.toLowerCase().includes(first));
      console.log(`NOT FOUND: "${bank.name}" (${bank.country}). ${similar.length ? `Similar names: ${similar.join('; ')}` : 'Run "budget-admin bank-list <country>" to see every name.'}`);
      process.exitCode = 1;
    }
  }
};

// Lists the bank names Enable Banking offers for a country, to copy into BANKS.
commands['bank-list'] = async (pool, args) => {
  const country = String(args._[1] ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('Usage: bank-list <two-letter country code>, for example CY or LT');
  const client = createBankClient(loadConfig());
  if (!client) throw new Error('Bank sync is not configured yet');
  const list = await client.listAspsps(country);
  console.log(`${list.length} banks for ${country}:`);
  for (const a of list) console.log(`  ${a.name}`);
};

const args = parseArgs(process.argv.slice(2));
const command = commands[args._[0]];
if (!command) {
  console.error(`Commands: ${Object.keys(commands).join(', ')}`);
  process.exit(2);
}

const pool = createPool(loadConfig().databaseUrl);
try {
  await migrate(pool);
  await command(pool, args);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

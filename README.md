# Household Budget

A self-hosted budgeting app for one household, built so more households can be added later.
Node.js 22, Fastify, PostgreSQL. Works on phone and desktop (installable web app).

Status: **stage 1 of 6** plus bank sync. Login with required two-factor codes, households, hardened
server install, nightly encrypted backups, and daily bank transaction sync through Enable Banking.
The monthly budget screens arrive in stage 2; until then synced transactions are stored as received.

## Install on Proxmox

1. Put this folder in a GitHub repository. It holds no secrets or personal data, so it can be public.
2. On the Proxmox host, as root, read then run the host script:

       bash -c "$(curl -fsSL https://raw.githubusercontent.com/<you>/<repo>/main/deploy/proxmox-create-vm.sh)"

   It asks a few questions (VM ID, storage, network, your SSH public key, the repository address),
   downloads the Debian 12 cloud image, checks its checksum, and creates the VM.
3. The VM installs everything on first boot (5 to 10 minutes). Follow it with
   `ssh budgetadmin@<address> sudo tail -f /var/log/budget-install.log`.
4. Follow the "Next steps" printed at the end of that log: create the household and two logins,
   connect the Cloudflare tunnel, and save the backup key.

Nothing is open to the internet. The app listens on 127.0.0.1 and is reached only through the tunnel.

## Bank sync (Enable Banking)

The app reads your Bank of Cyprus accounts through Enable Banking, a licensed account-information
provider. Access is read-only, lasts up to about 180 days per approval, and is renewed by logging in at
the bank again. The free "restricted" mode is for your own accounts only.

Do this before or while installing:

1. **Choose the address** the app will have, for example `https://budget.yourdomain.com` (a domain on
   Cloudflare). The bank redirect needs it, so it must be decided first.
2. In the Enable Banking Control Panel, **API applications > Add a new application**:
   - Environment: **Production** (Sandbox only returns fake data).
   - Key: "Generate in the browser and export private key". Save the downloaded `.pem` file somewhere
     safe; it cannot be downloaded again.
   - Application name: `Household Budget`.
   - Allowed redirect URLs: `https://budget.yourdomain.com/bank/callback` (exactly this, one line).
   - The optional fields can stay empty.
   - After registering, copy the **application ID** shown for it.
3. In the same application, press **Link accounts**, choose Cyprus > Bank of Cyprus, log in, and tick
   **every** account you want (personal, joint, credit card). In restricted mode, accounts you do not link
   here are silently left out later.
4. On the VM, once the tunnel is working:

       sudo budget-bank-setup --app-id <application ID> --key-file ~/your-key.pem --public-url https://budget.yourdomain.com

   It stores the key (readable only by the app), saves the settings, restarts the app, and runs a check
   that prints whether "Bank of Cyprus" is in Enable Banking's list and how long a consent can last.
5. Open the app, go to **Bank**, press **Connect Bank of Cyprus**, approve at the bank, and you land back in
   the app. The first sync loads up to two years of history if the bank allows it (else 90 days).
   Name each account and set its type (personal, joint, card).

After that a sync runs by itself once a day (after 05:00 local time), re-reading the last week so late
postings are caught. Duplicates are ignored, so re-syncing is always safe. About 14 days before the approval
ends the Bank page shows a warning; press **Reconnect** to renew it. Your labels and history are kept.

Good to know:
- Many banks allow only about 4 background fetches a day. One sync a day stays well within that.
- Only the last four digits of an account are stored, never full account numbers.
- Disconnecting asks the bank to end the approval; saved transactions stay.
- To offer more than one bank, add a `BANKS` line to `/etc/budget/env`, then `sudo systemctl restart budget`:
  `BANKS="Bank of Cyprus:CY,Revolut:LT"` (keep the quotes, the helper commands read this file as a shell script). Each entry is the exact name from `bank-list`, a colon, and the country
  code Enable Banking lists it under. Link each account in the Enable Banking portal first (restricted mode).
- If the check says the bank name is not found, set `BANK_ASPSP_NAME` in `/etc/budget/env` to the exact
  name it lists, then `sudo systemctl restart budget`.
- Not yet confirmed against the real service: this code was tested against a stand-in for the Enable Banking
  API built from their documentation. The first real connection may show small differences (for example in
  field names); send the error text and it can be adjusted quickly.

## Everyday commands (on the VM)

| Command | What it does |
| --- | --- |
| `sudo budget-update` | Backs up, pulls the latest code, restarts |
| `sudo budget-bank-setup ...` | Connects the Enable Banking application (see Bank sync) |
| `sudo budget-admin bank-check` | Checks the Enable Banking settings and that your banks are listed |
| `sudo budget-admin bank-list LT` | Lists the bank names Enable Banking offers for a country |
| `sudo budget-backup` | Encrypted database backup now (also runs nightly at 02:30) |
| `sudo budget-admin create-user ...` | Add a login |
| `sudo budget-admin reset-2fa --email x` | Lost phone: remove 2FA, set it up again at next login |
| `sudo budget-admin set-password --email x` | Reset a password and end its sessions |
| `journalctl -u budget -f` | App log |

Take a Proxmox snapshot before an update if you want a full rollback.

## Restore a backup

    age -d -i budget-backup-secret-key.txt budget-YYYYMMDD-HHMMSS.dump.age > restore.dump
    sudo systemctl stop budget
    sudo -u postgres pg_restore --clean --if-exists -d budget restore.dump
    sudo systemctl start budget

Backups stay on the VM for 14 days. For a copy off the machine, put a script at
`/etc/budget/offsite.sh` that receives the backup file path (scp, rclone, and so on).

## Security notes

- Passwords: scrypt. Two-factor (authenticator app) is required for every login; each code works once.
- 5 wrong attempts lock an account for 15 minutes. Login is also rate-limited per IP.
- 2FA seeds are encrypted in the database with `APP_KEY` (in `/etc/budget/env`). Keep a copy of that file.
- Sessions are random tokens stored hashed; the cookie is HttpOnly, SameSite=Lax, Secure, `__Host-` prefixed.
- Pages send a strict Content-Security-Policy and are never cached.
- The database has no network listener; the app connects over a local socket as an unprivileged user.
- There is no public sign-up. Accounts are created on the server with `budget-admin`.
- Bank access is read-only. The Enable Banking private key sits in `/etc/budget/enablebanking.pem`, readable only by root and the app user, never in the code repository.
- A bank login can only be completed by the owner who started it, within 15 minutes, once, using a random one-time `state` value.

## Development

    npm install
    createdb budget_test            # tests use postgres://postgres@localhost:5433/budget_test
    npm test                        # override with TEST_DATABASE_URL

Every table except `households` must carry a `household_id`, and every query function takes it as an
argument. `test/auth.test.js` includes a check that one household cannot see another's data.

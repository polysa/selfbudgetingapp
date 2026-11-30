-- Bank sync: connections to a bank (consent), the accounts they expose, and the raw transaction feed.
-- Raw bank lines are kept as received; later stages turn them into categorised spending.

CREATE TABLE bank_connections (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  provider      text NOT NULL DEFAULT 'enablebanking',
  aspsp_name    text NOT NULL,
  aspsp_country text NOT NULL,
  status        text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'active', 'expired', 'revoked', 'replaced', 'failed')),
  state         text UNIQUE,                 -- random value sent to the bank and checked on return
  session_id    text,
  valid_until   timestamptz,                 -- when the bank consent ends
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  connected_at  timestamptz,
  last_sync_at  timestamptz,
  last_error    text
);
CREATE INDEX bank_connections_household_idx ON bank_connections (household_id, created_at DESC);

CREATE TABLE accounts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id          uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  connection_id         uuid REFERENCES bank_connections(id) ON DELETE SET NULL,
  provider_uid          text,                -- the bank's id for the account inside the current session
  identification_hash   text,                -- stable across sessions, used to recognise the account again
  name                  text NOT NULL,
  kind                  text NOT NULL DEFAULT 'other' CHECK (kind IN ('personal', 'joint', 'card', 'cash', 'other')),
  last4                 text,
  currency              text NOT NULL DEFAULT 'EUR',
  balances              jsonb,
  balances_at           timestamptz,
  last_synced_through   date,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX accounts_identity_key ON accounts (household_id, identification_hash) WHERE identification_hash IS NOT NULL;
CREATE INDEX accounts_household_idx ON accounts (household_id);

CREATE TABLE bank_transactions (
  id            bigserial PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id   text NOT NULL,               -- bank reference, or a stable fingerprint when the bank gives none
  booking_date  date NOT NULL,
  amount        numeric(14, 2) NOT NULL,     -- negative = money out
  currency      text NOT NULL,
  description   text NOT NULL DEFAULT '',
  counterparty  text NOT NULL DEFAULT '',
  raw           jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, external_id)
);
CREATE INDEX bank_transactions_household_date_idx ON bank_transactions (household_id, booking_date DESC);

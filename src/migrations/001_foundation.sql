-- Foundation: households, users, sessions, audit log.
-- Every later table must carry household_id so households never see each other's data.

CREATE TABLE households (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  currency    text NOT NULL DEFAULT 'EUR',
  timezone    text NOT NULL DEFAULT 'Asia/Nicosia',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  household_id   uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  email          text NOT NULL,
  name           text NOT NULL,
  role           text NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  password_hash  text NOT NULL,
  totp_secret    text,                       -- encrypted with APP_KEY
  totp_enabled   boolean NOT NULL DEFAULT false,
  totp_last_step bigint NOT NULL DEFAULT 0,  -- blocks reusing the same code
  failed_logins  integer NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));
CREATE INDEX users_household_idx ON users (household_id);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash   text NOT NULL UNIQUE,         -- sha256 of the cookie value
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pending_2fa  boolean NOT NULL DEFAULT true,
  csrf_token   text NOT NULL,
  attempts     integer NOT NULL DEFAULT 0,   -- wrong 2FA codes in this session
  ip           text,
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE audit_log (
  id            bigserial PRIMARY KEY,
  household_id  uuid,
  user_id       uuid,
  action        text NOT NULL,
  detail        text,
  ip            text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_household_idx ON audit_log (household_id, created_at DESC);

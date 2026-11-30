-- Categories, auto-categorise rules, and a category on every bank line.

CREATE TABLE categories (
  id            bigserial PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name          text NOT NULL,
  grp           text NOT NULL,                -- the heading it is listed under, e.g. "Everyday"
  kind          text NOT NULL CHECK (kind IN ('expense', 'income', 'transfer', 'ignore')),
  sort          integer NOT NULL DEFAULT 0,
  archived      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, name)
);

-- "Anything whose counterparty or description contains <pattern> belongs in <category>".
CREATE TABLE category_rules (
  id            bigserial PRIMARY KEY,
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  pattern       text NOT NULL,                -- stored lower case
  category_id   bigint NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (household_id, pattern)
);

ALTER TABLE bank_transactions
  ADD COLUMN category_id    bigint REFERENCES categories(id) ON DELETE SET NULL,
  ADD COLUMN categorised_by text CHECK (categorised_by IN ('rule', 'manual')),
  ADD COLUMN note           text NOT NULL DEFAULT '';

CREATE INDEX bank_transactions_todo_idx ON bank_transactions (household_id, booking_date DESC) WHERE category_id IS NULL;
CREATE INDEX bank_transactions_category_idx ON bank_transactions (household_id, category_id, booking_date);

-- The monthly plan, and payments typed in by hand (cash and anything that never touches a bank account).

-- A planned amount applies from from_month until a later row for the same category replaces it.
CREATE TABLE budget_amounts (
  household_id  uuid NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  category_id   bigint NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  from_month    date NOT NULL,                -- always the first day of a month
  amount        numeric(12, 2) NOT NULL CHECK (amount >= 0),
  PRIMARY KEY (household_id, category_id, from_month)
);

ALTER TABLE bank_transactions
  ADD COLUMN source     text NOT NULL DEFAULT 'bank' CHECK (source IN ('bank', 'manual')),
  ADD COLUMN entered_by uuid REFERENCES users(id) ON DELETE SET NULL;

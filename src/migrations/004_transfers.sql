-- Two bank lines that are the same money moving between the household's own accounts share a transfer_id.
ALTER TABLE bank_transactions ADD COLUMN transfer_id uuid;
CREATE INDEX bank_transactions_transfer_idx ON bank_transactions (household_id, transfer_id) WHERE transfer_id IS NOT NULL;

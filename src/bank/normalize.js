import { createHash } from 'node:crypto';

// Turns one bank transaction (Enable Banking format) into a row for bank_transactions.
// Returns null if it has no usable date or amount.
export function normalizeTransaction(tx) {
  const date = tx.booking_date ?? tx.value_date ?? tx.transaction_date;
  const amountText = tx.transaction_amount?.amount;
  if (!date || amountText === undefined || amountText === null) return null;
  const magnitude = Math.abs(Number(amountText));
  if (!Number.isFinite(magnitude)) return null;

  const outgoing = tx.credit_debit_indicator === 'DBIT';
  const amount = (outgoing ? -magnitude : magnitude).toFixed(2);
  const description = [].concat(tx.remittance_information ?? []).filter(Boolean).join(' ').trim() || tx.note || '';
  const counterparty = (outgoing ? tx.creditor?.name : tx.debtor?.name) ?? '';

  return {
    baseId: tx.entry_reference || tx.transaction_id || null,
    bookingDate: String(date).slice(0, 10),
    amount,
    currency: tx.transaction_amount.currency ?? 'EUR',
    description,
    counterparty,
    balanceAfter: tx.balance_after_transaction?.amount ?? null,
    raw: tx,
  };
}

// Gives every row an id that stays the same each time the same transaction is fetched.
// Uses the bank's own reference when there is one; otherwise a fingerprint of the content.
// Rows that would share an id inside one fetch get a numbered suffix, so identical coffees
// on the same day are kept as separate lines instead of being merged.
export function assignExternalIds(rows) {
  const seen = new Map();
  return rows.map((row) => {
    const base =
      row.baseId ??
      `fp-${createHash('sha256')
        .update([row.bookingDate, row.amount, row.currency, row.description, row.counterparty, row.balanceAfter ?? ''].join('|'))
        .digest('hex')
        .slice(0, 24)}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { ...row, externalId: n === 0 ? base : `${base}#${n}` };
  });
}

// Last four characters of an IBAN or card number. Full numbers are never stored.
export function last4Of(accountId) {
  const value = accountId?.iban ?? accountId?.other?.identification ?? '';
  const clean = String(value).replace(/\s+/g, '');
  return clean.length >= 4 ? clean.slice(-4) : null;
}

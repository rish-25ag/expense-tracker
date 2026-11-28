import type { EntryType, Expense } from './types.ts';
import { transferAlreadyRecorded } from './transfers.ts';

/** A transaction read from a statement (see statementParser.ts). */
export interface StatementTxn {
  date: string;
  description: string;
  amount: number;
  direction: 'debit' | 'credit';
  /** spend = a real expense or credit; transfer = card bill payment, own-account transfer, investment. */
  kind: 'spend' | 'transfer';
  /** Category id, e.g. cat_food. */
  category: string;
}

export interface ReviewRow extends StatementTxn {
  key: string;
  /** Debits become expenses, credits become credit entries, transfers become transfers. */
  type: EntryType;
  selected: boolean;
  /** An entry of the same type, date and amount already exists. */
  duplicate: boolean;
}

export interface Review {
  rows: ReviewRow[];
  debits: number;
  credits: number;
}

/**
 * Builds the review list. Every row is pre-selected unless it is a likely duplicate
 * of an entry already in the app. Transfers (card bill payment, own-account transfer,
 * investment) are imported as transfers, which never count as spending or income.
 */
export function buildReview(
  txns: StatementTxn[],
  existing: (Pick<Expense, 'date' | 'amount' | 'type'> & Partial<Pick<Expense, 'accountId' | 'toAccountId'>>)[],
  /** The statement's account, to spot transfers already recorded from the other side. */
  accountId: string | null = null,
): Review {
  // Count existing entries per type+date+amount so two real ₹50 teas on one day
  // are matched against two existing ones, not one.
  const seen = new Map<string, number>();
  const keyOf = (type: EntryType, date: string, amount: number) => `${type}|${date}|${amount.toFixed(2)}`;
  for (const e of existing) {
    const k = keyOf(e.type, e.date, e.amount);
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const takeSeen = (k: string) => {
    const left = seen.get(k) ?? 0;
    if (left > 0) seen.set(k, left - 1);
    return left > 0;
  };
  const taken = new Set<number>();
  const rows = txns
    .map((t, i) => {
      const plain: EntryType = t.direction === 'credit' ? 'credit' : 'expense';
      const type: EntryType = t.kind === 'transfer' ? 'transfer' : plain;
      const duplicate =
        type === 'transfer'
          ? transferAlreadyRecorded(t, accountId, existing, taken) || takeSeen(keyOf(plain, t.date, t.amount))
          : takeSeen(keyOf(type, t.date, t.amount));
      return { ...t, key: String(i), type, duplicate, selected: !duplicate };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
  return {
    rows,
    debits: rows.filter((r) => r.direction === 'debit').length,
    credits: rows.filter((r) => r.direction === 'credit').length,
  };
}

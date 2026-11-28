/** A participant in a split. "me" is always the app's owner. */
export const ME = 'me';

export interface Category {
  id: string;
  name: string;
  icon: string; // emoji
  color: string; // hex
}

export interface Share {
  personId: string; // ME or a Person id
  amount: number; // in rupees, 2 decimals
}

/**
 * expense = money spent; credit = money in (refund, cashback, salary...); transfer = money moved
 * between your own accounts or into investments (card bill payment, self transfer, SIP...).
 * Only expenses count as spending.
 */
export type EntryType = 'expense' | 'credit' | 'transfer';

export interface Expense {
  id: string;
  type: EntryType;
  /** Card or bank account it was paid from / credited to, if known. */
  accountId: string | null;
  /** Transfers only: the account the money went to (null = outside the app, e.g. Zerodha). */
  toAccountId?: string | null;
  amount: number; // total bill amount
  categoryId: string | null;
  note: string;
  date: string; // YYYY-MM-DD
  paidBy: string; // ME or a Person id
  /** Empty = not split, the whole amount is mine. */
  shares: Share[];
  /** Shared with friends who have an account: it also appears (and can be edited) in their app. */
  shared?: boolean;
  /** Credits only: the parts of this credit that are money coming back for expenses (refunds). */
  refundFor?: { id: string; amount: number }[];
  /** Expenses only (computed): how much of it came back. */
  refunded?: number;
  /** Credits only (computed): how much of it is linked to existing expenses. */
  refundAllocated?: number;
}

export interface Person {
  id: string;
  name: string;
  /** The friend's account id when linked by email (shared expenses then appear in their app). */
  userId?: string | null;
  email?: string | null;
}

/** A bank account or credit card, detected from imported statements. */
export interface Account {
  id: string;
  name: string; // e.g. "Axis Card ••1234"
  bank: string;
  /** card / bank: found in a statement; other: added by you (e.g. Cash, UPI). */
  kind: 'card' | 'bank' | 'other';
  last4: string;
}

export interface Budget {
  id: string;
  categoryId: string;
  amount: number; // monthly limit
}

/** Money that moved between me and a person to settle up. */
export interface Settlement {
  id: string;
  personId: string;
  amount: number;
  /** 'paid' = I paid them, 'received' = they paid me. */
  direction: 'paid' | 'received';
  date: string;
  note: string;
  /** Recorded with a friend who has an account, so it also shows in their app. */
  shared?: boolean;
}

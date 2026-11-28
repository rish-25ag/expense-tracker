import type { Expense } from './types.ts';

export interface EntryFilter {
  /** Empty = all accounts. Several = any of them. */
  accountIds: string[];
  /** null = all categories. '' = uncategorised. */
  categoryId: string | null;
}

/** A transfer matches an account on either side (money left it or arrived in it). */
export function filterEntries<
  T extends Pick<Expense, 'accountId' | 'categoryId'> & Partial<Pick<Expense, 'toAccountId'>>,
>(entries: T[], f: EntryFilter): T[] {
  return entries.filter(
    (e) =>
      (f.accountIds.length === 0 ||
        (e.accountId !== null && f.accountIds.includes(e.accountId)) ||
        (!!e.toAccountId && f.accountIds.includes(e.toAccountId))) &&
      (f.categoryId === null || (e.categoryId ?? '') === f.categoryId),
  );
}

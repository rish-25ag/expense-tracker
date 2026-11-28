import type { Expense } from './types.ts';

export interface EntryFilter {
  /** Empty = all accounts. Several = any of them. */
  accountIds: string[];
  /** null = all categories. '' = uncategorised. */
  categoryId: string | null;
}

export function filterEntries<T extends Pick<Expense, 'accountId' | 'categoryId'>>(entries: T[], f: EntryFilter): T[] {
  return entries.filter(
    (e) =>
      (f.accountIds.length === 0 || (e.accountId !== null && f.accountIds.includes(e.accountId))) &&
      (f.categoryId === null || (e.categoryId ?? '') === f.categoryId),
  );
}

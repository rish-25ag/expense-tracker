import { router } from 'expo-router';
import type { Period } from './period';

/** Opens one category's entries for a period (from Expenses, Budgets or Insights). '' = uncategorised. */
export function openCategory(categoryId: string, period: Period, accountIds: string[] = []) {
  router.push({
    pathname: '/category/[id]',
    params: {
      id: categoryId || 'none',
      kind: period.kind,
      start: period.start,
      end: period.end,
      accounts: accountIds.join(','),
    },
  });
}

import { useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { useLocalSearchParams, useNavigation } from 'expo-router';
import { useQuery } from '../../lib/store';
import { listAccounts, listBudgets, listCategories, listExpensesBetween } from '../../db/repo';
import { myShare } from '../../lib/split';
import { formatINR, round2 } from '../../lib/money';
import { today } from '../../lib/dates';
import { periodContaining, periodLabel, type Period, type PeriodKind } from '../../lib/period';
import { filterEntries } from '../../lib/filters';
import type { Expense } from '../../lib/types';
import { Card, ProgressBar, colors, styles } from '../../components/ui';
import { PeriodSwitcher } from '../../components/PeriodSwitcher';
import { AccountFilter } from '../../components/Filters';
import { ExpenseList } from '../../components/ExpenseList';

/** All entries of one category for a period: opened by tapping a category in Budgets or Insights. */
export default function CategoryScreen() {
  const params = useLocalSearchParams<{ id: string; kind?: string; start?: string; end?: string; accounts?: string }>();
  const categoryId = params.id === 'none' ? '' : params.id;
  const navigation = useNavigation();

  const [period, setPeriod] = useState<Period>(() => {
    const kinds: PeriodKind[] = ['week', 'month', 'year', 'custom'];
    const kind = kinds.includes(params.kind as PeriodKind) ? (params.kind as PeriodKind) : 'month';
    if (params.start && params.end) return { kind, start: params.start, end: params.end };
    return periodContaining('month', today());
  });
  const [accountIds, setAccountIds] = useState<string[]>(() => (params.accounts ? params.accounts.split(',') : []));

  const categories = useQuery(listCategories, [], []);
  const accounts = useQuery(listAccounts, [], []);
  const budgets = useQuery(listBudgets, [], []);
  const all = useQuery(
    (db) => listExpensesBetween(db, period.start, period.end),
    [period.start, period.end],
    [] as Expense[],
  );
  const category = categories.find((c) => c.id === categoryId);
  const name = category ? `${category.icon} ${category.name}` : 'Uncategorised';
  useEffect(() => navigation.setOptions({ title: name }), [name, navigation]);

  const expenses = useMemo(
    () =>
      filterEntries(
        all.filter((e) => e.type !== 'transfer'),
        { accountIds, categoryId },
      ),
    [all, accountIds, categoryId],
  );
  const spent = round2(expenses.filter((e) => e.type === 'expense').reduce((a, e) => a + myShare(e), 0));
  const credited = round2(expenses.filter((e) => e.type === 'credit').reduce((a, e) => a + e.amount, 0));
  const budget =
    period.kind === 'month' && accountIds.length === 0 ? budgets.find((b) => b.categoryId === categoryId) : undefined;

  return (
    <View style={styles.screen}>
      <ExpenseList
        expenses={expenses}
        showAccount={accountIds.length !== 1}
        emptyTitle="Nothing in this category for this period"
        emptyHint="Try another period or account."
        header={
          <View style={{ gap: 12 }}>
            <PeriodSwitcher period={period} onChange={setPeriod} />
            <AccountFilter accounts={accounts} selected={accountIds} onChange={setAccountIds} />
            <Card>
              <Text style={styles.muted}>
                {name} · {periodLabel(period)} · {expenses.length} entr{expenses.length === 1 ? 'y' : 'ies'}
              </Text>
              <Text style={styles.big}>{formatINR(spent)}</Text>
              {credited > 0 ? (
                <Text style={{ color: colors.success, fontWeight: '600' }}>Credited +{formatINR(credited)}</Text>
              ) : null}
              {budget ? (
                <>
                  <ProgressBar value={spent} max={budget.amount} />
                  <Text style={[styles.muted, spent > budget.amount && { color: colors.danger }]}>
                    {spent > budget.amount
                      ? `⚠️ ${formatINR(round2(spent - budget.amount))} over the ${formatINR(budget.amount)} budget`
                      : `${formatINR(round2(budget.amount - spent))} left of the ${formatINR(budget.amount)} budget`}
                  </Text>
                </>
              ) : null}
            </Card>
          </View>
        }
      />
    </View>
  );
}

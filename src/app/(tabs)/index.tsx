import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '../../lib/store';
import { listAccounts, listBudgets, listCategories, listExpensesBetween } from '../../db/repo';
import { myShare } from '../../lib/split';
import { formatINR, round2 } from '../../lib/money';
import { today } from '../../lib/dates';
import { periodContaining, periodLabel, type Period } from '../../lib/period';
import { filterEntries } from '../../lib/filters';
import type { Expense } from '../../lib/types';
import { Card, ProgressBar, colors, styles } from '../../components/ui';
import { PeriodSwitcher } from '../../components/PeriodSwitcher';
import { AccountFilter, CategoryFilter } from '../../components/Filters';
import { ExpenseList } from '../../components/ExpenseList';
import { openCategory } from '../../lib/navigation';

export default function ExpensesScreen() {
  const [period, setPeriod] = useState<Period>(() => periodContaining('month', today()));
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const all = useQuery(
    (db) => listExpensesBetween(db, period.start, period.end),
    [period.start, period.end],
    [] as Expense[],
  );
  const categories = useQuery(listCategories, [], []);
  const budgets = useQuery(listBudgets, [], []);
  const accounts = useQuery(listAccounts, [], []);
  const acctById = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a])), [accounts]);
  const catById = useMemo(() => Object.fromEntries(categories.map((c) => [c.id, c])), [categories]);

  const expenses = useMemo(() => filterEntries(all, { accountIds, categoryId }), [all, accountIds, categoryId]);
  // Budgets are monthly and cover all accounts, so they show for an unfiltered month.
  const showBudgets = period.kind === 'month' && accountIds.length === 0 && categoryId === null;

  const { total, credited, over, budgetedSpent } = useMemo(() => {
    const byCat: Record<string, number> = {};
    let t = 0;
    let c = 0;
    for (const e of expenses) {
      // Credits are shown, but never count as spending.
      if (e.type === 'credit') {
        c += e.amount;
        continue;
      }
      const s = myShare(e);
      t += s;
      if (e.categoryId) byCat[e.categoryId] = (byCat[e.categoryId] ?? 0) + s;
    }
    return {
      total: round2(t),
      credited: round2(c),
      over: budgets.filter((b) => (byCat[b.categoryId] ?? 0) > b.amount && catById[b.categoryId]),
      // Compare budgets only against spending in the categories that have one.
      budgetedSpent: round2(
        budgets.filter((b) => catById[b.categoryId]).reduce((a, b) => a + (byCat[b.categoryId] ?? 0), 0),
      ),
    };
  }, [expenses, budgets, catById]);

  const budgetTotal = budgets.filter((b) => catById[b.categoryId]).reduce((a, b) => a + b.amount, 0);
  const scope = [
    accountIds.length === 1
      ? acctById[accountIds[0]]?.name
      : accountIds.length > 1
        ? `${accountIds.length} accounts`
        : null,
    categoryId !== null ? (catById[categoryId]?.name ?? 'Uncategorised') : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={styles.screen}>
      <ExpenseList
        expenses={expenses}
        showAccount={accountIds.length !== 1}
        emptyTitle={scope ? 'Nothing matches these filters' : 'No expenses in this period'}
        header={
          <View style={{ gap: 12 }}>
            <PeriodSwitcher period={period} onChange={setPeriod} />
            <AccountFilter accounts={accounts} selected={accountIds} onChange={setAccountIds} />
            <CategoryFilter categories={categories} selected={categoryId} onChange={setCategoryId} />
            <Card>
              <Text style={styles.muted}>
                {scope ? `Spent · ${scope}` : 'You spent'} · {periodLabel(period)}
              </Text>
              <Text style={styles.big}>{formatINR(total)}</Text>
              {credited > 0 ? (
                <Text style={{ color: colors.success, fontWeight: '600' }}>Credited +{formatINR(credited)}</Text>
              ) : null}
              {showBudgets && budgetTotal > 0 ? (
                <>
                  <ProgressBar value={budgetedSpent} max={budgetTotal} />
                  <Text style={styles.muted}>
                    {budgetedSpent <= budgetTotal
                      ? `${formatINR(round2(budgetTotal - budgetedSpent))} left of ${formatINR(budgetTotal)} budgeted`
                      : `${formatINR(round2(budgetedSpent - budgetTotal))} over your ${formatINR(budgetTotal)} budgets`}
                  </Text>
                </>
              ) : null}
              {showBudgets ? (
                <Text
                  onPress={() => router.navigate('/budgets')}
                  accessibilityRole="button"
                  style={{ color: colors.primary, fontWeight: '600' }}
                >
                  {budgetTotal > 0 ? '✏️ Edit budgets' : '🎯 Set monthly budgets'}
                </Text>
              ) : null}
            </Card>
            {(showBudgets ? over : []).map((b) => (
              <Pressable key={b.id} onPress={() => openCategory(b.categoryId, period)}>
                <View style={{ backgroundColor: colors.dangerSoft, borderRadius: 10, padding: 12 }}>
                  <Text style={{ color: colors.danger, fontWeight: '600' }}>
                    ⚠️ Over budget: {catById[b.categoryId].icon} {catById[b.categoryId].name} ›
                  </Text>
                </View>
              </Pressable>
            ))}
          </View>
        }
      />
      <Pressable
        style={styles.fab}
        onPress={() => router.push('/expense/new')}
        accessibilityLabel="Add expense"
        accessibilityRole="button"
      >
        <Text style={{ color: '#fff', fontSize: 32, lineHeight: 34 }}>+</Text>
      </Pressable>
    </View>
  );
}

import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '../../lib/store';
import {
  dismissedRefunds,
  listAccounts,
  listBudgets,
  listCategories,
  listExpenses,
  listExpensesBetween,
} from '../../db/repo';
import { creditLeft, findRefunds, spentShare } from '../../lib/refunds';
import { formatINR, round2 } from '../../lib/money';
import { today } from '../../lib/dates';
import { periodContaining, periodLabel, type Period } from '../../lib/period';
import { filterEntries } from '../../lib/filters';
import type { Expense } from '../../lib/types';
import { Card, Chip, ProgressBar, colors, styles } from '../../components/ui';
import { PeriodSwitcher } from '../../components/PeriodSwitcher';
import { AccountFilter, CategoryFilter } from '../../components/Filters';
import { ExpenseList } from '../../components/ExpenseList';
import { openCategory } from '../../lib/navigation';

export default function ExpensesScreen() {
  const [period, setPeriod] = useState<Period>(() => periodContaining('month', today()));
  const [accountIds, setAccountIds] = useState<string[]>([]);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [view, setView] = useState<'entries' | 'transfers'>('entries');
  const transfersView = view === 'transfers';
  const all = useQuery(
    (db) => listExpensesBetween(db, period.start, period.end),
    [period.start, period.end],
    [] as Expense[],
  );
  const categories = useQuery(listCategories, [], []);
  // Credits that look like money back for an expense and haven't been reviewed yet.
  const refundsToReview = useQuery(
    async (db) => findRefunds(await listExpenses(db), await dismissedRefunds(db)).length,
    [],
    0,
  );
  const budgets = useQuery(listBudgets, [], []);
  const accounts = useQuery(listAccounts, [], []);
  const acctById = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a])), [accounts]);
  const catById = useMemo(() => Object.fromEntries(categories.map((c) => [c.id, c])), [categories]);

  // Transfers (money moved between your own accounts) have their own list, never mixed with spending.
  const transfers = useMemo(
    () =>
      filterEntries(
        all.filter((e) => e.type === 'transfer'),
        { accountIds, categoryId: null },
      ),
    [all, accountIds],
  );
  const expenses = useMemo(
    () =>
      filterEntries(
        all.filter((e) => e.type !== 'transfer'),
        { accountIds, categoryId },
      ),
    [all, accountIds, categoryId],
  );
  const moved = round2(transfers.reduce((a, e) => a + e.amount, 0));
  // Budgets are monthly and cover all accounts, so they show for an unfiltered month.
  const showBudgets = !transfersView && period.kind === 'month' && accountIds.length === 0 && categoryId === null;

  const { total, credited, over, budgetedSpent } = useMemo(() => {
    const byCat: Record<string, number> = {};
    let t = 0;
    let c = 0;
    for (const e of expenses) {
      // Credits are shown, but never count as spending; money that came back for an
      // expense is taken off that expense instead of counting as a credit.
      if (e.type === 'credit') {
        c += creditLeft(e);
        continue;
      }
      const s = spentShare(e);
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
    categoryId !== null && !transfersView ? (catById[categoryId]?.name ?? 'Uncategorised') : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <View style={styles.screen}>
      <ExpenseList
        expenses={transfersView ? transfers : expenses}
        showAccount={accountIds.length !== 1}
        emptyTitle={
          scope
            ? 'Nothing matches these filters'
            : transfersView
              ? 'No transfers in this period'
              : 'No expenses in this period'
        }
        emptyHint={
          transfersView
            ? 'Card bill payments and money moved between your accounts show here. Settings → Find transfers converts older entries.'
            : undefined
        }
        header={
          <View style={{ gap: 12 }}>
            <View style={{ flexDirection: 'row', gap: 8 }}>
              <Chip label="Expenses & credits" selected={!transfersView} onPress={() => setView('entries')} />
              <Chip label="⇄ Transfers" selected={transfersView} onPress={() => setView('transfers')} />
            </View>
            <PeriodSwitcher period={period} onChange={setPeriod} />
            <AccountFilter accounts={accounts} selected={accountIds} onChange={setAccountIds} />
            {!transfersView && refundsToReview > 0 ? (
              <Pressable onPress={() => router.push('/refunds')} accessibilityRole="button">
                <View style={{ backgroundColor: colors.warningSoft, borderRadius: 10, padding: 12 }}>
                  <Text style={{ color: colors.warning, fontWeight: '600' }}>
                    ↩ {refundsToReview} credit{refundsToReview === 1 ? '' : 's'} may be money back for an expense.
                    Review ›
                  </Text>
                </View>
              </Pressable>
            ) : null}
            {transfersView ? null : (
              <CategoryFilter categories={categories} selected={categoryId} onChange={setCategoryId} />
            )}
            {transfersView ? (
              <Card>
                <Text style={styles.muted}>
                  Moved between accounts{scope ? ` · ${scope}` : ''} · {periodLabel(period)}
                </Text>
                <Text style={styles.big}>{formatINR(moved)}</Text>
                <Text style={styles.muted}>
                  {transfers.length} transfer{transfers.length === 1 ? '' : 's'}. Not counted as spending or income.
                </Text>
              </Card>
            ) : (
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
            )}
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
        onPress={() => router.push(transfersView ? '/expense/new?type=transfer' : '/expense/new')}
        accessibilityLabel={transfersView ? 'Add transfer' : 'Add expense'}
        accessibilityRole="button"
      >
        <Text style={{ color: '#fff', fontSize: 32, lineHeight: 34 }}>+</Text>
      </Pressable>
    </View>
  );
}

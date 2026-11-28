import { useMemo } from 'react';
import { Pressable, SectionList, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQuery } from '../lib/store';
import { listAccounts, listCategories, listPeople } from '../db/repo';
import { myShare } from '../lib/split';
import { creditLeft, spentShare } from '../lib/refunds';
import { formatINR, round2 } from '../lib/money';
import { dayLabel } from '../lib/dates';
import { ME, type Expense } from '../lib/types';
import { externalName, isExternal } from '../lib/sharing';
import { Card, Empty, colors, styles } from './ui';

/**
 * Entries grouped by day, newest first, each day with its total (my share of expenses,
 * and credits separately). Tapping an entry opens it for editing.
 */
export function ExpenseList({
  expenses,
  header,
  showAccount = true,
  emptyTitle = 'No expenses in this period',
  emptyHint = 'Tap + to add one, or import a statement from Settings.',
}: {
  expenses: Expense[];
  header?: React.ReactElement;
  /** Show the card / account name on each row (off when the list is already filtered to one). */
  showAccount?: boolean;
  emptyTitle?: string;
  emptyHint?: string;
}) {
  const categories = useQuery(listCategories, [], []);
  const people = useQuery(listPeople, [], []);
  const accounts = useQuery(listAccounts, [], []);
  const catById = useMemo(() => Object.fromEntries(categories.map((c) => [c.id, c])), [categories]);
  const nameById = useMemo(() => Object.fromEntries(people.map((p) => [p.id, p.name])), [people]);
  const acctById = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a])), [accounts]);

  const sections = useMemo(() => {
    const byDay = new Map<string, Expense[]>();
    for (const e of expenses) byDay.set(e.date, [...(byDay.get(e.date) ?? []), e]);
    return [...byDay.entries()].map(([date, data]) => ({
      date,
      data,
      // Money that came back is taken off the expense and doesn't count as a credit.
      spent: round2(data.reduce((a, e) => a + spentShare(e), 0)),
      credited: round2(data.reduce((a, e) => a + creditLeft(e), 0)),
      moved: round2(data.filter((e) => e.type === 'transfer').reduce((a, e) => a + e.amount, 0)),
    }));
  }, [expenses]);

  return (
    <SectionList
      contentContainerStyle={styles.content}
      sections={sections}
      keyExtractor={(e) => e.id}
      stickySectionHeadersEnabled={false}
      ListHeaderComponent={header}
      renderSectionHeader={({ section }) => (
        <View style={[styles.row, { marginTop: 8, justifyContent: 'space-between' }]}>
          <Text style={styles.sectionTitle}>{dayLabel(section.date)}</Text>
          <Text style={styles.sectionTitle}>
            {section.spent > 0 ? formatINR(section.spent) : ''}
            {section.spent > 0 && section.credited > 0 ? ' · ' : ''}
            {section.credited > 0 ? (
              <Text style={{ color: colors.success }}>+{formatINR(section.credited)}</Text>
            ) : null}
            {section.moved > 0 && (section.spent > 0 || section.credited > 0) ? ' · ' : ''}
            {section.moved > 0 ? `⇄ ${formatINR(section.moved)}` : ''}
          </Text>
        </View>
      )}
      renderItem={({ item: e }) => {
        const cat = e.categoryId ? catById[e.categoryId] : undefined;
        const split = e.shares.length > 0;
        const mine = myShare(e);
        const payer =
          e.paidBy === ME ? 'You' : isExternal(e.paidBy) ? externalName(e.paidBy) : (nameById[e.paidBy] ?? 'Someone');
        const isCredit = e.type === 'credit';
        const refunded = e.refunded ?? 0;
        const net = spentShare(e);
        const linked = e.refundAllocated ?? 0;
        const left = creditLeft(e);
        if (e.type === 'transfer') {
          const side = (aid: string | null | undefined) => (aid ? (acctById[aid]?.name ?? 'Account') : 'Outside');
          return (
            <Pressable onPress={() => router.push(`/expense/${e.id}`)}>
              <Card style={{ paddingVertical: 12 }}>
                <View style={styles.row}>
                  <View
                    style={{
                      width: 40,
                      height: 40,
                      borderRadius: 20,
                      backgroundColor: colors.primary + '1A',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text style={{ fontSize: 20, color: colors.primary }}>⇄</Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 16, color: colors.text }} numberOfLines={1}>
                      {e.note || 'Transfer'}
                    </Text>
                    <Text style={styles.muted} numberOfLines={1}>
                      {side(e.accountId)} → {side(e.toAccountId)}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 16, fontWeight: '600', color: colors.muted }}>{formatINR(e.amount)}</Text>
                </View>
              </Card>
            </Pressable>
          );
        }
        return (
          <Pressable onPress={() => router.push(`/expense/${e.id}`)}>
            <Card style={{ paddingVertical: 12 }}>
              <View style={styles.row}>
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 20,
                    backgroundColor: (cat?.color ?? '#8D8D8D') + '22',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  <Text style={{ fontSize: 20 }}>{cat?.icon ?? '🏷️'}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontSize: 16, color: colors.text }} numberOfLines={1}>
                    {e.note || cat?.name || 'Expense'}
                  </Text>
                  <Text style={styles.muted} numberOfLines={1}>
                    {isCredit
                      ? linked > 0
                        ? left > 0
                          ? '↩ Part refund'
                          : '↩ Money back'
                        : 'Credit'
                      : (cat?.name ?? 'Uncategorised')}
                    {!isCredit && refunded > 0 ? ` · ↩ ${formatINR(refunded)} back` : ''}
                    {split ? ` · split ${e.shares.length} ways · ${payer} paid` : ''}
                    {e.shared ? ' · 👥' : ''}
                    {showAccount && e.accountId ? ` · ${acctById[e.accountId]?.name ?? ''}` : ''}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text
                    style={{
                      fontSize: 16,
                      fontWeight: '600',
                      color: isCredit ? (left > 0 ? colors.success : colors.muted) : colors.text,
                    }}
                  >
                    {isCredit ? (left > 0 ? `+${formatINR(left)}` : formatINR(e.amount)) : formatINR(net)}
                  </Text>
                  {isCredit && linked > 0 && left > 0 ? (
                    <Text style={styles.muted}>of {formatINR(e.amount)}</Text>
                  ) : !isCredit && (split || refunded > 0) ? (
                    <Text style={styles.muted}>
                      {refunded > 0 ? `was ${formatINR(mine)}` : `of ${formatINR(e.amount)}`}
                    </Text>
                  ) : null}
                </View>
              </View>
            </Card>
          </Pressable>
        );
      }}
      ListEmptyComponent={<Empty title={emptyTitle} hint={emptyHint} />}
    />
  );
}

import { useMemo, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useApp, useQuery } from '../lib/store';
import { applyRefunds, dismissRefunds, dismissedRefunds, listAccounts, listExpenses } from '../db/repo';
import { findRefunds, type Confidence, type RefundProposal } from '../lib/refunds';
import { formatINR, round2 } from '../lib/money';
import { dayLabel } from '../lib/dates';
import type { Expense } from '../lib/types';
import { Button, Card, Chip, Empty, SectionTitle, colors, styles } from '../components/ui';

const GROUPS: { confidence: Confidence; title: string; hint: string }[] = [
  { confidence: 'high', title: 'Sure', hint: 'Reversals, and the same payee sending back the same amount.' },
  {
    confidence: 'medium',
    title: 'Likely',
    hint: 'Partial refunds, money returned by the same person, or someone paying back the exact amount of a booking.',
  },
  { confidence: 'low', title: 'Possible', hint: 'Weaker matches. Unticked; tick the ones that are right.' },
];

/**
 * Credits that are money coming back for an expense (refunds, reversals, friends paying you
 * back). Linking them takes the money off the expense, so spending shows what you really spent.
 */
export default function RefundsScreen() {
  const db = useSQLiteContext();
  const { changed } = useApp();
  const accounts = useQuery(listAccounts, [], []);
  const data = useQuery(
    async (db) => {
      const all = await listExpenses(db);
      return { all, proposals: findRefunds(all, await dismissedRefunds(db)) };
    },
    [],
    { all: [] as Expense[], proposals: [] as RefundProposal[] },
  );
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const byId = useMemo(() => Object.fromEntries(data.all.map((e) => [e.id, e])), [data.all]);
  const acct = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a.name])), [accounts]);
  // High and medium start ticked, low unticked; tapping flips it.
  const isOn = (p: RefundProposal) => (p.confidence !== 'low') !== toggled.has(p.creditId);
  const chosen = data.proposals.filter(isOn);
  const notChosen = data.proposals.filter((p) => !isOn(p));
  const total = round2(chosen.reduce((a, p) => a + p.parts.reduce((s, x) => s + x.amount, 0), 0));

  const flip = (id: string) =>
    setToggled((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const apply = async () => {
    setSaving(true);
    try {
      await applyRefunds(db, chosen);
      // Unticked ones won't be suggested again.
      await dismissRefunds(
        db,
        notChosen.map((p) => p.creditId),
      );
      changed();
      Alert.alert(
        'Done',
        chosen.length
          ? `${formatINR(total)} of credits linked as money back. Your spending now shows what you really spent.`
          : 'Nothing linked.',
      );
      router.back();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Card>
        <Text style={{ fontSize: 16, fontWeight: '600' }}>Money that came back</Text>
        <Text style={styles.muted}>
          A refund, a reversed payment or a friend paying you back isn’t income, and the expense it came back for wasn’t
          really spent. Linking them takes the money off the expense (a ₹10,000 flight with ₹8,500 refunded counts as
          ₹1,500) and the credit stops counting as a credit. Payments up to 60 days earlier are matched, in any account.
          Salary, interest, dividends and cashback are never matched.
        </Text>
      </Card>

      {data.proposals.length === 0 ? (
        <Card>
          <Empty title="Nothing to review" hint="No credits look like money back for an expense." />
        </Card>
      ) : (
        GROUPS.map((g) => {
          const items = data.proposals.filter((p) => p.confidence === g.confidence);
          if (!items.length) return null;
          return (
            <View key={g.confidence} style={{ gap: 12 }}>
              <SectionTitle>
                {g.title} · {items.length}
              </SectionTitle>
              <Text style={styles.muted}>{g.hint}</Text>
              {items.map((p) => {
                const c = byId[p.creditId];
                if (!c) return null;
                const on = isOn(p);
                return (
                  <Card key={p.creditId} style={{ opacity: on ? 1 : 0.55 }}>
                    <View style={[styles.row, { justifyContent: 'space-between' }]}>
                      <Chip
                        label={on ? '✓ Money back' : 'Not a refund'}
                        selected={on}
                        onPress={() => flip(p.creditId)}
                      />
                      <Text style={{ fontWeight: '600', color: colors.success }}>+{formatINR(c.amount)}</Text>
                    </View>
                    <Text style={{ fontSize: 15, color: colors.text }} numberOfLines={1}>
                      ↩ {c.note || 'Credit'}
                    </Text>
                    <Text style={styles.muted}>
                      {dayLabel(c.date)}
                      {c.accountId ? ` · ${acct[c.accountId] ?? ''}` : ''} · {p.reason}
                    </Text>
                    {p.parts.map((x) => {
                      const e = byId[x.id];
                      if (!e) return null;
                      const before = round2(e.amount - (e.refunded ?? 0));
                      return (
                        <Text key={x.id} style={{ color: colors.text }}>
                          for {e.note || 'expense'} · {dayLabel(e.date)}
                          {e.accountId ? ` · ${acct[e.accountId] ?? ''}` : ''}: {formatINR(before)} →{' '}
                          <Text style={{ fontWeight: '600' }}>{formatINR(round2(before - x.amount))}</Text>
                        </Text>
                      );
                    })}
                  </Card>
                );
              })}
            </View>
          );
        })
      )}

      {data.proposals.length ? (
        <Button
          title={chosen.length ? `Link ${chosen.length} · ${formatINR(total)} back` : 'Save (nothing linked)'}
          onPress={apply}
          disabled={saving}
        />
      ) : null}
    </ScrollView>
  );
}

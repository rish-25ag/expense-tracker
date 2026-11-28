import { useMemo, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useApp, useQuery } from '../lib/store';
import { applyTransfers, listAccounts, listExpenses } from '../db/repo';
import { findTransfers, type TransferProposal } from '../lib/transfers';
import { formatINR, round2 } from '../lib/money';
import { dayLabel } from '../lib/dates';
import { Button, Card, Chip, Empty, colors, styles } from '../components/ui';

const WAS: Record<string, string> = { expense: 'expense', credit: 'credit', transfer: 'transfer' };

/**
 * Converts existing entries that are really transfers (card bill payments, own-account moves,
 * investments), merging the two halves of the same move, after showing what would change.
 */
export default function FindTransfersScreen() {
  const db = useSQLiteContext();
  const { changed } = useApp();
  const accounts = useQuery(listAccounts, [], []);
  const proposals = useQuery(async (db) => findTransfers(await listExpenses(db)), [], [] as TransferProposal[]);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const acct = useMemo(() => Object.fromEntries(accounts.map((a) => [a.id, a.name])), [accounts]);
  const side = (id: string | null) => (id ? (acct[id] ?? 'Account') : 'Outside');
  const chosen = proposals.filter((p) => !skipped.has(p.key));
  const pairs = proposals.filter((p) => p.removeId).length;
  const total = round2(chosen.reduce((a, p) => a + p.amount, 0));

  const toggle = (key: string) =>
    setSkipped((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const apply = async () => {
    setSaving(true);
    try {
      await applyTransfers(db, chosen);
      changed();
      Alert.alert('Done', `${chosen.length} transfer${chosen.length === 1 ? '' : 's'} recorded.`);
      router.back();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Card>
        <Text style={{ fontSize: 16, fontWeight: '600' }}>Find transfers</Text>
        <Text style={styles.muted}>
          Card bill payments, money moved between your own accounts and investments (Zerodha, SIP, FD…) aren’t spending
          or income. These entries will become ⇄ transfers. When the same amount leaves one account and arrives in
          another within 3 days, the two entries are merged into one. Split and shared expenses are never touched.
          Untick anything that isn’t a transfer.
        </Text>
        {proposals.length ? (
          <Text style={styles.muted}>
            Found {proposals.length} ({pairs} pair{pairs === 1 ? '' : 's'} to merge).
          </Text>
        ) : null}
      </Card>

      {proposals.length === 0 ? (
        <Card>
          <Empty title="No transfers found" hint="Nothing in your expenses or credits looks like a transfer." />
        </Card>
      ) : (
        <>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <Chip label="Select all" onPress={() => setSkipped(new Set())} />
            <Chip label="Select none" onPress={() => setSkipped(new Set(proposals.map((p) => p.key)))} />
          </View>
          {proposals.map((p) => {
            const on = !skipped.has(p.key);
            return (
              <Card key={p.key} style={{ opacity: on ? 1 : 0.55 }}>
                <View style={[styles.row, { justifyContent: 'space-between' }]}>
                  <Chip label={on ? '✓ Transfer' : 'Leave as is'} selected={on} onPress={() => toggle(p.key)} />
                  <Text style={{ fontWeight: '600', color: colors.text }}>{formatINR(p.amount)}</Text>
                </View>
                <Text style={{ fontSize: 15, color: colors.text }} numberOfLines={1}>
                  {p.note || 'Transfer'}
                </Text>
                <Text style={styles.muted}>
                  {dayLabel(p.date)} · {side(p.fromAccountId)} → {side(p.toAccountId)}
                </Text>
                <Text style={styles.muted} numberOfLines={2}>
                  {p.removeId ? 'Merges: ' : 'Was: '}
                  {p.was.map((w) => `${WAS[w.type]} “${w.note || '—'}” (${dayLabel(w.date)})`).join(' + ')}
                </Text>
              </Card>
            );
          })}
          <Button
            title={
              chosen.length
                ? `Record ${chosen.length} transfer${chosen.length === 1 ? '' : 's'} · ${formatINR(total)}`
                : 'Nothing selected'
            }
            onPress={apply}
            disabled={!chosen.length || saving}
          />
        </>
      )}
    </ScrollView>
  );
}

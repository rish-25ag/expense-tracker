import { useMemo, useState } from 'react';
import { Alert, ScrollView, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useApp, useQuery } from '../lib/store';
import { applyCategoryChanges, listCategories, listExpenses } from '../db/repo';
import { proposeCategories, type CategoryChange } from '../lib/organise';
import { formatINR, round2 } from '../lib/money';
import { Button, Card, Chip, Empty, colors, styles } from '../components/ui';

/** Re-sorts entries left in "Other" / uncategorised using the merchant rules, after showing what would change. */
export default function OrganiseScreen() {
  const db = useSQLiteContext();
  const { changed } = useApp();
  const categories = useQuery(listCategories, [], []);
  const changes = useQuery(
    async (db) =>
      proposeCategories(
        await listExpenses(db),
        (await listCategories(db)).map((c) => c.id),
      ),
    [],
    [] as CategoryChange[],
  );
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);

  const catById = useMemo(() => Object.fromEntries(categories.map((c) => [c.id, c])), [categories]);
  const groups = useMemo(() => {
    const m = new Map<string, CategoryChange[]>();
    for (const c of changes) m.set(c.to, [...(m.get(c.to) ?? []), c]);
    return [...m.entries()].sort((a, b) => b[1].length - a[1].length);
  }, [changes]);
  const chosen = changes.filter((c) => !skipped.has(c.to));

  const toggle = (to: string) =>
    setSkipped((s) => {
      const n = new Set(s);
      if (n.has(to)) n.delete(to);
      else n.add(to);
      return n;
    });

  const apply = async () => {
    setSaving(true);
    try {
      await applyCategoryChanges(db, chosen);
      changed();
      Alert.alert('Done', `Moved ${chosen.length} entr${chosen.length === 1 ? 'y' : 'ies'} to better categories.`);
      router.back();
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Card>
        <Text style={{ fontSize: 16, fontWeight: '600' }}>Organise categories</Text>
        <Text style={styles.muted}>
          Entries in “Other” or without a category are matched against known merchants (Netflix → Subscriptions, Uber →
          Transport, Zerodha → Investments & insurance…). Entries you categorised yourself are not touched. Untick a
          group to leave it as it is.
        </Text>
      </Card>

      {groups.length === 0 ? (
        <Card>
          <Empty title="Nothing to re-sort" hint="Everything in “Other” is a payment the rules don’t recognise." />
        </Card>
      ) : (
        groups.map(([to, items]) => {
          const cat = catById[to];
          const on = !skipped.has(to);
          return (
            <Card key={to} style={{ opacity: on ? 1 : 0.55 }}>
              <View style={[styles.row, { justifyContent: 'space-between' }]}>
                <Chip
                  label={`${on ? '✓ ' : ''}${cat?.icon ?? ''} ${cat?.name ?? to}`}
                  selected={on}
                  color={cat?.color}
                  onPress={() => toggle(to)}
                />
                <Text style={{ fontWeight: '600', color: colors.text }}>
                  {items.length} · {formatINR(round2(items.reduce((a, c) => a + c.amount, 0)))}
                </Text>
              </View>
              <Text style={styles.muted} numberOfLines={2}>
                {[...new Set(items.map((c) => c.note))].slice(0, 6).join(', ')}
                {new Set(items.map((c) => c.note)).size > 6 ? '…' : ''}
              </Text>
            </Card>
          );
        })
      )}

      {groups.length ? (
        <Button
          title={chosen.length ? `Move ${chosen.length} entr${chosen.length === 1 ? 'y' : 'ies'}` : 'Nothing selected'}
          onPress={apply}
          disabled={!chosen.length || saving}
        />
      ) : null}
    </ScrollView>
  );
}

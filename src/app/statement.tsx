import { useMemo, useState } from 'react';
import { ActivityIndicator, Alert, FlatList, Pressable, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useApp, useQuery } from '../lib/store';
import {
  applyRefunds,
  dismissedRefunds,
  ensureAccount,
  listCategories,
  listExpenses,
  mergeTransferPairs,
  saveExpense,
} from '../db/repo';
import { findRefunds } from '../lib/refunds';
import { ParseError, parseStatementPdf, pickStatementPdf, type PickedPdf } from '../lib/statement';
import type { StatementAccount } from '../lib/statementParser';
import { buildReview, type ReviewRow } from '../lib/statementReview';
import { formatINR, round2 } from '../lib/money';
import { dayLabel } from '../lib/dates';
import { ME, type EntryType } from '../lib/types';
import { Button, Card, Chip, Field, colors, styles } from '../components/ui';

type Step = 'start' | 'password' | 'reading' | 'review';

export default function StatementImportScreen() {
  const db = useSQLiteContext();
  const { session, changed } = useApp();
  const categories = useQuery(listCategories, [], []);
  const [step, setStep] = useState<Step>('start');
  const [pdf, setPdf] = useState<PickedPdf | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<ReviewRow[]>([]);
  const [summary, setSummary] = useState({ debits: 0, credits: 0, pages: 0 });
  const [account, setAccount] = useState<StatementAccount | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const catById = useMemo(() => Object.fromEntries(categories.map((c) => [c.id, c])), [categories]);
  const selected = rows.filter((r) => r.selected);
  const total = (type: EntryType) => round2(selected.filter((r) => r.type === type).reduce((a, r) => a + r.amount, 0));
  const nExpenses = selected.filter((r) => r.type === 'expense').length;
  const nCredits = selected.filter((r) => r.type === 'credit').length;
  const nTransfers = selected.filter((r) => r.type === 'transfer').length;

  const read = async (file: PickedPdf, pw?: string) => {
    setError(null);
    setStep('reading');
    try {
      const res = await parseStatementPdf(file.base64, pw);
      const review = buildReview(res.transactions, await listExpenses(db), res.account?.id ?? null);
      setRows(review.rows);
      setSummary({
        debits: review.debits,
        credits: review.credits,
        pages: res.pages,
      });
      setAccount(res.account);
      setStep('review');
    } catch (e) {
      if (e instanceof ParseError && (e.code === 'password_required' || e.code === 'wrong_password')) {
        setError(e.code === 'wrong_password' ? 'That password didn’t work. Try again.' : null);
        setStep('password');
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
      setStep('start');
    }
  };

  const choose = async () => {
    try {
      const file = await pickStatementPdf();
      if (!file) return;
      setPdf(file);
      setPassword('');
      await read(file);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  // Switch a row between transfer and a normal expense / credit.
  const toggleTransfer = (key: string) =>
    setRows((rs) =>
      rs.map((r) =>
        r.key !== key
          ? r
          : { ...r, type: r.type === 'transfer' ? (r.direction === 'credit' ? 'credit' : 'expense') : 'transfer' },
      ),
    );
  const toggle = (key: string) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, selected: !r.selected } : r)));
  const setAll = (on: boolean) => setRows((rs) => rs.map((r) => ({ ...r, selected: on })));
  const setCategory = (key: string, category: string) => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, category } : r)));
    setEditingKey(null);
  };

  const importSelected = async () => {
    setSaving(true);
    try {
      const other = catById.cat_other?.id ?? null;
      const added = new Set<string>();
      await db.withTransactionAsync(async () => {
        if (account) await ensureAccount(db, account);
        for (const r of selected) {
          const isTransfer = r.type === 'transfer';
          const newId = await saveExpense(db, {
            type: r.type,
            // A transfer read from this statement: money left it (debit) or arrived in it (credit).
            accountId: isTransfer && r.direction === 'credit' ? null : (account?.id ?? null),
            toAccountId: isTransfer && r.direction === 'credit' ? (account?.id ?? null) : null,
            amount: r.amount,
            categoryId: catById[r.category]?.id ?? other,
            note: r.description,
            date: r.date,
            paidBy: ME,
            shares: [],
          });
          added.add(newId);
        }
      });
      // The other half may already be in from another statement (e.g. the bank side of a card bill).
      await mergeTransferPairs(db);
      // Sure refunds (reversals, same payee sending the same amount back) that involve this
      // statement are linked now; less certain ones wait in Settings -> Find refunds.
      const sure = findRefunds(await listExpenses(db), await dismissedRefunds(db)).filter(
        (p) => p.confidence === 'high' && (added.has(p.creditId) || p.parts.some((x) => added.has(x.id))),
      );
      await applyRefunds(db, sure);
      changed();
      const parts = [];
      if (nExpenses) parts.push(`${nExpenses} expense${nExpenses === 1 ? '' : 's'} (${formatINR(total('expense'))})`);
      if (nCredits) parts.push(`${nCredits} credit${nCredits === 1 ? '' : 's'} (${formatINR(total('credit'))})`);
      if (nTransfers)
        parts.push(`${nTransfers} transfer${nTransfers === 1 ? '' : 's'} (${formatINR(total('transfer'))})`);
      Alert.alert(
        'Statement imported',
        `Added ${parts.join(', ')}${account ? ` to ${account.name}` : ''}.` +
          (sure.length
            ? ` Linked ${sure.length} refund${sure.length === 1 ? '' : 's'} to the payments they came back for.`
            : ''),
      );
      router.back();
    } catch (e) {
      Alert.alert('Import failed', String(e));
    } finally {
      setSaving(false);
    }
  };

  if (!session) {
    return (
      <View style={[styles.screen, styles.content]}>
        <Card>
          <Text style={{ fontSize: 16, fontWeight: '600' }}>Sign in first</Text>
          <Text style={styles.muted}>Statements are read by your cloud server, so you need to be signed in.</Text>
          <Button title="Sign in" onPress={() => router.push('/login')} />
        </Card>
      </View>
    );
  }

  if (step === 'reading') {
    return (
      <View
        style={[
          styles.screen,
          {
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            padding: 24,
          },
        ]}
      >
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={{ fontSize: 16, fontWeight: '600' }}>Reading your statement…</Text>
        <Text style={[styles.muted, { textAlign: 'center' }]}>This takes a few seconds.</Text>
      </View>
    );
  }

  if (step === 'review') {
    return (
      <View style={styles.screen}>
        <FlatList
          data={rows}
          keyExtractor={(r) => r.key}
          contentContainerStyle={[styles.content, { paddingBottom: 140 }]}
          ListHeaderComponent={
            <View style={{ gap: 12 }}>
              <Card>
                <Text style={{ fontSize: 16, fontWeight: '600' }}>
                  {account ? `💳 ${account.name}` : 'Account not recognised'}
                </Text>
                <Text style={styles.muted}>
                  Found {summary.debits} debit{summary.debits === 1 ? '' : 's'} and {summary.credits} credit
                  {summary.credits === 1 ? '' : 's'} in {summary.pages} page
                  {summary.pages === 1 ? '' : 's'}. Debits are added as expenses and credits (refunds, cashback, money
                  received) as credit entries. Card bill payments, transfers between your accounts and investments are
                  added as ⇄ transfers, which count as neither spending nor income; tap ⇄ to change that. Possible
                  duplicates start unticked. Tap a category to change it.
                </Text>
                <View style={{ flexDirection: 'row', gap: 8 }}>
                  <Chip label="Select all" onPress={() => setAll(true)} />
                  <Chip label="Select none" onPress={() => setAll(false)} />
                </View>
              </Card>
            </View>
          }
          renderItem={({ item: r }) => {
            const cat = catById[r.category] ?? catById.cat_other;
            return (
              <Card style={{ paddingVertical: 12, opacity: r.selected ? 1 : 0.6 }}>
                <Pressable
                  onPress={() => toggle(r.key)}
                  style={styles.row}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: r.selected }}
                >
                  <View
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 6,
                      borderWidth: 2,
                      borderColor: r.selected ? colors.primary : colors.border,
                      backgroundColor: r.selected ? colors.primary : 'transparent',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {r.selected ? (
                      <Text
                        style={{
                          color: '#fff',
                          fontSize: 13,
                          fontWeight: '700',
                        }}
                      >
                        ✓
                      </Text>
                    ) : null}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 15 }} numberOfLines={1}>
                      {r.description}
                    </Text>
                    <Text style={styles.muted}>
                      {dayLabel(r.date)}
                      {r.type === 'transfer'
                        ? r.direction === 'credit'
                          ? ' · into this account'
                          : ' · out of this account'
                        : ''}
                    </Text>
                  </View>
                  <Text
                    style={{
                      fontSize: 15,
                      fontWeight: '600',
                      color: r.type === 'credit' ? colors.success : colors.text,
                    }}
                  >
                    {r.type === 'credit' ? '+' : ''}
                    {formatINR(r.amount)}
                  </Text>
                </Pressable>
                <View
                  style={{
                    flexDirection: 'row',
                    flexWrap: 'wrap',
                    gap: 6,
                    alignItems: 'center',
                  }}
                >
                  {r.type === 'transfer' ? null : (
                    <Chip
                      label={`${cat?.icon ?? '📦'} ${cat?.name ?? 'Other'}`}
                      selected={editingKey === r.key}
                      onPress={() => setEditingKey(editingKey === r.key ? null : r.key)}
                    />
                  )}
                  {r.type === 'credit' ? <Badge text="Credit" color={colors.success} bg={colors.successSoft} /> : null}
                  <Chip
                    label={r.type === 'transfer' ? '⇄ Transfer' : '⇄ Mark as transfer'}
                    selected={r.type === 'transfer'}
                    onPress={() => toggleTransfer(r.key)}
                  />
                  {r.duplicate ? <Badge text="Already added?" color={colors.danger} bg={colors.dangerSoft} /> : null}
                </View>
                {editingKey === r.key ? (
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {categories.map((c) => (
                      <Chip
                        key={c.id}
                        label={`${c.icon} ${c.name}`}
                        color={c.color}
                        selected={c.id === (cat?.id ?? r.category)}
                        onPress={() => setCategory(r.key, c.id)}
                      />
                    ))}
                  </View>
                ) : null}
              </Card>
            );
          }}
        />
        <View
          style={{
            position: 'absolute',
            left: 16,
            right: 16,
            bottom: 24,
            gap: 8,
          }}
        >
          <Button
            title={
              selected.length
                ? [
                    nExpenses ? `${nExpenses} expense${nExpenses === 1 ? '' : 's'} ${formatINR(total('expense'))}` : '',
                    nCredits ? `${nCredits} credit${nCredits === 1 ? '' : 's'} +${formatINR(total('credit'))}` : '',
                    nTransfers ? `${nTransfers} transfer${nTransfers === 1 ? '' : 's'}` : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')
                    .replace(/^/, 'Add ')
                : 'Select entries to add'
            }
            onPress={importSelected}
            disabled={!selected.length || saving}
          />
        </View>
      </View>
    );
  }

  // start / password
  return (
    <View style={[styles.screen, styles.content]}>
      {step === 'password' && pdf ? (
        <Card>
          <Text style={{ fontSize: 16, fontWeight: '600' }}>🔒 {pdf.name} is password-protected</Text>
          <Text style={styles.muted}>
            Bank statement passwords are usually given in the email the statement came with, e.g. your customer ID, or
            part of your name with your date of birth.
          </Text>
          <Field
            label="PDF password"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            autoFocus
            onSubmitEditing={() => password && read(pdf, password)}
          />
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          <Button title="Unlock and read" onPress={() => read(pdf, password)} disabled={!password} />
          <Button title="Choose a different PDF" variant="ghost" onPress={choose} />
        </Card>
      ) : (
        <Card>
          <Text style={{ fontSize: 16, fontWeight: '600' }}>Import a bank or credit card statement</Text>
          <Text style={styles.muted}>
            Pick the PDF your bank emails you or that you download from net banking. The app reads every transaction and
            you review them before anything is added. Debits become expenses, credits become credit entries. Free: no AI
            is used.
          </Text>
          {error ? <Text style={{ color: colors.danger }}>{error}</Text> : null}
          <Button title="Choose PDF" onPress={choose} />
          <Text style={styles.muted}>
            Privacy: the PDF and its password go only to your own Supabase server, which unlocks it and sends the text
            back. It doesn’t save the file or the password.
          </Text>
        </Card>
      )}
    </View>
  );
}

function Badge({ text, color, bg }: { text: string; color: string; bg: string }) {
  return (
    <View
      style={{
        backgroundColor: bg,
        borderRadius: 999,
        paddingHorizontal: 10,
        paddingVertical: 4,
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: '600' }}>{text}</Text>
    </View>
  );
}

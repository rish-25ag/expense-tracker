import { useEffect, useMemo, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import { router, useLocalSearchParams, useNavigation } from 'expo-router';
import { useSQLiteContext } from 'expo-sqlite';
import { useApp, useQuery } from '../../lib/store';
import {
  addOwnAccount,
  deleteExpense,
  listAccounts,
  getExpense,
  listBudgets,
  listCategories,
  listPeople,
  refundsOf,
  unlinkRefund,
  savePerson,
  saveExpense,
  spendByCategory,
} from '../../db/repo';
import { formatINR, parseAmount, round2, splitEqually } from '../../lib/money';
import { monthOf, today } from '../../lib/dates';
import { validateShares } from '../../lib/split';
import { ME, type EntryType, type Share } from '../../lib/types';
import { externalName, involvesAccounts, isExternal } from '../../lib/sharing';
import { Button, Card, Chip, DateField, Field, colors, styles } from '../../components/ui';

type SplitMode = 'equal' | 'custom';

export default function ExpenseEditor() {
  const { id, type: typeParam } = useLocalSearchParams<{ id: string; type?: string }>();
  const isNew = id === 'new';
  const db = useSQLiteContext();
  const { changed } = useApp();
  const navigation = useNavigation();
  const categories = useQuery(listCategories, [], []);
  const people = useQuery(listPeople, [], []);

  const [loaded, setLoaded] = useState(isNew);
  const [type, setType] = useState<EntryType>(typeParam === 'transfer' ? 'transfer' : 'expense');
  const isTransfer = type === 'transfer';
  const [accountId, setAccountId] = useState<string | null>(null);
  const [toAccountId, setToAccountId] = useState<string | null>(null);
  const accounts = useQuery(listAccounts, [], []);
  const [newAccount, setNewAccount] = useState('');
  const addAccount = async () => {
    const name = newAccount.trim();
    if (!name) return;
    const existing = accounts.find((a) => a.name.toLowerCase() === name.toLowerCase());
    const aid = existing ? existing.id : await addOwnAccount(db, name);
    // For a transfer, a new account fills whichever side is still empty.
    if (isTransfer && accountId !== null && toAccountId === null) setToAccountId(aid);
    else setAccountId(aid);
    setNewAccount('');
    changed();
  };
  const [amountText, setAmountText] = useState('');
  const [pickedCategoryId, setCategoryId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [date, setDate] = useState(today());
  const [isSplit, setIsSplit] = useState(false);
  const [withIds, setWithIds] = useState<string[]>([]); // people in the split, besides me
  const [paidBy, setPaidBy] = useState<string>(ME);
  const [mode, setMode] = useState<SplitMode>('equal');
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [newPerson, setNewPerson] = useState('');
  // Money-back links: on an expense, the credits that came back for it; on a credit, the expenses it's for.
  const links = useQuery(
    async (db) => {
      if (isNew) return [];
      const e = await getExpense(db, id);
      if (!e) return [];
      if (e.type === 'expense') {
        return (await refundsOf(db, id)).map((r) => ({
          key: r.credit.id,
          label: `+${formatINR(r.amount)} from ${r.credit.note || 'a credit'} · ${r.credit.date}`,
          unlink: () =>
            unlinkRefund(
              db,
              r.credit.id,
              (r.credit.refundFor ?? []).filter((p) => p.id !== id),
            ),
        }));
      }
      if (e.type === 'credit') {
        const parts = e.refundFor ?? [];
        const targets = await Promise.all(parts.map((p) => getExpense(db, p.id)));
        return parts.map((p, i) => ({
          key: p.id,
          label: `${formatINR(p.amount)} back for ${targets[i]?.note || 'an expense'} · ${targets[i]?.date ?? 'deleted'}`,
          unlink: () =>
            unlinkRefund(
              db,
              id,
              parts.filter((x) => x.id !== p.id),
            ),
        }));
      }
      return [];
    },
    [id],
    [] as { key: string; label: string; unlink: () => Promise<void> }[],
  );

  useEffect(() => {
    if (isNew) return;
    getExpense(db, id).then((e) => {
      if (!e) return router.back();
      setType(e.type);
      setAccountId(e.accountId);
      setToAccountId(e.toAccountId ?? null);
      setAmountText(String(e.amount));
      setCategoryId(e.categoryId);
      setNote(e.note);
      setDate(e.date);
      setPaidBy(e.paidBy);
      if (e.shares.length) {
        setIsSplit(true);
        setWithIds(e.shares.filter((s) => s.personId !== ME).map((s) => s.personId));
        const eq = splitEqually(e.amount, e.shares.length);
        const isEqual = e.shares.every((s) => eq.includes(s.amount));
        setMode(isEqual ? 'equal' : 'custom');
        setCustom(Object.fromEntries(e.shares.map((s) => [s.personId, String(s.amount)])));
      }
      setLoaded(true);
    });
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // New expenses default to the first category until the user picks one.
  const categoryId = pickedCategoryId ?? (isNew ? (categories[0]?.id ?? null) : null);
  useEffect(() => {
    const noun = type;
    navigation.setOptions({ title: isNew ? `Add ${noun}` : `Edit ${noun}` });
  }, [type, isNew, navigation]);

  const amount = parseAmount(amountText);
  const participants = [ME, ...withIds];
  const peopleById = useMemo(() => Object.fromEntries(people.map((p) => [p.id, p])), [people]);
  const nameOf = (pid: string) =>
    pid === ME ? 'You' : isExternal(pid) ? externalName(pid) : (peopleById[pid]?.name ?? '?');
  // Friends with an account in this split: they'll see the expense in their app.
  const linkedNames = withIds.filter((pid) => peopleById[pid]?.userId).map(nameOf);

  const shares: Share[] = useMemo(() => {
    if (!isSplit || withIds.length === 0) return [];
    if (mode === 'equal') {
      const parts = splitEqually(amount > 0 ? amount : 0, participants.length);
      return participants.map((pid, i) => ({
        personId: pid,
        amount: parts[i],
      }));
    }
    return participants.map((pid) => ({
      personId: pid,
      amount: parseAmount(custom[pid] ?? '') || 0,
    }));
  }, [isSplit, withIds, mode, amount, custom]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleWith = (pid: string) => {
    setWithIds((ids) => (ids.includes(pid) ? ids.filter((x) => x !== pid) : [...ids, pid]));
    if (paidBy === pid) setPaidBy(ME);
  };

  const addPerson = async () => {
    const name = newPerson.trim();
    if (!name) return;
    const pid = await savePerson(db, { name });
    setNewPerson('');
    setWithIds((ids) => [...ids, pid]);
    changed();
  };

  const save = async () => {
    if (!(amount > 0)) return Alert.alert('Enter an amount', 'The amount must be more than ₹0.');
    if (isTransfer && accountId && accountId === toAccountId)
      return Alert.alert('Pick two accounts', 'A transfer goes from one account to a different one.');
    if (!isTransfer && isSplit && withIds.length === 0)
      return Alert.alert('Pick people', 'Choose who you split this with.');
    if (shares.length && type === 'expense') {
      const err = validateShares(amount, shares);
      if (err) return Alert.alert('Shares don’t add up', err);
    }
    const isExpense = type === 'expense';
    const finalShares = isExpense ? shares : [];
    const finalPaidBy = finalShares.length ? paidBy : ME;
    await saveExpense(db, {
      id: isNew ? undefined : id,
      type,
      accountId,
      toAccountId: isTransfer ? toAccountId : null,
      amount,
      categoryId: isTransfer ? null : categoryId,
      note,
      date,
      paidBy: finalPaidBy,
      shares: finalShares,
      shared: finalShares.length > 0 && involvesAccounts(finalShares, finalPaidBy, peopleById),
    });
    changed();

    // Budget warning for this category's month (only expenses count as spending).
    if (categoryId && isExpense) {
      const budget = (await listBudgets(db)).find((b) => b.categoryId === categoryId);
      if (budget) {
        const spent = (await spendByCategory(db, monthOf(date)))[categoryId] ?? 0;
        const cat = categories.find((c) => c.id === categoryId);
        if (spent > budget.amount) {
          Alert.alert(
            '⚠️ Over budget',
            `${cat?.name}: ${formatINR(spent)} spent of ${formatINR(budget.amount)} this month (${formatINR(round2(spent - budget.amount))} over).`,
          );
        } else if (spent >= budget.amount * 0.8) {
          Alert.alert(
            'Heads up',
            `${cat?.name}: ${Math.round((spent / budget.amount) * 100)}% of this month’s budget used.`,
          );
        }
      }
    }
    router.back();
  };

  const remove = () =>
    Alert.alert(`Delete ${type}?`, 'This can’t be undone.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          await deleteExpense(db, id);
          changed();
          router.back();
        },
      },
    ]);

  if (!loaded) return <View style={styles.screen} />;

  const customSum = round2(shares.reduce((a, s) => a + s.amount, 0));

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Chip label="Expense" selected={type === 'expense'} onPress={() => setType('expense')} />
          <Chip label="Credit" color={colors.success} selected={type === 'credit'} onPress={() => setType('credit')} />
          <Chip label="⇄ Transfer" selected={isTransfer} onPress={() => setType('transfer')} />
        </View>
        {isTransfer ? (
          <Text style={styles.muted}>
            Money moved between your own accounts or into investments (card bill, self transfer, SIP). Not counted as
            spending or income.
          </Text>
        ) : null}
        <Card>
          <Text style={styles.label}>
            {type === 'credit' ? 'Amount received' : isTransfer ? 'Amount moved' : 'Amount'}
          </Text>
          <View style={[styles.row, { gap: 4 }]}>
            <Text style={[styles.big, { color: colors.muted }]}>₹</Text>
            <TextInput
              value={amountText}
              onChangeText={setAmountText}
              keyboardType="decimal-pad"
              placeholder="0"
              placeholderTextColor={colors.muted}
              autoFocus={isNew}
              style={[styles.big, { flex: 1, padding: 0 }]}
              accessibilityLabel="Amount in rupees"
            />
          </View>
        </Card>

        {links.length ? (
          <Card>
            <Text style={styles.label}>{type === 'credit' ? '↩ Money back for' : '↩ Money that came back'}</Text>
            <Text style={styles.muted}>
              {type === 'credit'
                ? 'This part isn’t counted as a credit; it’s taken off these expenses.'
                : 'Taken off this expense, so only the rest counts as spending.'}
            </Text>
            {links.map((l) => (
              <View key={l.key} style={[styles.row, { justifyContent: 'space-between' }]}>
                <Text style={[styles.rowText, { flex: 1 }]}>{l.label}</Text>
                <Button
                  title="Unlink"
                  variant="secondary"
                  onPress={async () => {
                    await l.unlink();
                    changed();
                  }}
                />
              </View>
            ))}
          </Card>
        ) : null}

        {isTransfer ? null : (
          <Card>
            <Text style={styles.label}>Category</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {categories.map((c) => (
                <Chip
                  key={c.id}
                  label={`${c.icon} ${c.name}`}
                  selected={categoryId === c.id}
                  onPress={() => setCategoryId(c.id)}
                  color={c.color}
                />
              ))}
            </View>
          </Card>
        )}

        <Card>
          <Field label="Note" value={note} onChangeText={setNote} placeholder="e.g. Dinner at Toit" />
          <DateField value={date} onChange={setDate} />
        </Card>

        <Card>
          <Text style={styles.label}>{type === 'credit' ? 'Received in' : isTransfer ? 'From' : 'Paid with'}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            <Chip
              label={isTransfer ? 'Outside / not set' : 'Not set'}
              selected={accountId === null}
              onPress={() => setAccountId(null)}
            />
            {accounts.map((a) => (
              <Chip
                key={a.id}
                label={`${a.kind === 'other' ? '👛' : '💳'} ${a.name}`}
                selected={accountId === a.id}
                onPress={() => setAccountId(a.id)}
              />
            ))}
          </View>
          {isTransfer ? (
            <>
              <Text style={styles.label}>To</Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                <Chip label="Outside / not set" selected={toAccountId === null} onPress={() => setToAccountId(null)} />
                {accounts.map((a) => (
                  <Chip
                    key={a.id}
                    label={`${a.kind === 'other' ? '👛' : '💳'} ${a.name}`}
                    selected={toAccountId === a.id}
                    onPress={() => setToAccountId(a.id)}
                  />
                ))}
              </View>
            </>
          ) : null}
          <View style={styles.row}>
            <TextInput
              value={newAccount}
              onChangeText={setNewAccount}
              placeholder="Add an account, e.g. Cash or HDFC UPI"
              placeholderTextColor={colors.muted}
              onSubmitEditing={addAccount}
              returnKeyType="done"
              style={[styles.input, { flex: 1 }]}
            />
            <Button title="Add" variant="secondary" onPress={addAccount} />
          </View>
        </Card>

        {type === 'expense' ? (
          <Card>
            <View style={styles.row}>
              <Text style={styles.rowText}>Split this expense</Text>
              <Switch value={isSplit} onValueChange={setIsSplit} trackColor={{ true: colors.primary }} />
            </View>
            {isSplit ? (
              <View style={{ gap: 12 }}>
                <Text style={styles.label}>With</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {people.map((p) => (
                    <Chip
                      key={p.id}
                      label={p.userId ? `🔗 ${p.name}` : p.name}
                      selected={withIds.includes(p.id)}
                      onPress={() => toggleWith(p.id)}
                    />
                  ))}
                </View>
                <View style={styles.row}>
                  <TextInput
                    value={newPerson}
                    onChangeText={setNewPerson}
                    placeholder="Add a friend by name"
                    placeholderTextColor={colors.muted}
                    onSubmitEditing={addPerson}
                    returnKeyType="done"
                    style={[styles.input, { flex: 1 }]}
                  />
                  <Button title="Add" variant="secondary" onPress={addPerson} />
                </View>

                {linkedNames.length ? (
                  <Text style={{ color: colors.primary }}>
                    👥 {linkedNames.join(', ')} will see this expense in their app and can edit it.
                  </Text>
                ) : null}

                {withIds.length ? (
                  <>
                    <Text style={styles.label}>Paid by</Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                      {participants.map((pid) => (
                        <Chip key={pid} label={nameOf(pid)} selected={paidBy === pid} onPress={() => setPaidBy(pid)} />
                      ))}
                    </View>

                    <Text style={styles.label}>Split</Text>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <Chip label="Equally" selected={mode === 'equal'} onPress={() => setMode('equal')} />
                      <Chip
                        label="Custom amounts"
                        selected={mode === 'custom'}
                        onPress={() => {
                          setCustom(Object.fromEntries(shares.map((s) => [s.personId, String(s.amount)])));
                          setMode('custom');
                        }}
                      />
                    </View>

                    {participants.map((pid, i) => (
                      <View key={pid} style={styles.row}>
                        <Text style={styles.rowText}>{nameOf(pid)}</Text>
                        {mode === 'equal' ? (
                          <Text style={{ fontSize: 16, color: colors.text }}>{formatINR(shares[i]?.amount ?? 0)}</Text>
                        ) : (
                          <TextInput
                            value={custom[pid] ?? ''}
                            onChangeText={(t) => setCustom((c) => ({ ...c, [pid]: t }))}
                            keyboardType="decimal-pad"
                            placeholder="0"
                            placeholderTextColor={colors.muted}
                            style={[
                              styles.input,
                              {
                                width: 120,
                                textAlign: 'right',
                                paddingVertical: 8,
                              },
                            ]}
                          />
                        )}
                      </View>
                    ))}
                    {mode === 'custom' && amount > 0 && customSum !== round2(amount) ? (
                      <Text style={{ color: colors.warning }}>
                        {customSum < amount
                          ? `${formatINR(round2(amount - customSum))} left to assign`
                          : `${formatINR(round2(customSum - amount))} more than the total`}
                      </Text>
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
          </Card>
        ) : null}

        <Button title={isNew ? `Add ${type}` : 'Save changes'} onPress={save} />
        {!isNew ? <Button title={`Delete ${type}`} variant="danger" onPress={remove} /> : null}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

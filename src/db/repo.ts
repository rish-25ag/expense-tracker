import type { SQLiteDatabase } from 'expo-sqlite';
import { randomUUID } from 'expo-crypto';
import {
  ME,
  type Account,
  type Budget,
  type Category,
  type EntryType,
  type Expense,
  type Person,
  type Settlement,
  type Share,
} from '../lib/types';
import { annotateRefunds, parseRefundFor, spentShare, type RefundPart, type RefundProposal } from '../lib/refunds';
import { findTransfers, type TransferProposal } from '../lib/transfers';
import { round2 } from '../lib/money';

/**
 * All reads skip soft-deleted rows. All writes bump updated_at and set dirty=1
 * so the sync engine pushes them.
 */

export const newId = () => randomUUID();
const now = () => Date.now();

// ---------- Categories ----------

export async function listCategories(db: SQLiteDatabase): Promise<Category[]> {
  return db.getAllAsync<Category>('SELECT id, name, icon, color FROM categories WHERE deleted = 0 ORDER BY sort, name');
}

export async function saveCategory(db: SQLiteDatabase, c: Omit<Category, 'id'> & { id?: string }) {
  const id = c.id ?? newId();
  const sort = c.id
    ? undefined
    : ((await db.getFirstAsync<{ s: number }>('SELECT COALESCE(MAX(sort), 0) + 1 AS s FROM categories'))?.s ?? 0);
  await db.runAsync(
    `INSERT INTO categories (id, name, icon, color, sort, updated_at, deleted, dirty)
     VALUES (?, ?, ?, ?, ?, ?, 0, 1)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, icon = excluded.icon, color = excluded.color,
       updated_at = excluded.updated_at, deleted = 0, dirty = 1`,
    id,
    c.name.trim(),
    c.icon,
    c.color,
    sort ?? 0,
    now(),
  );
  return id;
}

export async function findOrCreateCategory(db: SQLiteDatabase, name: string): Promise<string | null> {
  const n = name.trim();
  if (!n) return null;
  const hit = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM categories WHERE deleted = 0 AND lower(name) = lower(?)',
    n,
  );
  return hit?.id ?? saveCategory(db, { name: n, icon: '🏷️', color: '#6C757D' });
}

/** Expenses in a deleted category become uncategorised; its budget goes too. */
export async function deleteCategory(db: SQLiteDatabase, id: string) {
  const t = now();
  await db.withTransactionAsync(async () => {
    await db.runAsync('UPDATE categories SET deleted = 1, dirty = 1, updated_at = ? WHERE id = ?', t, id);
    await db.runAsync(
      'UPDATE expenses SET category_id = NULL, dirty = 1, updated_at = ? WHERE category_id = ? AND deleted = 0',
      t,
      id,
    );
    await db.runAsync(
      'UPDATE budgets SET deleted = 1, dirty = 1, updated_at = ? WHERE category_id = ? AND deleted = 0',
      t,
      id,
    );
  });
}

// ---------- Expenses ----------

interface ExpenseRow {
  id: string;
  amount: number;
  category_id: string | null;
  note: string;
  date: string;
  paid_by: string;
  shares: string;
  type: EntryType;
  account_id: string | null;
  to_account_id: string | null;
  shared: number;
  refund_for: string;
}

const toExpense = (r: ExpenseRow): Expense => ({
  id: r.id,
  type: r.type,
  accountId: r.account_id,
  toAccountId: r.to_account_id,
  amount: r.amount,
  categoryId: r.category_id,
  note: r.note,
  date: r.date,
  paidBy: r.paid_by,
  shares: JSON.parse(r.shares) as Share[],
  shared: r.shared === 1,
  refundFor: parseRefundFor(r.refund_for),
});

const EXPENSE_COLS =
  'id, amount, category_id, note, date, paid_by, shares, type, account_id, to_account_id, shared, refund_for';

/**
 * Adds refund info: on expenses how much came back (`refunded`), on credits how much of
 * them is linked to existing expenses (`refundAllocated`). Refunds may be in another period.
 */
async function withRefunds(db: SQLiteDatabase, list: Expense[]): Promise<Expense[]> {
  const links = (
    await db.getAllAsync<{ id: string; refund_for: string }>(
      "SELECT id, refund_for FROM expenses WHERE deleted = 0 AND type = 'credit' AND refund_for != ''",
    )
  ).map((l) => ({ creditId: l.id, parts: parseRefundFor(l.refund_for) }));
  const targets = [...new Set(links.flatMap((l) => l.parts.map((p) => p.id)))];
  const existing = new Set<string>();
  for (let i = 0; i < targets.length; i += 500) {
    const chunk = targets.slice(i, i + 500);
    const rows = await db.getAllAsync<{ id: string }>(
      `SELECT id FROM expenses WHERE deleted = 0 AND type = 'expense' AND id IN (${chunk.map(() => '?').join(',')})`,
      chunk,
    );
    for (const r of rows) existing.add(r.id);
  }
  return annotateRefunds(list, links, existing);
}

/** month = 'YYYY-MM'; omit for all expenses. Newest first. */
export async function listExpenses(db: SQLiteDatabase, month?: string): Promise<Expense[]> {
  const rows = month
    ? await db.getAllAsync<ExpenseRow>(
        `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND substr(date, 1, 7) = ?
         ORDER BY date DESC, updated_at DESC`,
        month,
      )
    : await db.getAllAsync<ExpenseRow>(
        `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 ORDER BY date DESC, updated_at DESC`,
      );
  return withRefunds(db, rows.map(toExpense));
}

/** Entries dated from `start` to `end` (inclusive, YYYY-MM-DD). Newest first. */
export async function listExpensesBetween(db: SQLiteDatabase, start: string, end: string): Promise<Expense[]> {
  const rows = await db.getAllAsync<ExpenseRow>(
    `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND date >= ? AND date <= ?
     ORDER BY date DESC, updated_at DESC`,
    start,
    end,
  );
  return withRefunds(db, rows.map(toExpense));
}

/** Spend per category from `start` to `end`, counting only my share of split bills (credits excluded). */
export async function spendByCategoryBetween(
  db: SQLiteDatabase,
  start: string,
  end: string,
  /** Only these accounts; empty = all. */
  accountIds: string[] = [],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const e of await listExpensesBetween(db, start, end)) {
    if (e.type !== 'expense') continue;
    if (accountIds.length && !(e.accountId && accountIds.includes(e.accountId))) continue;
    const k = e.categoryId ?? '';
    out[k] = round2((out[k] ?? 0) + spentShare(e));
  }
  return out;
}

/** Total spend (my share, credits excluded) for each date range, keyed by `key`. */
export async function spendByRanges(
  db: SQLiteDatabase,
  ranges: { key: string; start: string; end: string }[],
  /** Only these accounts; empty = all. */
  accountIds: string[] = [],
): Promise<Record<string, number>> {
  if (!ranges.length) return {};
  const from = ranges.reduce((m, r) => (r.start < m ? r.start : m), ranges[0].start);
  const to = ranges.reduce((m, r) => (r.end > m ? r.end : m), ranges[0].end);
  const out: Record<string, number> = Object.fromEntries(ranges.map((r) => [r.key, 0]));
  for (const e of await listExpensesBetween(db, from, to)) {
    if (e.type !== 'expense') continue;
    if (accountIds.length && !(e.accountId && accountIds.includes(e.accountId))) continue;
    for (const r of ranges) if (e.date >= r.start && e.date <= r.end) out[r.key] = round2(out[r.key] + spentShare(e));
  }
  return out;
}

export async function getExpense(db: SQLiteDatabase, id: string): Promise<Expense | null> {
  const r = await db.getFirstAsync<ExpenseRow>(`SELECT ${EXPENSE_COLS} FROM expenses WHERE id = ? AND deleted = 0`, id);
  return r ? (await withRefunds(db, [toExpense(r)]))[0] : null;
}

export async function listExpensesWithPerson(db: SQLiteDatabase, personId: string): Promise<Expense[]> {
  const all = await db.getAllAsync<ExpenseRow>(
    `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND shares != '[]'
     AND (paid_by = ? OR shares LIKE ?) ORDER BY date DESC`,
    personId,
    `%"${personId}"%`,
  );
  return all.map(toExpense).filter((e) => e.paidBy === personId || e.shares.some((s) => s.personId === personId));
}

/** Only split expenses matter for balances. */
export async function listSplitExpenses(db: SQLiteDatabase): Promise<Expense[]> {
  const rows = await db.getAllAsync<ExpenseRow>(
    `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND shares != '[]'`,
  );
  return rows.map(toExpense);
}

/**
 * Saves an expense. `shared: true` (split with a friend who has an account) also queues it
 * for the shared tables; once shared, an expense stays shared so edits reach everyone.
 */
export async function saveExpense(db: SQLiteDatabase, e: Omit<Expense, 'id'> & { id?: string }) {
  const id = e.id ?? newId();
  // Only expenses are split and shared; credits and transfers are always just mine.
  const personal = e.type !== 'expense';
  const shared = e.shared && !personal ? 1 : 0;
  await db.runAsync(
    `INSERT INTO expenses (id, amount, category_id, note, date, paid_by, shares, type, account_id, to_account_id,
       shared, shared_dirty, updated_at, deleted, dirty)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
     ON CONFLICT(id) DO UPDATE SET refund_for = CASE WHEN excluded.type = 'credit' THEN expenses.refund_for ELSE '' END,
       amount = excluded.amount, category_id = excluded.category_id,
       note = excluded.note, date = excluded.date, paid_by = excluded.paid_by, shares = excluded.shares,
       type = excluded.type, account_id = excluded.account_id, to_account_id = excluded.to_account_id,
       shared = MAX(expenses.shared, excluded.shared), shared_dirty = MAX(expenses.shared, excluded.shared),
       updated_at = excluded.updated_at, deleted = 0, dirty = 1`,
    id,
    round2(e.amount),
    e.categoryId,
    e.note.trim(),
    e.date,
    personal ? ME : e.paidBy,
    JSON.stringify(personal ? [] : e.shares),
    e.type,
    e.accountId,
    e.type === 'transfer' ? (e.toAccountId ?? null) : null,
    shared,
    shared,
    now(),
  );
  return id;
}

/** Moves entries to new categories (category is personal: shared expenses aren't re-sent). */
export async function applyCategoryChanges(db: SQLiteDatabase, changes: { id: string; to: string }[]) {
  const t = now();
  await db.withTransactionAsync(async () => {
    for (const c of changes) {
      await db.runAsync('UPDATE expenses SET category_id = ?, updated_at = ?, dirty = 1 WHERE id = ?', c.to, t, c.id);
    }
  });
}

/**
 * Turns entries into transfers: a pair (the same money leaving one account and arriving in
 * another) becomes one transfer and the arriving side is deleted; a single entry keeps its
 * account as the "from" (expense) or "to" (credit) side.
 */
export async function applyTransfers(db: SQLiteDatabase, proposals: TransferProposal[]) {
  const t = now();
  await db.withTransactionAsync(async () => {
    for (const p of proposals) {
      await db.runAsync(
        `UPDATE expenses SET type = 'transfer', account_id = ?, to_account_id = ?, note = ?, date = ?,
           paid_by = ?, shares = '[]', updated_at = ?, dirty = 1 WHERE id = ? AND shared = 0`,
        p.fromAccountId,
        p.toAccountId,
        p.note,
        p.date,
        ME,
        t,
        p.keepId,
      );
      if (p.removeId) {
        await db.runAsync(
          'UPDATE expenses SET deleted = 1, updated_at = ?, dirty = 1 WHERE id = ? AND shared = 0',
          t,
          p.removeId,
        );
      }
    }
  });
}

/** Links credits to the expenses they are money back for (see lib/refunds.ts). */
export async function applyRefunds(db: SQLiteDatabase, proposals: Pick<RefundProposal, 'creditId' | 'parts'>[]) {
  const t = now();
  await db.withTransactionAsync(async () => {
    for (const p of proposals) {
      await db.runAsync(
        "UPDATE expenses SET refund_for = ?, updated_at = ?, dirty = 1 WHERE id = ? AND type = 'credit'",
        JSON.stringify(p.parts.map((x) => ({ id: x.id, amount: x.amount }))),
        t,
        p.creditId,
      );
    }
  });
}

/** Unlinks a refund: the credit counts as a credit again and the expense in full. */
export async function unlinkRefund(db: SQLiteDatabase, creditId: string, keep: RefundPart[] = []) {
  await db.runAsync(
    'UPDATE expenses SET refund_for = ?, updated_at = ?, dirty = 1 WHERE id = ?',
    keep.length ? JSON.stringify(keep) : '',
    now(),
    creditId,
  );
}

/** Credits linked as money back for an expense. */
export async function refundsOf(db: SQLiteDatabase, expenseId: string): Promise<{ credit: Expense; amount: number }[]> {
  const rows = await db.getAllAsync<ExpenseRow>(
    `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND type = 'credit' AND refund_for LIKE ?`,
    `%"${expenseId}"%`,
  );
  return rows
    .map(toExpense)
    .map((credit) => ({ credit, amount: credit.refundFor?.find((p) => p.id === expenseId)?.amount ?? 0 }))
    .filter((r) => r.amount > 0);
}

const DISMISSED_REFUNDS = 'refunds_dismissed';
/** Credits you said are not refunds (kept on this phone only). */
export async function dismissedRefunds(db: SQLiteDatabase): Promise<string[]> {
  try {
    return JSON.parse((await getMeta(db, DISMISSED_REFUNDS)) ?? '[]');
  } catch {
    return [];
  }
}
export async function dismissRefunds(db: SQLiteDatabase, creditIds: string[]) {
  if (!creditIds.length) return;
  const all = new Set([...(await dismissedRefunds(db)), ...creditIds]);
  await setMeta(db, DISMISSED_REFUNDS, JSON.stringify([...all]));
}

/** Merges one-sided transfers that are two halves of the same move (e.g. bank and card statements). */
export async function mergeTransferPairs(db: SQLiteDatabase): Promise<number> {
  const pairs = findTransfers(await listExpenses(db)).filter((p) => p.removeId && p.bothTransfers);
  await applyTransfers(db, pairs);
  return pairs.length;
}

export async function deleteExpense(db: SQLiteDatabase, id: string) {
  // A shared expense is deleted for everyone it's shared with.
  await db.runAsync(
    'UPDATE expenses SET deleted = 1, dirty = 1, shared_dirty = shared, updated_at = ? WHERE id = ?',
    now(),
    id,
  );
}

/** Spend per category for a month, counting only my share of split bills. */
export async function spendByCategory(db: SQLiteDatabase, month: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const e of await listExpenses(db, month)) {
    if (e.type !== 'expense') continue;
    const k = e.categoryId ?? '';
    out[k] = round2((out[k] ?? 0) + spentShare(e));
  }
  return out;
}

/** Total of my share per month for the given months. */
export async function spendByMonth(db: SQLiteDatabase, months: string[]): Promise<Record<string, number>> {
  if (months.length === 0) return {};
  const rows = await db.getAllAsync<ExpenseRow>(
    `SELECT ${EXPENSE_COLS} FROM expenses WHERE deleted = 0 AND type = 'expense' AND substr(date, 1, 7) IN (${months.map(() => '?').join(',')})`,
    months,
  );
  const out: Record<string, number> = Object.fromEntries(months.map((m) => [m, 0]));
  for (const e of await withRefunds(db, rows.map(toExpense))) {
    const m = e.date.slice(0, 7);
    out[m] = round2(out[m] + spentShare(e));
  }
  return out;
}

// ---------- Accounts ----------

export async function listAccounts(db: SQLiteDatabase): Promise<Account[]> {
  return db.getAllAsync<Account>('SELECT id, name, bank, kind, last4 FROM accounts WHERE deleted = 0 ORDER BY name');
}

/** Adds a card / account seen on a statement. Its id is derived from bank + last 4 digits, so re-importing finds the same one. */
/** An account you add yourself (e.g. "Cash", "HDFC UPI"), to pick when adding expenses. */
export async function addOwnAccount(db: SQLiteDatabase, name: string): Promise<string> {
  const id = newId();
  await db.runAsync(
    `INSERT INTO accounts (id, name, bank, kind, last4, updated_at, deleted, dirty) VALUES (?, ?, '', 'other', '', ?, 0, 1)`,
    id,
    name.trim(),
    now(),
  );
  return id;
}

export async function ensureAccount(db: SQLiteDatabase, a: Account) {
  await db.runAsync(
    `INSERT INTO accounts (id, name, bank, kind, last4, updated_at, deleted, dirty) VALUES (?, ?, ?, ?, ?, ?, 0, 1)
     ON CONFLICT(id) DO UPDATE SET deleted = 0, dirty = CASE WHEN accounts.deleted = 1 THEN 1 ELSE accounts.dirty END,
       updated_at = CASE WHEN accounts.deleted = 1 THEN excluded.updated_at ELSE accounts.updated_at END`,
    a.id,
    a.name,
    a.bank,
    a.kind,
    a.last4,
    now(),
  );
}

// ---------- People ----------

export async function listPeople(db: SQLiteDatabase): Promise<Person[]> {
  return db.getAllAsync<Person>(
    'SELECT id, name, friend_uid AS userId, email FROM people WHERE deleted = 0 ORDER BY name COLLATE NOCASE',
  );
}

/**
 * Adds or renames a friend. `userId` / `email` link them to an account (shared expenses then
 * appear in their app); leaving them out keeps an existing link.
 */
export async function savePerson(
  db: SQLiteDatabase,
  p: { id?: string; name: string; userId?: string | null; email?: string | null },
) {
  const id = p.id ?? newId();
  await db.runAsync(
    `INSERT INTO people (id, name, friend_uid, email, updated_at, deleted, dirty) VALUES (?, ?, ?, ?, ?, 0, 1)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name,
       friend_uid = COALESCE(excluded.friend_uid, people.friend_uid), email = COALESCE(excluded.email, people.email),
       updated_at = excluded.updated_at, deleted = 0, dirty = 1`,
    id,
    p.name.trim(),
    p.userId ?? null,
    p.email?.trim().toLowerCase() || null,
    now(),
  );
  return id;
}

/** The friend linked to an account, if any (also finds removed friends, so they can be restored). */
export async function findPersonByUserId(db: SQLiteDatabase, userId: string): Promise<Person | null> {
  return db.getFirstAsync<Person>(
    'SELECT id, name, friend_uid AS userId, email FROM people WHERE friend_uid = ? ORDER BY deleted LIMIT 1',
    userId,
  );
}

export async function deletePerson(db: SQLiteDatabase, id: string) {
  await db.runAsync('UPDATE people SET deleted = 1, dirty = 1, updated_at = ? WHERE id = ?', now(), id);
}

// ---------- Budgets ----------

/** One budget per category; its id is derived from the category so devices agree. */
const budgetId = (categoryId: string) => `budget_${categoryId}`;

export async function listBudgets(db: SQLiteDatabase): Promise<Budget[]> {
  return db.getAllAsync<Budget>('SELECT id, category_id AS categoryId, amount FROM budgets WHERE deleted = 0');
}

/** amount <= 0 removes the budget. */
export async function setBudget(db: SQLiteDatabase, categoryId: string, amount: number) {
  await db.runAsync(
    `INSERT INTO budgets (id, category_id, amount, updated_at, deleted, dirty) VALUES (?, ?, ?, ?, ?, 1)
     ON CONFLICT(id) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at,
       deleted = excluded.deleted, dirty = 1`,
    budgetId(categoryId),
    categoryId,
    round2(Math.max(amount, 0)),
    now(),
    amount > 0 ? 0 : 1,
  );
}

// ---------- Settlements ----------

export async function listSettlements(db: SQLiteDatabase, personId?: string): Promise<Settlement[]> {
  const sql = `SELECT id, person_id AS personId, amount, direction, date, note, shared = 1 AS shared FROM settlements
               WHERE deleted = 0 ${personId ? 'AND person_id = ?' : ''} ORDER BY date DESC`;
  return personId ? db.getAllAsync<Settlement>(sql, personId) : db.getAllAsync<Settlement>(sql);
}

/** `shared: true` for a friend with an account: the settle-up then shows in their app too. */
export async function addSettlement(db: SQLiteDatabase, s: Omit<Settlement, 'id'>) {
  const shared = s.shared ? 1 : 0;
  await db.runAsync(
    `INSERT INTO settlements (id, person_id, amount, direction, date, note, shared, shared_dirty, updated_at, deleted, dirty)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`,
    newId(),
    s.personId,
    round2(s.amount),
    s.direction,
    s.date,
    s.note.trim(),
    shared,
    shared,
    now(),
  );
}

export async function deleteSettlement(db: SQLiteDatabase, id: string) {
  await db.runAsync(
    'UPDATE settlements SET deleted = 1, dirty = 1, shared_dirty = shared, updated_at = ? WHERE id = ?',
    now(),
    id,
  );
}

// ---------- Meta ----------

export async function getMeta(db: SQLiteDatabase, key: string): Promise<string | null> {
  return (await db.getFirstAsync<{ value: string }>('SELECT value FROM meta WHERE key = ?', key))?.value ?? null;
}

export async function setMeta(db: SQLiteDatabase, key: string, value: string | null) {
  if (value === null) await db.runAsync('DELETE FROM meta WHERE key = ?', key);
  else await db.runAsync('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
}

import { classify } from './statementParser.ts';
import type { Expense } from './types.ts';

/** How far apart (in days) the two halves of one transfer may be dated, e.g. bank debit and card credit. */
export const PAIR_WINDOW_DAYS = 3;

/**
 * Whether an entry's note looks like money moving between your own accounts or into
 * investments: card bill payments, own-account transfers, Zerodha, SIPs, FDs...
 * Uses the same rules as statement import. Loan EMIs and insurance are spending.
 */
export function isTransferNote(note: string): boolean {
  const n = note.trim();
  if (!n) return false;
  if (/^(?:card bill payment|own account transfer)\b/i.test(n)) return true;
  return classify(n).transfer;
}

/** A change "Find transfers" proposes. */
export interface TransferProposal {
  key: string;
  /** The entry that becomes (or stays) the transfer. */
  keepId: string;
  /** For a pair: the other half, which is deleted. */
  removeId: string | null;
  amount: number;
  date: string;
  note: string;
  fromAccountId: string | null;
  toAccountId: string | null;
  /** Both halves were already transfers (merging them is always safe). */
  bothTransfers: boolean;
  /** What the entries were before, for the preview. */
  was: { id: string; type: Expense['type']; note: string; date: string }[];
}

type Entry = Pick<Expense, 'id' | 'type' | 'amount' | 'note' | 'date' | 'accountId' | 'shares'> &
  Partial<Pick<Expense, 'toAccountId' | 'shared' | 'refundFor' | 'refunded'>>;

const dayNumber = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;
const cents = (n: number) => Math.round(n * 100);

/** Money leaving an account: an expense, or a transfer whose destination is unknown. */
function outSide(e: Entry): string | null {
  if (e.type === 'expense') return e.accountId;
  if (e.type === 'transfer' && e.accountId && !e.toAccountId) return e.accountId;
  return null;
}
/** Money arriving in an account: a credit, or a transfer whose source is unknown. */
function inSide(e: Entry): string | null {
  if (e.type === 'credit') return e.accountId;
  if (e.type === 'transfer' && e.toAccountId && !e.accountId) return e.toAccountId;
  return null;
}

/**
 * Finds entries that are really transfers.
 *
 * - Pairs: the same amount leaving one of your accounts and arriving in another within
 *   PAIR_WINDOW_DAYS (e.g. HDFC "Card bill payment" debit and the Axis card's payment
 *   credit) become one transfer "HDFC -> Axis". At least one half must look like a
 *   transfer; a half that doesn't is only used when it is the only possible match.
 * - Singles: an expense or credit that looks like a transfer becomes a one-sided transfer.
 *
 * Split and shared entries are never touched.
 */
export function findTransfers(entries: Entry[]): TransferProposal[] {
  // Credits that are money back for an expense, and expenses with money back, aren't transfers.
  const eligible = entries.filter(
    (e) => !e.shared && e.shares.length === 0 && !e.refundFor?.length && !(e.refunded ?? 0),
  );
  const flagged = (e: Entry) => e.type === 'transfer' || isTransferNote(e.note);
  const used = new Set<string>();
  const out: TransferProposal[] = [];

  const outs = eligible
    .filter((e) => outSide(e))
    .sort((a, b) => Number(flagged(b)) - Number(flagged(a)) || a.date.localeCompare(b.date));
  const ins = eligible.filter((e) => inSide(e));

  for (const d of outs) {
    if (used.has(d.id)) continue;
    const from = outSide(d)!;
    const candidates = ins.filter(
      (c) =>
        !used.has(c.id) &&
        cents(c.amount) === cents(d.amount) &&
        inSide(c) !== from &&
        Math.abs(dayNumber(c.date) - dayNumber(d.date)) <= PAIR_WINDOW_DAYS,
    );
    const byCloseness = (a: Entry, b: Entry) =>
      Math.abs(dayNumber(a.date) - dayNumber(d.date)) - Math.abs(dayNumber(b.date) - dayNumber(d.date));
    const flaggedOnes = candidates.filter(flagged).sort(byCloseness);
    let partner: Entry | undefined = flaggedOnes[0];
    if (!partner && flagged(d) && candidates.length === 1) partner = candidates[0];
    if (!partner) continue;
    used.add(d.id);
    used.add(partner.id);
    const date = d.date <= partner.date ? d.date : partner.date;
    out.push({
      key: `${d.id}|${partner.id}`,
      keepId: d.id,
      removeId: partner.id,
      amount: d.amount,
      date,
      note: flagged(d) || !flagged(partner) ? d.note : partner.note,
      fromAccountId: from,
      toAccountId: inSide(partner),
      bothTransfers: d.type === 'transfer' && partner.type === 'transfer',
      was: [d, partner].map((e) => ({ id: e.id, type: e.type, note: e.note, date: e.date })),
    });
  }

  for (const e of eligible) {
    if (used.has(e.id) || e.type === 'transfer' || !isTransferNote(e.note)) continue;
    out.push({
      key: e.id,
      keepId: e.id,
      removeId: null,
      amount: e.amount,
      date: e.date,
      note: e.note,
      fromAccountId: e.type === 'expense' ? e.accountId : null,
      toAccountId: e.type === 'credit' ? e.accountId : null,
      bothTransfers: false,
      was: [{ id: e.id, type: e.type, note: e.note, date: e.date }],
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * For statement import: whether a transfer read from `accountId`'s statement is already in the
 * app (on that side, same amount, within PAIR_WINDOW_DAYS), e.g. a card payment merged earlier.
 */
export function transferAlreadyRecorded(
  t: { date: string; amount: number; direction: 'debit' | 'credit' },
  accountId: string | null,
  existing: (Pick<Expense, 'type' | 'amount' | 'date'> & Partial<Pick<Expense, 'accountId' | 'toAccountId'>>)[],
  taken: Set<number>,
): boolean {
  if (!accountId) return false;
  const i = existing.findIndex(
    (e, idx) =>
      !taken.has(idx) &&
      e.type === 'transfer' &&
      cents(e.amount) === cents(t.amount) &&
      (t.direction === 'debit' ? e.accountId : e.toAccountId) === accountId &&
      Math.abs(dayNumber(e.date) - dayNumber(t.date)) <= PAIR_WINDOW_DAYS,
  );
  if (i < 0) return false;
  taken.add(i);
  return true;
}

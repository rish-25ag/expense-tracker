import type { Expense } from './types.ts';
import { myShare } from './split.ts';
import { round2 } from './money.ts';

/** Part of a credit that is money coming back for an expense (refund, reversal, reimbursement). */
export interface RefundPart {
  /** The expense it came back for. */
  id: string;
  amount: number;
}

/** How far after a payment the money may come back and still be matched. */
export const REFUND_WINDOW_DAYS = 60;
/** The money may also arrive a little before the matching payment (e.g. a friend pays first). */
const EARLY_DAYS = 7;

/** My share of an expense after refunds (never below zero). */
export function spentShare(e: Pick<Expense, 'type' | 'amount' | 'paidBy' | 'shares'> & { refunded?: number }): number {
  if (e.type !== 'expense') return 0;
  return Math.max(0, round2(myShare(e) - (e.refunded ?? 0)));
}

/** What still counts as a credit after the parts that are refunds of expenses. */
export function creditLeft(c: Pick<Expense, 'type' | 'amount'> & { refundAllocated?: number }): number {
  if (c.type !== 'credit') return 0;
  return Math.max(0, round2(c.amount - (c.refundAllocated ?? 0)));
}

export function parseRefundFor(json: string | null | undefined): RefundPart[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((p) => p && typeof p.id === 'string' && p.amount > 0) : [];
  } catch {
    return [];
  }
}

/**
 * Fills in `refunded` on expenses and `refundAllocated` on credits.
 * `links` are all credits' refund parts; only parts pointing at an existing expense count.
 */
export function annotateRefunds<T extends Pick<Expense, 'id' | 'type' | 'refundFor'>>(
  list: T[],
  links: { creditId: string; parts: RefundPart[] }[],
  existingExpenseIds: Set<string>,
): T[] {
  const refunded = new Map<string, number>();
  const allocated = new Map<string, number>();
  for (const l of links) {
    for (const p of l.parts) {
      if (!existingExpenseIds.has(p.id)) continue;
      refunded.set(p.id, round2((refunded.get(p.id) ?? 0) + p.amount));
      allocated.set(l.creditId, round2((allocated.get(l.creditId) ?? 0) + p.amount));
    }
  }
  return list.map((e) =>
    e.type === 'expense'
      ? { ...e, refunded: refunded.get(e.id) ?? 0 }
      : e.type === 'credit'
        ? { ...e, refundAllocated: allocated.get(e.id) ?? 0 }
        : e,
  );
}

/** Credits that are income, not money coming back. */
const NOT_A_REFUND =
  /salary|interest|dividend|cash ?back|redemption|finance charge|cheque deposit|excess funds|\bsweep\b|^monthly\b/i;
/** Credits that undo a payment. */
const REVERSAL = /^(?:reversal|rev[-\s]|upi ?refund|refund|transfer reversal|chargeback)/i;
const STOP = new Set([
  'the',
  'mr',
  'mrs',
  'ms',
  'to',
  'from',
  'by',
  'upi',
  'payment',
  'rev',
  'imps',
  'neft',
  'and',
  'pvt',
  'ltd',
]);

/** The meaningful words of a payee name: "Gaurav Ladia Movie tickets" -> ["gaurav", "ladia", ...]. */
export function payeeWords(note: string): string[] {
  return note
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP.has(w));
}

/**
 * Same payee: the first word matches, and the second too when both names have one
 * ("Babita" = "Babita Agarwal", "Swiggy" = "Swiggy Instamart", but "Gaurav Ladia" != "Gaurav Kumar").
 */
export function samePayee(a: string, b: string): boolean {
  const x = payeeWords(a);
  const y = payeeWords(b);
  if (!x.length || !y.length || x[0] !== y[0]) return false;
  return x.length < 2 || y.length < 2 || x[1] === y[1];
}

export type Confidence = 'high' | 'medium' | 'low';

export interface RefundProposal {
  creditId: string;
  parts: RefundPart[];
  confidence: Confidence;
  /** Why it matched, for the preview. */
  reason: string;
}

type Entry = Pick<Expense, 'id' | 'type' | 'amount' | 'note' | 'date' | 'accountId' | 'paidBy' | 'shares'> &
  Partial<Pick<Expense, 'shared' | 'refundFor' | 'refunded'>>;

const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;
const cents = (n: number) => Math.round(n * 100);

/**
 * Finds credits that are money coming back for an earlier expense, in this order:
 *  1. Reversals / UPI refunds: the same amount paid in the last 60 days (same account first).
 *  2. Same payee, same amount: a merchant refund or a friend sending the same money back.
 *  3. Same amount, different name (a trip booked on the card and repaid by a friend):
 *     only for amounts that aren't round (₹6,344, not ₹3,000), so chance matches are rare.
 *  4. Same payee, part of the amount (partial refund, part of a loan returned).
 * Income (salary, interest, dividends, cashback) is never matched. Credits already linked,
 * shared expenses and transfers are left alone.
 */
export function findRefunds(entries: Entry[], skipCreditIds: Iterable<string> = []): RefundProposal[] {
  const skip = new Set(skipCreditIds);
  const expenses = entries.filter((e) => e.type === 'expense' && !e.shared);
  // Room left on each expense (my share minus what's already come back).
  const room = new Map(expenses.map((e) => [e.id, Math.max(0, round2(myShare(e) - (e.refunded ?? 0)))]));
  const credits = entries
    .filter((c) => c.type === 'credit' && !c.refundFor?.length && !skip.has(c.id) && !NOT_A_REFUND.test(c.note))
    .sort((a, b) => a.date.localeCompare(b.date) || b.amount - a.amount);
  const out: RefundProposal[] = [];

  const within = (c: Entry, e: Entry, early = EARLY_DAYS) => {
    const gap = day(c.date) - day(e.date);
    return gap <= REFUND_WINDOW_DAYS && gap >= -early;
  };
  const closest = (c: Entry) => (a: Entry, b: Entry) =>
    Number(b.accountId === c.accountId) - Number(a.accountId === c.accountId) ||
    Math.abs(day(c.date) - day(a.date)) - Math.abs(day(c.date) - day(b.date));
  const take = (c: Entry, e: Entry, amount: number) => {
    room.set(e.id, round2((room.get(e.id) ?? 0) - amount));
    return { id: e.id, amount: round2(amount) };
  };
  const exact = (c: Entry, e: Entry) =>
    cents(room.get(e.id) ?? 0) === cents(c.amount) && cents(e.amount) >= cents(c.amount);

  for (const c of credits) {
    const gapDays = (e: Entry) => Math.abs(day(c.date) - day(e.date));

    // 1. Reversal of a payment.
    if (REVERSAL.test(c.note)) {
      const e = expenses.filter((e) => exact(c, e) && within(c, e, 0)).sort(closest(c))[0];
      if (e) {
        out.push({
          creditId: c.id,
          parts: [take(c, e, c.amount)],
          confidence: e.accountId === c.accountId ? 'high' : 'medium',
          reason: 'Payment reversed',
        });
      }
      continue;
    }

    // 2. Same payee, same amount.
    const sameName = expenses.filter((e) => samePayee(e.note, c.note) && within(c, e));
    const e2 = sameName.filter((e) => exact(c, e)).sort(closest(c))[0];
    if (e2) {
      out.push({
        creditId: c.id,
        parts: [take(c, e2, c.amount)],
        confidence: gapDays(e2) <= 7 ? 'high' : 'medium',
        reason: 'Same payee and amount came back',
      });
      continue;
    }

    // 3. Same exact, non-round amount from someone else (e.g. a friend repaying a booking).
    if (c.amount >= 200 && cents(c.amount) % 10000 !== 0) {
      const e3 = expenses.filter((e) => exact(c, e) && within(c, e, 0)).sort(closest(c))[0];
      if (e3) {
        out.push({
          creditId: c.id,
          parts: [take(c, e3, c.amount)],
          confidence: gapDays(e3) <= 14 ? 'medium' : 'low',
          reason: 'Same amount paid back',
        });
        continue;
      }
    }

    // 4. Same payee, part of one or more payments.
    // Spread over the most recent payments first (e.g. two ₹67,500 payments, ₹1,35,000 back).
    const pool = sameName
      .filter((e) => (room.get(e.id) ?? 0) > 0 && day(e.date) <= day(c.date))
      .sort((a, b) => day(b.date) - day(a.date) || (room.get(b.id) ?? 0) - (room.get(a.id) ?? 0));
    // One payment big enough for the whole refund (the closest in amount) beats spreading it out.
    const single = pool
      .filter((e) => (room.get(e.id) ?? 0) >= c.amount)
      .sort(
        (a, b) =>
          Number(b.accountId === c.accountId) - Number(a.accountId === c.accountId) ||
          (room.get(a.id) ?? 0) - (room.get(b.id) ?? 0),
      )[0];
    if (single) {
      out.push({
        creditId: c.id,
        parts: [take(c, single, c.amount)],
        confidence: 'medium',
        reason: 'Part of an earlier payment came back',
      });
      continue;
    }
    if (pool.length) {
      let left = c.amount;
      const parts: RefundPart[] = [];
      for (const e of pool) {
        if (left <= 0) break;
        const a = Math.min(left, room.get(e.id) ?? 0);
        if (a <= 0) continue;
        parts.push(take(c, e, a));
        left = round2(left - a);
      }
      if (parts.length) {
        out.push({
          creditId: c.id,
          parts,
          confidence: left === 0 ? 'medium' : 'low',
          reason: left === 0 ? 'Part of an earlier payment came back' : 'Part matched; the rest stays a credit',
        });
      }
    }
  }
  return out;
}

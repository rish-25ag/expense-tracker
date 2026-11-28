import { classify } from './statementParser.ts';

export interface CategoryChange {
  id: string;
  note: string;
  amount: number;
  from: string | null;
  to: string;
}

/**
 * Proposes better categories for entries left in "Other" or with no category, using
 * the same merchant rules as statement import (e.g. "Netflix" -> Subscriptions).
 * Entries you categorised yourself are never touched; only categories that exist are used.
 */
export function proposeCategories(
  entries: { id: string; note: string; amount: number; categoryId: string | null; type?: string }[],
  existingCategoryIds: string[],
): CategoryChange[] {
  const exists = new Set(existingCategoryIds);
  const out: CategoryChange[] = [];
  for (const e of entries) {
    if (e.type === 'transfer') continue;
    if (e.categoryId && e.categoryId !== 'cat_other') continue;
    if (!e.note.trim()) continue;
    const to = classify(e.note).category;
    if (to === 'cat_other' || to === e.categoryId || !exists.has(to)) continue;
    out.push({ id: e.id, note: e.note, amount: e.amount, from: e.categoryId, to });
  }
  return out;
}

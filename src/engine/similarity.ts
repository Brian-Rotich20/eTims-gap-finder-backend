import { normalizeSupplierName } from './normalize.js';

function bigrams(value: string): Map<string, number> {
  const compact = value.replace(/\s+/g, '');
  const grams = new Map<string, number>();
  for (let i = 0; i < compact.length - 1; i++) {
    const gram = compact.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** Sørensen–Dice coefficient on character bigrams. */
export function diceCoefficient(a: string, b: string): number {
  if (a === b) return a.length > 0 ? 1 : 0;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let total = 0;
  for (const n of ga.values()) total += n;
  for (const n of gb.values()) total += n;
  if (total === 0) return 0;
  let overlap = 0;
  for (const [gram, n] of ga) overlap += Math.min(n, gb.get(gram) ?? 0);
  return (2 * overlap) / total;
}

/** Jaccard similarity of word tokens. Handles re-ordered names ("Kamau Hardware" vs "Hardware Kamau"). */
export function tokenJaccard(a: string, b: string): number {
  const ta = new Set(a.split(' ').filter(Boolean));
  const tb = new Set(b.split(' ').filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/**
 * Supplier name similarity in 0..1 after normalisation (case, punctuation, legal suffixes).
 * Deterministic string comparison only; no statistical or AI model is involved.
 */
export function supplierNameSimilarity(a: string, b: string): number {
  const na = normalizeSupplierName(a);
  const nb = normalizeSupplierName(b);
  if (na.length === 0 || nb.length === 0) return 0;
  if (na === nb) return 1;
  return Math.max(diceCoefficient(na, nb), tokenJaccard(na, nb), tokenContainment(na, nb));
}

/**
 * Scores names where one contains every word of the other ("Upendo Catering" vs "Upendo Catering Services").
 * Requires at least two shared words so a single common word ("Kenya", "Hardware") never counts as a match.
 */
export function tokenContainment(a: string, b: string): number {
  const ta = new Set(a.split(' ').filter(Boolean));
  const tb = new Set(b.split(' ').filter(Boolean));
  const [small, large] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size < 2) return 0;
  for (const t of small) if (!large.has(t)) return 0;
  return 0.9;
}

/** Classic Levenshtein distance, bounded for short identifiers such as invoice numbers. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[b.length]!;
}

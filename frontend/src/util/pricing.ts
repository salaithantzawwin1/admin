/** A PR line without an estimate; such a PR waits for Administration, not approval. */
export const pricingPending = (items?: { estimatedUnitPrice?: string | number | null }[] | null) =>
  (items ?? []).some((i) => !(Number(i.estimatedUnitPrice) > 0));

/** D19 (ND-4): the one configured procurement currency shown next to money.
 *  The settings API owns the value; MMK is the fallback when it is missing
 *  or unreadable, so old screens never show a blank currency. */
export const DEFAULT_PR_CURRENCY = 'MMK';

export function prCurrencyLabel(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PR_CURRENCY;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : DEFAULT_PR_CURRENCY;
}

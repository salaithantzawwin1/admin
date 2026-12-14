/** A PR line without an estimate; such a PR waits for Administration, not approval. */
export const pricingPending = (items?: { estimatedUnitPrice?: string | number | null }[] | null) =>
  (items ?? []).some((i) => !(Number(i.estimatedUnitPrice) > 0));

import { useEffect, useState } from 'react';
import { api } from '../api';

/** D19 (ND-4): the configured currency next to money. The settings API owns
 *  the value; MMK is the fallback so a screen never shows a blank currency. */
export function prCurrencyLabel(value: unknown): string {
  if (typeof value !== 'string') return 'MMK';
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : 'MMK';
}

/** Number plus the configured code, e.g. "1,234 USD". Default MMK. */
export function moneyLabel(value: string | number, currency: string): string {
  return `${Number(value).toLocaleString(undefined, { maximumFractionDigits: 2 })} ${prCurrencyLabel(currency)}`;
}

/** Load the one configured currency for a procurement screen (never blocks: MMK first). */
export function usePrCurrency(): string {
  const [currency, setCurrency] = useState('MMK');
  useEffect(() => {
    let live = true;
    api<{ currency?: string }>('/procurement/settings')
      .then((st) => { if (live) setCurrency(prCurrencyLabel(st.currency)); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  return currency;
}

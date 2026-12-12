import { useCallback, useMemo, useRef } from 'react';

/**
 * "Newest wins" guard for a loader that can start again before the previous
 * answer arrives — a search box, a month picker, a dialog that opens for
 * another row. The older response then lands last and would overwrite the
 * newer one, so each request asks `still()` before it writes.
 *
 *   const latest = useLatestRequest();
 *   const still = latest.begin();     // this request is now the newest
 *   api(...).then((rows) => { if (still()) setRows(rows); });
 *   latest.cancel();                  // drop whatever is in flight (dialog closed)
 */
export function useLatestRequest() {
  const seqRef = useRef(0);
  /** Marks a new request; the returned check is true only while it is the newest. */
  const begin = useCallback(() => {
    seqRef.current += 1;
    const mine = seqRef.current;
    return () => seqRef.current === mine;
  }, []);
  /** Makes every request in flight stale — nothing pending may write after this. */
  const cancel = useCallback(() => {
    seqRef.current += 1;
  }, []);
  // Stable object: loaders list this in their deps; a fresh object per render
  // would recreate the loader (and refetch) on every render, looping forever.
  return useMemo(() => ({ begin, cancel }), [begin, cancel]);
}

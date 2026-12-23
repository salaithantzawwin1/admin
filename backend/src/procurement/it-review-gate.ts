export type ItGateLine = { category?: string | null; description?: string | null };

/** ND-1: an IT word in any line's free-text category triggers IT technical review. */
export function itReviewTriggerFor(categories: (string | null | undefined)[]): boolean {
  return categories.some((c) => /\bit\b/i.test((c ?? '').trim()));
}

/** P3-1 IT review gate — content changes re-run the trigger; unchanged approved content keeps APPROVED. */
export function itReviewGateFor(
  before: ItGateLine[] | null,
  after: ItGateLine[],
  current?: { itReviewRequired: boolean; itReviewStatus: string },
): { itReviewRequired: boolean; itReviewStatus: string } {
  if (before && current?.itReviewRequired && current.itReviewStatus === 'APPROVED') {
    const norm = (items: ItGateLine[]) =>
      items
        .map((x) => `${(x.description ?? '').trim().toLowerCase()}|${(x.category ?? '').trim().toLowerCase()}`)
        .sort();
    const a = norm(before);
    const b = norm(after);
    if (a.length === b.length && a.every((v, k) => v === b[k])) {
      return { itReviewRequired: true, itReviewStatus: current.itReviewStatus };
    }
  }
  const required = itReviewTriggerFor(after.map((x) => x.category));
  return { itReviewRequired: required, itReviewStatus: required ? 'PENDING' : 'NOT_REQUIRED' };
}

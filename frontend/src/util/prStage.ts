/**
 * ND-8 / D16 stage names (spec §9) — the spec word for where a purchase
 * request stands. The server is the authority (`prStageOf` in
 * procurement.service); this table only turns that code into the label the
 * screen shows. Unknown codes fall back to the raw status so a new stage
 * never renders blank.
 */
export const PR_STAGE_LABELS: Record<string, string> = {
  draft: 'Draft',
  revision_required: 'Revision required',
  pending_estimation: 'Pending estimation',
  it_reviewed: 'IT reviewed',
  dept_approved: 'Dept approved',
  branch_approved: 'Branch approved',
  purchasing: 'Purchasing',
  partially_received: 'Partially received',
  fully_received: 'Fully received',
  completed: 'Completed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
  closed: 'Closed',
};

export const prStageLabel = (stage: string | null | undefined, fallback?: string): string =>
  (stage && PR_STAGE_LABELS[stage]) || fallback || stage || '';

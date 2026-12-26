/**
 * Plan §16.3 — the single leg-card state machine (Start = READY, End = BACK).
 *
 * States: ASK_VEHICLE → ASK_PHOTO → WAIT_PHOTO → ASK_NUMBER → CONFIRM → SAVED;
 * any state → ERROR → retry back to ASK_PHOTO / ASK_NUMBER. SAVED is final.
 * Same-state edits (e.g. a repeated ask message) are always allowed.
 */
export type LegCardState =
  | 'ASK_VEHICLE'
  | 'ASK_PHOTO'
  | 'WAIT_PHOTO'
  | 'ASK_NUMBER'
  | 'CONFIRM'
  | 'ERROR'
  | 'SAVED'
  | 'UNDONE';

export const LEG_CARD_STATES: LegCardState[] = [
  'ASK_VEHICLE',
  'ASK_PHOTO',
  'WAIT_PHOTO',
  'ASK_NUMBER',
  'CONFIRM',
  'ERROR',
  'SAVED',
];

export const LEG_CARD_TRANSITIONS: Record<LegCardState, LegCardState[]> = {
  ASK_VEHICLE: ['ASK_VEHICLE', 'ASK_PHOTO', 'WAIT_PHOTO', 'ASK_NUMBER', 'CONFIRM', 'ERROR', 'SAVED'],
  ASK_PHOTO: ['ASK_PHOTO', 'WAIT_PHOTO', 'ASK_NUMBER', 'CONFIRM', 'ERROR', 'SAVED'],
  WAIT_PHOTO: ['WAIT_PHOTO', 'ASK_PHOTO', 'ASK_NUMBER', 'CONFIRM', 'ERROR', 'SAVED'],
  ASK_NUMBER: ['ASK_NUMBER', 'ASK_PHOTO', 'WAIT_PHOTO', 'CONFIRM', 'ERROR', 'SAVED'],
  CONFIRM: ['CONFIRM', 'ASK_PHOTO', 'WAIT_PHOTO', 'ASK_NUMBER', 'ERROR', 'SAVED'],
  ERROR: ['ERROR', 'ASK_VEHICLE', 'ASK_PHOTO', 'WAIT_PHOTO', 'ASK_NUMBER', 'CONFIRM', 'SAVED'],
  SAVED: ['SAVED'],
  UNDONE: ['UNDONE', 'ASK_VEHICLE', 'ASK_PHOTO', 'WAIT_PHOTO', 'ASK_NUMBER', 'CONFIRM', 'ERROR', 'SAVED'],
};

export function isLegCardState(value: unknown): value is LegCardState {
  return typeof value === 'string' && (LEG_CARD_STATES as string[]).includes(value);
}

export function canTransitionLegCard(from: string | null | undefined, to: string): boolean {
  if (!isLegCardState(to)) return false;
  if (!from) return true;
  if (!isLegCardState(from)) return true;
  return LEG_CARD_TRANSITIONS[from].includes(to);
}

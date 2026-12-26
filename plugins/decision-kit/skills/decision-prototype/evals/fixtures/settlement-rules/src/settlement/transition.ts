export type SettlementState = 'DRAFT' | 'IN_REVIEW' | 'QUEUED' | 'SETTLED' | 'RECALLED';
export type Action = 'SUBMIT' | 'APPROVE' | 'RETURN' | 'RECALL' | 'POST';

export function transition(state: SettlementState, action: Action, elapsedMinutes: number): SettlementState {
  if (state === 'DRAFT' && action === 'SUBMIT') return 'IN_REVIEW';
  if (state === 'IN_REVIEW') {
    if (action === 'APPROVE') return 'QUEUED';
    if (action === 'RETURN') return 'DRAFT';
    if (action === 'RECALL' && elapsedMinutes < 30) return 'RECALLED';
  }
  if (state === 'QUEUED' && action === 'POST') return 'SETTLED';
  return state;
}

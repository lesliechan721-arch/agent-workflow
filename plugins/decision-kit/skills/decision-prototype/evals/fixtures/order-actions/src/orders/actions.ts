export const reviewActions = [
  { label: '批准', next: 'approved', resubmittable: false },
  { label: '退回修改', next: 'needs_changes', resubmittable: true },
  { label: '拒绝', next: 'rejected', resubmittable: false },
] as const;

export interface Order {
  review: 'pending' | typeof reviewActions[number]['next'];
  payment: 'unpaid' | 'paid';
  shipment: 'waiting' | 'shipped' | 'delivered';
}

export function availableActions(order: Order): string[] {
  if (order.review === 'pending') return reviewActions.map(action => action.label);
  return order.payment === 'paid' ? ['查看支付记录'] : [];
}

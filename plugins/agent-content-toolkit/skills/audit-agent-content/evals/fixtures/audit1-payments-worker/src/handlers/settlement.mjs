export const idempotencyKey = 'settlement-batch-v2';

export function handleSettlement(batchId) {
  return { batchId, key: idempotencyKey };
}

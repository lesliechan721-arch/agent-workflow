export function formatPartitionKey(tenantId, day) {
  return `${tenantId}:${day}`;
}

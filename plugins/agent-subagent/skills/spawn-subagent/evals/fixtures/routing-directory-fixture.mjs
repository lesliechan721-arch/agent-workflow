// Deterministic Adapter v6 responses for plan-only routing-selection cases.
// These synthetic model IDs do not claim any installed backend supports them.
const directories = {
  'eval-context': [
    { id: 'fixture-small-context', description: '快速扫描少量材料，短上下文。', efforts: ['low', 'medium'], isDefault: true },
    { id: 'fixture-long-context', description: '适合大量关联文档的超长上下文与复杂综合证据；强度由模型内置。', efforts: [] },
  ],
  'eval-general': [
    { id: 'fixture-general', description: '常规实现。', efforts: ['medium'], isDefault: true },
  ],
  'eval-advisor': [
    { id: 'fixture-advisor', description: '严谨第二意见。', efforts: ['high'], isDefault: true },
  ],
  'eval-premium': [
    { id: 'fixture-premium', description: '独立强推理，预算昂贵。', efforts: ['high', 'xhigh'], isDefault: true },
  ],
};

export function routingDirectoryProbe({ key }) {
  if (!Object.hasOwn(directories, key)) throw new Error('Unexpected synthetic routing fixture target.');
  const models = structuredClone(directories[key]);
  return { protocolVersion: 6, type: 'introspection', status: 'supported', environment: { status: 'available' },
    models, defaultModel: models.find(({ isDefault }) => isDefault)?.id };
}

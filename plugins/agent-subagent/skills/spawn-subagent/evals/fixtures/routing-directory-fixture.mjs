// Deterministic Adapter v8 responses for plan-only routing-selection and v5.2 routing suites.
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
  'eval-effort-borrow': [
    { id: 'fixture-standard-base', description: '常规主力模型。', efforts: ['low', 'medium', 'high'], isDefault: true },
    { id: 'fixture-frontier-top', description: '高难核心推理旗舰模型。', efforts: ['medium', 'high', 'xhigh', 'max'] },
  ],
  'eval-profiles-legacy': [
    { id: 'fixture-fast-floor', description: '轻量快模型。', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
    { id: 'fixture-strong-highspec', description: '高配工程推理模型。', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'fixture-relax-target', description: '通用跨仓检索模型。', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
    { id: 'fixture-pinned-legacy', description: 'Previous generation model kept by exact profile.', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'fixture-old-legacy', description: 'Legacy previous generation model.', efforts: ['low', 'medium', 'high', 'xhigh'] },
  ],
  'agy-fallback': [
    ...['Low', 'Medium', 'High'].map((level) => ({
      id: 'gemini-helium-' + level.toLowerCase(), displayName: 'Gemini Helium (' + level + ')', efforts: [],
    })),
    ...['Low', 'Medium', 'High', 'XHigh'].map((level) => ({
      id: 'gemini-4-aurora-' + level.toLowerCase(), displayName: 'Gemini 4 Aurora (' + level + ')', efforts: [],
    })),
    { id: 'claude-opus-thinking', displayName: 'Claude Opus (Thinking)', efforts: [] },
  ],
  native: [
    { id: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator', efforts: [] },
    { id: 'gemini-4-carbon-low', displayName: 'Gemini 4 Carbon (Low)', efforts: [] },
    { id: 'gemini-4-carbon-medium', displayName: 'Gemini 4 Carbon (Medium)', efforts: [] },
    { id: 'gemini-4-carbon-high', displayName: 'Gemini 4 Carbon (High)', efforts: [] },
    { id: 'gemini-4-neon-low', displayName: 'Gemini 4 Neon (Low)', efforts: [] },
    { id: 'gemini-4-neon-medium', displayName: 'Gemini 4 Neon (Medium)', efforts: [] },
    { id: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)', efforts: [] },
    { id: 'gemini-4-neon-xhigh', displayName: 'Gemini 4 Neon (XHigh)', efforts: [] },
    { id: 'claude-opus-thinking', displayName: 'Claude Opus (Thinking)', efforts: [] },
  ],
  'eval-acp-agy': [
    { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
    { id: 'gemini-4-pulse', displayName: 'Gemini 4 Pulse', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
  ],
  'eval-codex': [
    { id: 'fixture-codex-main', description: '通用代码实现与排障。', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
  ],
};

export function routingDirectoryProbe({ key }) {
  if (key === 'eval-unavailable') {
    return {
      protocolVersion: 8,
      type: 'introspection',
      status: 'supported',
      environment: { status: 'available' },
      models: [],
    };
  }
  if (!Object.hasOwn(directories, key)) throw new Error('Unexpected synthetic routing fixture target.');
  const models = structuredClone(directories[key]);
  return {
    protocolVersion: 8,
    type: 'introspection',
    status: 'supported',
    environment: { status: 'available' },
    models,
    defaultModel: models.find(({ isDefault }) => isDefault)?.id,
  };
}

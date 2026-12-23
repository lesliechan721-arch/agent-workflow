import type { proxyView } from '../../../utils/network-proxy.js';
import type { KeyValue, ViewProjector } from '../document.js';

export const proxyResultView: ViewProjector = (result) => {
  const { global, agents } = result.data as Partial<ReturnType<typeof proxyView>>;
  const summary: KeyValue[] = [];
  if (global) {
    for (const [label, policy] of Object.entries({ Global: global, ...agents })) {
      summary.push({ label, value: policy.mode });
      if (policy.mode !== 'custom') continue;
      for (const [key, value] of Object.entries(policy.proxy)) {
        if (typeof value === 'string') summary.push({ label: label + ' / ' + key, value });
      }
    }
  }
  return { summary, sections: [] };
};

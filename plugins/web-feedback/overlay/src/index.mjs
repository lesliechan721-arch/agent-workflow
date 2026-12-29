import { installClosedShadowTracker, whenReady } from './core/dom.mjs';
import { bootCompareFrame } from './runtime/compare-frame.mjs';
import { bootHostOverlay } from './runtime/host-overlay.mjs';

function boot() {
  let rawBoot = null;
  if (typeof window !== 'undefined' && window.__WF_BOOTSTRAP__ && typeof window.__WF_BOOTSTRAP__ === 'object') {
    rawBoot = Object.assign({}, window.__WF_BOOTSTRAP__);
    if (Array.isArray(window.__WF_BOOTSTRAP__.candidates)) {
      rawBoot.candidates = window.__WF_BOOTSTRAP__.candidates.map((c) => (c && typeof c === 'object' ? Object.assign({}, c) : c));
    }
    if (Array.isArray(window.__WF_BOOTSTRAP__.choices)) {
      rawBoot.choices = window.__WF_BOOTSTRAP__.choices.map((dim) => (
        dim && typeof dim === 'object'
          ? Object.assign({}, dim, {
              options: Array.isArray(dim.options)
                ? dim.options.map((opt) => {
                    if (!opt || typeof opt !== 'object') return opt;
                    const copy = { ...opt };
                    if (Array.isArray(opt.candidateIds)) copy.candidateIds = opt.candidateIds.slice();
                    return copy;
                  })
                : dim.options,
            })
          : dim
      ));
    }
    try {
      delete window.__WF_BOOTSTRAP__;
    } catch {
      try { window.__WF_BOOTSTRAP__.nonce = ''; } catch { /* ignore */ }
      try { window.__WF_BOOTSTRAP__ = undefined; } catch { /* ignore */ }
    }
  }

  let rawAutoPair = null;
  if (typeof window !== 'undefined' && window.__WF_AUTO_PAIR__ && typeof window.__WF_AUTO_PAIR__ === 'object') {
    rawAutoPair = Object.assign({}, window.__WF_AUTO_PAIR__);
    try {
      delete window.__WF_AUTO_PAIR__;
    } catch {
      try { window.__WF_AUTO_PAIR__.token = ''; } catch { /* ignore */ }
      try { window.__WF_AUTO_PAIR__ = undefined; } catch { /* ignore */ }
    }
    try {
      if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
        document.querySelectorAll('script[data-wf-auto-pair="1"]').forEach((el) => el.remove());
      }
    } catch { /* ignore */ }
  }

  const mode = (rawBoot && (rawBoot.mode === 'compare-host' || rawBoot.mode === 'compare-frame' || rawBoot.mode === 'standalone'))
    ? rawBoot.mode
    : 'standalone';

  if (mode === 'standalone') {
    let isSubframe = false;
    try {
      isSubframe = window.self !== window.top;
    } catch {
      isSubframe = true;
    }
    if (isSubframe) return;
  }

  if (mode === 'compare-frame') {
    if (window.__wfFrameMounted) return;
    window.__wfFrameMounted = true;
  } else {
    if (window.__wf && typeof window.__wf.show === 'function') {
      window.__wf.show();
      if (typeof window.__wf.focus === 'function') window.__wf.focus();
      return;
    }
    if (window.__wfBooting) return;
    window.__wfBooting = true;
  }

  installClosedShadowTracker();

  whenReady(() => {
    const config = rawBoot ? Object.assign({}, rawBoot) : {
      mode: 'standalone',
      source: 'agent-browser',
      title: document.title || null,
      revision: null,
    };
    if (!config.mode) config.mode = mode;
    if (config.mode === 'compare-frame') {
      bootCompareFrame(config);
    } else {
      bootHostOverlay(config, rawAutoPair);
    }
  });
}

boot();

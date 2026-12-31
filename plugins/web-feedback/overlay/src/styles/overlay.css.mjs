let useConstructableStyles = false;

export function getUseConstructableStyles() {
  return useConstructableStyles;
}

export function setUseConstructableStyles(value) {
  useConstructableStyles = Boolean(value);
}

// Keep the card's layout identical when CSP or an older engine prevents
// adopting the stylesheet. Only selectors with a single class belong here.
const quickStyles = {
  'wf-quick-choices': {
    position: 'fixed', bottom: '74px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '2147483644', width: '552px',
    maxWidth: 'calc(100vw - 24px)', maxHeight: 'min(50vh, calc(100vh - 100px))',
    borderRadius: '16px', display: 'flex', flexDirection: 'column', overflow: 'auto',
    fontSize: '13px', lineHeight: '1.4', overflowWrap: 'anywhere', overscrollBehavior: 'contain',
  },
  'wf-qc-open': { background: '#2563eb', color: '#fff' },
  'wf-qc-symbol': { display: 'inline-flex' },
  'wf-qc-row': { display: 'flex', gap: '4px', alignItems: 'center', flexWrap: 'wrap', flexShrink: '0' },
  'wf-qc-head': { padding: '6px 10px', borderBottom: '1px solid #e4e4e7', fontSize: '12px', flexWrap: 'nowrap', touchAction: 'pan-x' },
  'wf-qc-grip': {
    width: '22px', height: '26px', borderRadius: '6px', display: 'inline-flex',
    alignItems: 'center', justifyContent: 'center', color: '#a1a1aa',
    cursor: 'grab', flexShrink: '0', touchAction: 'none', userSelect: 'none',
  },
  'wf-qc-button': {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '4px', boxSizing: 'border-box',
    font: 'inherit', color: '#3f3f46', minHeight: '28px', padding: '4px 7px', border: 'none',
    background: 'transparent', borderRadius: '6px', cursor: 'pointer', maxWidth: '100%', overflowWrap: 'anywhere',
  },
  'wf-qc-tabs': { display: 'flex', gap: '2px', minWidth: '0', flex: '0 1 auto', overflowX: 'auto', scrollbarWidth: 'thin', touchAction: 'pan-x' },
  'wf-qc-spacer': { flex: '1 0 0px', minWidth: '0', alignSelf: 'stretch', touchAction: 'none' },
  'wf-qc-tab': { flexShrink: '0', maxWidth: '120px', whiteSpace: 'nowrap' },
  'wf-qc-truncate': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  'wf-qc-dot': { width: '7px', height: '7px', border: '1px solid #71717a', borderRadius: '50%', flexShrink: '0' },
  'wf-qc-collapse': { marginLeft: 'auto' },
  'wf-qc-icon': { padding: '4px', width: '26px', flexShrink: '0' },
  'wf-qc-body': { padding: '8px 14px', overflowY: 'auto', minHeight: '48px' },
  'wf-qc-title': { marginBottom: '4px', gap: '8px' },
  'wf-qc-item': { minHeight: '32px' },
  'wf-qc-option': { flex: '1 1 160px', textAlign: 'left', justifyContent: 'flex-start', gap: '7px' },
  'wf-qc-mark': {
    width: '14px', height: '14px', borderRadius: '50%', border: '1px solid #a1a1aa', flexShrink: '0',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box',
  },
  'wf-qc-square': { borderRadius: '3px' },
  'wf-qc-view': {
    background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe', borderRadius: '99px',
    padding: '2px 8px', fontSize: '11px', fontWeight: '600', minHeight: '24px',
  },
  'wf-qc-foot': { padding: '6px 10px', borderTop: '1px solid #e4e4e7', fontSize: '12px' },
  'wf-qc-prev': { marginLeft: 'auto' },
  'wf-qc-primary': { background: '#2563eb', color: '#fff', padding: '5px 10px' },
  'wf-qc-selected': { background: '#eff6ff', color: '#1d4ed8', fontWeight: '600' },
  'wf-qc-line': { width: '100%', gap: '12px', textAlign: 'left', padding: '8px', borderBottom: '1px solid #f4f4f5' },
  'wf-qc-summary': { flex: '1', color: '#52525b', textAlign: 'right' },
  'wf-qc-thin': { padding: '7px 10px', fontSize: '12px', gap: '3px' },
  'wf-qc-compact': { flex: '0 1 auto', padding: '4px', gap: '4px' },
};

const quickCss = Object.entries(quickStyles).map(([name, style]) => {
  const declarations = Object.entries(style).map(([prop, value]) =>
    prop.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase()) + ':' + value);
  return '.' + name + '{' + declarations.join(';') + '}';
}).join('\n');

export const FALLBACK_STYLES = {
  ...quickStyles,
  'wf-stage': {
    position: 'fixed', inset: '0', display: 'block', width: '100%', height: '100%',
    maxWidth: 'none', maxHeight: 'none', margin: '0', padding: '0', border: '0', outline: 'none',
    background: 'transparent', color: 'inherit', overflow: 'visible', pointerEvents: 'none',
  },
  'wf-dock': {
    position: 'fixed', bottom: '18px', left: '50%', transform: 'translateX(-50%)',
    background: '#18181b', color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)',
    borderRadius: '999px', padding: '4px 7px', display: 'flex', alignItems: 'center',
    gap: '4px', pointerEvents: 'auto', fontFamily: 'system-ui,sans-serif', fontSize: '12px',
    zIndex: '2147483645', maxWidth: 'calc(100vw - 16px)', overflowX: 'auto',
    boxShadow: '0 14px 36px rgba(0,0,0,0.24)', userSelect: 'none', boxSizing: 'border-box'
  },
  'wf-grip': {
    width: '24px', height: '32px', borderRadius: '99px', border: 'none', background: 'transparent',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#a1a1aa',
    cursor: 'grab', flexShrink: '0', touchAction: 'none', padding: '0'
  },
  'wf-seg': {
    display: 'inline-flex', background: '#27272a', borderRadius: '99px', padding: '2px', gap: '2px', flexShrink: '0'
  },
  'wf-cand-btn': {
    height: '28px', padding: '0 10px', borderRadius: '99px', border: 'none', background: 'transparent',
    fontSize: '12px', fontWeight: '600', color: '#a1a1aa', whiteSpace: 'nowrap', cursor: 'pointer'
  },
  'wf-div': {
    width: '1px', height: '18px', background: 'rgba(255,255,255,0.14)', margin: '0 2px', flexShrink: '0'
  },
  'wf-tool-btn': {
    height: '32px', padding: '0 9px', borderRadius: '99px', border: 'none',
    background: 'transparent', color: '#d4d4d8', cursor: 'pointer', display: 'inline-flex',
    alignItems: 'center', gap: '5px', fontSize: '12px', whiteSpace: 'nowrap', flexShrink: '0'
  },
  'wf-cta': {
    height: '32px', padding: '0 13px', borderRadius: '99px', border: 'none',
    background: '#ffffff', color: '#18181b', cursor: 'pointer', display: 'inline-flex',
    alignItems: 'center', gap: '5px', fontSize: '12px', fontWeight: '600', whiteSpace: 'nowrap', flexShrink: '0'
  },
  'wf-card': {
    background: '#ffffff', color: '#18181b', border: '1px solid #d4d4d8',
    borderRadius: '12px', boxShadow: '0 18px 42px rgba(9,9,11,0.18)', pointerEvents: 'auto',
    fontFamily: 'system-ui,sans-serif', fontSize: '13px', boxSizing: 'border-box'
  },
  'wf-list-popover': {
    position: 'fixed', bottom: '68px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '2147483645', width: '400px', maxWidth: 'calc(100vw - 20px)',
    maxHeight: 'min(62vh, 480px)', display: 'flex', flexDirection: 'column', overflow: 'hidden'
  },
  'wf-pop-head': {
    padding: '10px 14px', borderBottom: '1px solid #e4e4e7', display: 'flex',
    alignItems: 'center', justifyContent: 'space-between', gap: '8px', background: '#fafafa'
  },
  'wf-pop-title': {
    margin: '0', fontSize: '13px', fontWeight: '650', color: '#18181b'
  },
  'wf-pop-body': {
    padding: '12px 14px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px'
  },
  'wf-hover-box': {
    position: 'fixed', pointerEvents: 'none', zIndex: '2147483641',
    border: '2px solid #2563eb', background: 'rgba(37,99,235,0.08)', borderRadius: '4px',
    boxSizing: 'border-box'
  },
  'wf-hover-label': {
    position: 'absolute', left: '-2px', top: '-24px', background: '#2563eb', color: '#ffffff',
    fontSize: '11px', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
    padding: '2px 6px', borderRadius: '4px 4px 4px 0', whiteSpace: 'nowrap', maxWidth: '280px',
    overflow: 'hidden', textOverflow: 'ellipsis'
  },
  'wf-area-rect': {
    position: 'fixed', border: '1.5px dashed #2563eb', background: 'rgba(37,99,235,0.11)',
    pointerEvents: 'none', zIndex: '2147483642', boxSizing: 'border-box'
  },
  'wf-area-dim': {
    position: 'absolute', right: '0', bottom: '-22px', background: '#18181b', color: '#ffffff',
    fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', fontSize: '11px',
    padding: '1px 6px', borderRadius: '4px', whiteSpace: 'nowrap'
  },
  'wf-mode-banner': {
    position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '2147483644', background: '#18181b', color: '#fafafa',
    border: '1px solid rgba(255,255,255,0.14)', borderRadius: '999px', padding: '5px 12px',
    fontSize: '12px', alignItems: 'center', gap: '8px', pointerEvents: 'auto', whiteSpace: 'nowrap'
  },
  'wf-mode-exit': {
    color: '#93c5fd', fontWeight: '600', fontSize: '11.5px', padding: '1px 7px',
    borderRadius: '999px', background: 'rgba(255,255,255,0.1)', border: 'none', cursor: 'pointer'
  },
  'wf-pins-layer': {
    position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '2147483638', overflow: 'hidden'
  },
  'wf-pin-area-box': {
    position: 'fixed', border: '1.5px dashed rgba(37,99,235,0.72)', background: 'rgba(37,99,235,0.06)',
    borderRadius: '4px', pointerEvents: 'none', boxSizing: 'border-box'
  },
  'wf-pin-wrap': {
    position: 'fixed', pointerEvents: 'auto', transform: 'translate(-50%, -50%)', zIndex: '2147483639'
  },
  'wf-pin': {
    width: '26px', height: '26px', borderRadius: '50%', background: '#18181b', color: '#ffffff',
    border: '2px solid #ffffff', boxShadow: '0 2px 8px rgba(9,9,11,0.28)', fontSize: '11.5px',
    fontWeight: '700', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer'
  },
  'wf-pin-tooltip': {
    position: 'absolute', left: '32px', top: '-4px', width: '236px', background: '#18181b',
    color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)', borderRadius: '8px',
    padding: '8px 10px', boxShadow: '0 8px 24px rgba(9,9,11,0.22)', fontSize: '12px',
    lineHeight: '1.45', pointerEvents: 'none', opacity: '0', visibility: 'hidden', zIndex: '2147483640'
  },
  'wf-pin-tip-head': {
    fontSize: '11px', color: '#a1a1aa', marginBottom: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
  },
  'wf-pin-tip-body': {
    color: '#fafafa', wordBreak: 'break-word'
  },
  'wf-pin-tip-foot': {
    fontSize: '10.5px', color: '#93c5fd', marginTop: '4px'
  },
  'wf-modal-backdrop': {
    position: 'fixed', inset: '0', background: 'rgba(9,9,11,0.44)', display: 'flex',
    alignItems: 'center', justifyContent: 'center', padding: '16px 12px',
    pointerEvents: 'auto', zIndex: '2147483646', boxSizing: 'border-box'
  },
  'wf-modal': {
    width: '680px', maxWidth: '100%', maxHeight: 'min(90vh, 840px)',
    display: 'flex', flexDirection: 'column', overflow: 'hidden'
  },
  'is-dual-col': { width: 'min(940px, calc(100vw - 24px))' },
  'wf-modal-columns': {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))',
    overflowY: 'auto', minHeight: '0', flex: '1', overflowWrap: 'anywhere'
  },
  'wf-modal-col': { minWidth: '0', padding: '12px', display: 'flex', flexDirection: 'column', gap: '12px' },
  'wf-dim-card': { padding: '10px', border: '1px solid #e4e4e7', borderRadius: '8px', marginBottom: '10px' },
  'wf-dim-title': { margin: '0 0 6px' },
  'wf-dim-opt-row': { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' },
  'wf-dim-opt-btn': {
    flex: '1', minWidth: '0', minHeight: '29px', textAlign: 'left', fontSize: '12px', padding: '4px 7px',
    overflowWrap: 'anywhere', background: '#fafafa', border: '1px solid #e4e4e7', borderRadius: '6px', cursor: 'pointer'
  },
  'wf-dim-opt-actions': { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '4px', maxWidth: '64%' },
  'wf-dim-view-btn': {
    maxWidth: '100%', overflowWrap: 'anywhere', border: '1px solid #bfdbfe', background: '#eff6ff', color: '#1d4ed8',
    padding: '4px 7px', borderRadius: '16px', fontSize: '11px', cursor: 'pointer'
  },
  'is-current': { background: '#dbeafe', borderColor: '#93c5fd', color: '#1e40af' },
  'wf-export-toggle': { color: '#52525b', background: 'transparent' },
  'wf-export-panel': {
    display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px',
    padding: '8px 10px', background: '#fff', border: '1px solid #e4e4e7', borderRadius: '8px'
  },
  'wf-modal-head': {
    flexShrink: '0',
    padding: '12px 18px', borderBottom: '1px solid #e4e4e7', display: 'flex',
    alignItems: 'center', justifyContent: 'space-between', gap: '12px', background: '#fafafa', flexWrap: 'wrap'
  },
  'wf-modal-title': {
    margin: '0', fontSize: '15px', fontWeight: '650', color: '#18181b'
  },
  'wf-modal-sub': {
    fontSize: '11.5px', color: '#71717a', marginTop: '2px'
  },
  'wf-modal-body': {
    padding: '14px 18px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '14px', flex: '1', minHeight: '0'
  },
  'wf-modal-foot': {
    flexShrink: '0',
    maxHeight: '52vh', overflowY: 'auto', overflowWrap: 'anywhere',
    padding: '12px 18px', borderTop: '1px solid #e4e4e7', background: '#fafafa',
    display: 'flex', flexDirection: 'column', gap: '10px'
  },
  'wf-section-title': {
    margin: '0 0 8px', fontSize: '12px', fontWeight: '650', color: '#52525b'
  },
  'wf-capture-mask': {
    position: 'fixed', inset: '0', cursor: 'crosshair', pointerEvents: 'auto',
    zIndex: '2147483640', background: 'transparent'
  },
  'wf-drag-shield': {
    position: 'fixed', inset: '0', cursor: 'grabbing', pointerEvents: 'auto',
    zIndex: '2147483644', background: 'transparent', userSelect: 'none'
  },
  'wf-composer-popover': {
    position: 'fixed', width: '356px', maxWidth: 'calc(100vw - 20px)', padding: '12px',
    zIndex: '2147483646', pointerEvents: 'auto', boxSizing: 'border-box'
  },
  'wf-comp-head': {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '8px'
  },
  'wf-comp-target': {
    display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0', flex: '1'
  },
  'wf-kind-pill': {
    fontSize: '11px', fontWeight: '600', padding: '2px 6px', borderRadius: '5px',
    background: '#eff6ff', color: '#2563eb', whiteSpace: 'nowrap', flexShrink: '0'
  },
  'wf-fallback-pill': {
    fontSize: '10.5px', fontWeight: '600', padding: '1px 6px', borderRadius: '5px',
    background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a', whiteSpace: 'nowrap', flexShrink: '0'
  },
  'wf-parent-bar': {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px',
    background: '#f4f4f5', border: '1px solid #e4e4e7', borderRadius: '7px', padding: '4px 8px',
    marginBottom: '8px', fontSize: '11.5px', color: '#3f3f46'
  },
  'wf-parent-btns': {
    display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: '0'
  },
  'wf-quote-box': {
    background: '#fefce8', borderLeft: '3px solid #eab308', padding: '6px 9px',
    borderRadius: '0 6px 6px 0', fontSize: '12px', color: '#713f12', marginBottom: '8px', wordBreak: 'break-word'
  },
  'wf-textarea': {
    width: '100%', minHeight: '76px', padding: '8px 10px', border: '1px solid #d4d4d8',
    borderRadius: '8px', fontSize: '13px', color: '#18181b', background: '#ffffff', boxSizing: 'border-box'
  },
  'wf-input': {
    height: '32px', padding: '0 10px', border: '1px solid #d4d4d8', borderRadius: '7px',
    fontSize: '12px', color: '#18181b', background: '#ffffff', minWidth: '0', flex: '1', boxSizing: 'border-box'
  },
  'wf-mini-btn': {
    padding: '3px 8px', borderRadius: '5px', fontSize: '11px', fontWeight: '600',
    border: '1px solid #d4d4d8', background: '#ffffff', color: '#18181b',
    display: 'inline-flex', alignItems: 'center', gap: '4px', minHeight: '24px', cursor: 'pointer', whiteSpace: 'nowrap'
  },
  'wf-btn': {
    height: '30px', padding: '0 11px', borderRadius: '7px', fontSize: '12px', fontWeight: '600',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '5px',
    border: '1px solid #d4d4d8', background: '#ffffff', color: '#18181b', cursor: 'pointer', whiteSpace: 'nowrap'
  },
  'wf-btn-primary': {
    background: '#18181b', borderColor: '#18181b', color: '#ffffff'
  },
  'wf-btn-accent': {
    background: '#2563eb', borderColor: '#2563eb', color: '#ffffff'
  },
  'wf-btn-danger': {
    color: '#dc2626', borderColor: '#fecaca', background: '#ffffff'
  },
  'wf-icon-btn': {
    width: '24px', height: '24px', borderRadius: '5px', border: 'none', background: 'transparent',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#52525b', cursor: 'pointer'
  },
  'wf-note-item': {
    border: '1px solid #e4e4e7', borderRadius: '8px', padding: '9px 10px', background: '#ffffff',
    display: 'flex', flexDirection: 'column', gap: '6px'
  },
  'wf-note-top': {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px'
  },
  'wf-note-meta': {
    display: 'flex', alignItems: 'center', gap: '5px', minWidth: '0', flexWrap: 'wrap'
  },
  'wf-note-num': {
    width: '19px', height: '19px', borderRadius: '50%', background: '#18181b', color: '#ffffff',
    fontSize: '11px', fontWeight: '700', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: '0'
  },
  'wf-cand-tag': {
    fontSize: '10.5px', fontWeight: '650', padding: '1px 6px', borderRadius: '4px',
    background: '#f4f4f5', color: '#3f3f46', border: '1px solid #e4e4e7', whiteSpace: 'nowrap'
  },
  'wf-note-target-line': {
    fontSize: '11px', color: '#71717a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
  },
  'wf-note-body': {
    margin: '0', fontSize: '12.5px', color: '#18181b', lineHeight: '1.5', wordBreak: 'break-word', whiteSpace: 'pre-wrap'
  },
  'wf-note-actions': {
    display: 'flex', alignItems: 'center', gap: '4px', flexShrink: '0'
  },
  'wf-pref-chips': {
    display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
  },
  'wf-pref-chip': {
    padding: '4px 10px', borderRadius: '7px', fontSize: '12px', fontWeight: '550',
    border: '1px solid #d4d4d8', background: '#ffffff', color: '#3f3f46', minHeight: '28px',
    display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer'
  },
  'wf-status-row': {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
    padding: '8px 10px', borderRadius: '8px', fontSize: '12px', flexWrap: 'wrap',
    background: '#f4f4f5', border: '1px solid #e4e4e7'
  },
  'wf-pair-row': {
    display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
  },
  'wf-row-between': {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap'
  },
  'wf-row-gap': {
    display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap'
  },
  'wf-thumbs': {
    display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px'
  },
  'wf-thumb-item': {
    position: 'relative', border: '1px solid #e4e4e7', borderRadius: '6px', padding: '3px',
    background: '#fafafa', width: '96px', boxSizing: 'border-box'
  },
  'wf-thumb-img': {
    width: '100%', height: '52px', objectFit: 'cover', borderRadius: '4px', display: 'block', background: '#f4f4f5'
  },
  'wf-thumb-fallback': {
    width: '100%', height: '52px', borderRadius: '4px', background: '#eff6ff', border: '1px solid #bfdbfe',
    color: '#1e40af', fontSize: '10px', padding: '4px', display: 'flex', flexDirection: 'column',
    alignItems: 'center', justifyContent: 'center', gap: '2px', textAlign: 'center', boxSizing: 'border-box'
  },
  'wf-thumb-size': {
    fontSize: '9.5px', color: '#3b82f6'
  },
  'wf-thumb-missing': {
    width: '100%', height: '52px', borderRadius: '4px', background: '#fef3c7', color: '#92400e',
    fontSize: '10px', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center',
    textAlign: 'center', boxSizing: 'border-box'
  },
  'wf-thumb-name': {
    fontSize: '10px', color: '#52525b', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: '3px'
  },
  'wf-thumb-del': {
    position: 'absolute', top: '-6px', right: '-6px', width: '18px', height: '18px', borderRadius: '50%',
    background: '#18181b', color: '#ffffff', fontSize: '11px', border: 'none', cursor: 'pointer',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center'
  },
  'wf-banner': {
    padding: '8px 10px', borderRadius: '7px', fontSize: '12px', lineHeight: '1.45',
    background: '#f4f4f5', border: '1px solid #d4d4d8', color: '#18181b'
  },
  'wf-inline-error': {
    marginTop: '6px', padding: '6px 8px', borderRadius: '6px', background: '#fef2f2',
    border: '1px solid #fecaca', color: '#b91c1c', fontSize: '11.5px', lineHeight: '1.4'
  },
  'wf-md-preview': {
    background: '#18181b', color: '#e4e4e7', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace',
    fontSize: '11px', lineHeight: '1.45', padding: '9px 10px', borderRadius: '8px',
    maxHeight: '150px', overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: '0'
  },
  'wf-empty': {
    padding: '10px 12px', textAlign: 'center', fontSize: '12px', color: '#71717a',
    border: '1px dashed #e4e4e7', borderRadius: '8px', background: '#ffffff'
  },
  'wf-subtle-note': {
    fontSize: '11.5px', color: '#71717a', lineHeight: '1.4'
  },
  'wf-toast': {
    position: 'fixed', bottom: '66px', left: '50%', transform: 'translateX(-50%)', zIndex: '2147483647',
    background: '#18181b', color: '#fafafa', border: '1px solid rgba(255,255,255,0.14)',
    padding: '7px 14px', borderRadius: '999px', fontSize: '12px', pointerEvents: 'none', textAlign: 'center'
  },
  'wf-move-card': {
    position: 'fixed', width: '348px', maxWidth: 'calc(100vw - 20px)', padding: '12px',
    zIndex: '2147483646', pointerEvents: 'auto', boxSizing: 'border-box'
  },
  'wf-contrast-bar': {
    position: 'fixed', bottom: '68px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '2147483646', background: '#18181b', color: '#fafafa', borderRadius: '999px',
    padding: '6px 10px', display: 'flex', alignItems: 'center', gap: '8px', pointerEvents: 'auto'
  },
  'wf-rescue-btn': {
    position: 'fixed', zIndex: '2147483639', pointerEvents: 'auto', transform: 'translate(-50%, -50%)',
    background: '#eff6ff', color: '#1d4ed8', border: '1.5px dashed #2563eb', borderRadius: '999px',
    padding: '3px 9px', fontSize: '11px', fontWeight: '600', cursor: 'pointer', display: 'inline-flex',
    alignItems: 'center', gap: '4px', whiteSpace: 'nowrap'
  }
};

export const FALLBACK_NARROW_STYLES = {
  'wf-dock': {
    bottom: '10px', padding: '3px 4px', gap: '1px',
    maxWidth: 'calc(100vw - 8px)', overflowX: 'auto'
  },
  'wf-grip': { display: 'none' },
  'wf-qc-symbol': { display: 'none' },
  'wf-qc-toggle-word': { display: 'none' },
  'wf-qc-toggle': { fontSize: '11px', gap: '0' },
  'wf-seg': { minWidth: '0', flexShrink: '1', overflowX: 'auto' },
  'wf-quick-choices': { bottom: '60px' },
  'wf-lbl': { display: 'none' },
  'wf-btn-label': { display: 'none' },
  'wf-cand-prefix': { display: 'none' },
  'wf-cta-extra': { display: 'none' },
  'wf-cand-btn': { padding: '0 5px', height: '26px', fontSize: '11px', maxWidth: '72px' },
  'wf-tool-btn': { padding: '0 4px', height: '28px', gap: '3px', minWidth: '25px' },
  'wf-div': { margin: '0 1px' },
  'wf-cta': { padding: '0 8px', height: '28px', fontSize: '11px', gap: '3px' },
  'wf-list-popover': { bottom: '58px', width: 'calc(100vw - 16px)' },
  'wf-modal-head': { padding: '10px 12px' },
  'wf-modal-body': { padding: '10px 12px' },
  'wf-modal-foot': { padding: '10px 12px' }
};

export function h(tag, props, children) {
  const el = document.createElement(tag);
  if (props) {
    if (!useConstructableStyles && props.className) {
      const isNarrow = typeof window !== 'undefined' && window.innerWidth <= 640;
      for (const cls of String(props.className).split(/\s+/)) {
        if (FALLBACK_STYLES[cls]) Object.assign(el.style, FALLBACK_STYLES[cls]);
        if (isNarrow && FALLBACK_NARROW_STYLES[cls]) Object.assign(el.style, FALLBACK_NARROW_STYLES[cls]);
      }
    }
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') {
        el.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
      } else if (k === 'value' && 'value' in el) el.value = v;
      else if (k === 'checked' && 'checked' in el) el.checked = Boolean(v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  if (children !== undefined && children !== null) {
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === undefined || child === null || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        el.appendChild(document.createTextNode(String(child)));
      } else {
        el.appendChild(child);
      }
    }
  }
  return el;
}

export const ICON_PATHS = {
  pointer: ['M5 3l12 7-5 1.5L10 17 5 3z'],
  target: ['M12 2v4M12 18v4M2 12h4M18 12h4', 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z'],
  text: ['M4 6h16M12 6v12M8 18h8'],
  area: ['M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4'],
  page: ['M6 3h9l4 4v14H6V3z', 'M14 3v5h5M9 12h6M9 16h4'],
  list: ['M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01'],
  check: ['M5 13l4 4L19 7'],
  send: ['M21 3L10 14', 'M21 3l-7 18-4-7-7-4 18-7z'],
  copy: ['M9 9h10v10H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'],
  download: ['M12 3v12M7 10l5 5 5-5M4 19h16'],
  image: ['M4 5h16v14H4z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M4 16l4-4 3 3 4-4 5 5'],
  up: ['M12 19V5M6 11l6-6 6 6'],
  down: ['M12 5v14M6 13l6 6 6-6'],
  close: ['M6 6l12 12M18 6L6 18'],
  grip: ['M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01'],
  edit: ['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z'],
  trash: ['M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13'],
  pin: ['M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10z', 'M12 11a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
  link: ['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'],
  refresh: ['M21 12a9 9 0 1 1-3-6.7L21 8', 'M21 3v5h-5'],
  lock: ['M7 11V7a5 5 0 0 1 10 0v4', 'M5 11h14v10H5z'],
  move: ['M5 9l-3 3 3 3', 'M9 5l3-3 3 3', 'M15 19l-3 3-3-3', 'M19 9l3 3-3 3', 'M2 12h20', 'M12 2v20'],
  sliders: ['M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3', 'M1 14h6M9 8h6M17 16h6'],
  undo: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'],
  arrowRight: ['M5 12h14', 'M13 6l6 6-6 6'],
  chevronLeft: ['M15 5l-7 7 7 7'],
  chevronDown: ['M5 9l7 7 7-7'],
  chevron: ['M9 18l6-6-6-6']
};

export function svgIcon(name, size) {
  const sz = size || 14;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(sz));
  svg.setAttribute('height', String(sz));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const paths = ICON_PATHS[name] || ICON_PATHS.target;
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

export const OVERLAY_CSS = `
  *, *::before, *::after { box-sizing: border-box; }
  :host {
    all: initial;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.5;
    color: #18181b;
    -webkit-font-smoothing: antialiased;
  }
  .wf-stage {
    position: fixed; inset: 0; display: block; width: 100%; height: 100%;
    max-width: none; max-height: none; margin: 0; padding: 0; border: 0; outline: none;
    background: transparent; color: inherit; overflow: visible; pointer-events: none;
  }
  .wf-stage::backdrop { background: transparent; pointer-events: none; }
  button, input, textarea {
    font-family: inherit;
    font-size: inherit;
  }
  button {
    cursor: pointer;
    border: none;
    background: none;
    color: inherit;
    padding: 0;
  }
  button:focus-visible, input:focus-visible, textarea:focus-visible {
    outline: 2px solid #2563eb;
    outline-offset: 2px;
  }
  [hidden] { display: none !important; }
  .tabular { font-variant-numeric: tabular-nums; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }

  /* Capture overlays */
  .wf-capture-mask {
    position: fixed;
    inset: 0;
    z-index: 2147483640;
    cursor: crosshair;
    background: transparent;
    pointer-events: auto;
  }
  .wf-capture-mask.is-area {
    background: rgba(24, 24, 27, 0.03);
  }
  .wf-hover-box {
    position: fixed;
    pointer-events: none;
    z-index: 2147483641;
    border: 2px solid #2563eb;
    background: rgba(37, 99, 235, 0.08);
    border-radius: 4px;
    transition: all 40ms linear;
  }
  .wf-hover-label {
    position: absolute;
    left: -2px;
    top: -24px;
    background: #2563eb;
    color: #ffffff;
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    padding: 2px 6px;
    border-radius: 4px 4px 4px 0;
    white-space: nowrap;
    max-width: 280px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-area-rect {
    position: fixed;
    border: 1.5px dashed #2563eb;
    background: rgba(37, 99, 235, 0.11);
    pointer-events: none;
    z-index: 2147483642;
  }
  .wf-area-dim {
    position: absolute;
    right: 0;
    bottom: -22px;
    background: #18181b;
    color: #ffffff;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 4px;
    white-space: nowrap;
  }

  /* Mode banner */
  .wf-mode-banner {
    position: fixed;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483644;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.16);
    max-width: calc(100vw - 24px);
    white-space: nowrap;
    pointer-events: auto;
  }
  .wf-mode-exit {
    color: #93c5fd;
    font-weight: 600;
    font-size: 11.5px;
    padding: 1px 7px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.1);
  }
  .wf-mode-exit:hover { background: rgba(255, 255, 255, 0.18); }

  /* Pins layer */
  .wf-pins-layer {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 2147483638;
    overflow: hidden;
  }
  .wf-pin-area-box {
    position: fixed;
    border: 1.5px dashed rgba(37, 99, 235, 0.72);
    background: rgba(37, 99, 235, 0.06);
    border-radius: 4px;
    pointer-events: none;
  }
  .wf-pin-wrap {
    position: fixed;
    pointer-events: auto;
    transform: translate(-50%, -50%);
    z-index: 2147483639;
  }
  .wf-pin {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    border: 2px solid #ffffff;
    box-shadow: 0 2px 8px rgba(9, 9, 11, 0.28);
    font-size: 11.5px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: transform 120ms ease, background 120ms ease;
  }
  .wf-pin:hover, .wf-pin.is-active {
    background: #2563eb;
    transform: scale(1.1);
  }
  .wf-pin-tooltip {
    position: absolute;
    left: 32px;
    top: -4px;
    width: 236px;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 8px;
    padding: 8px 10px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.22);
    font-size: 12px;
    line-height: 1.45;
    pointer-events: none;
    opacity: 0;
    visibility: hidden;
    transition: opacity 120ms ease;
    z-index: 2147483640;
  }
  .wf-pin-wrap:hover .wf-pin-tooltip,
  .wf-pin-wrap:focus-within .wf-pin-tooltip {
    opacity: 1;
    visibility: visible;
  }
  .wf-pin-tooltip.is-left {
    left: auto;
    right: 32px;
  }
  .wf-pin-tip-head {
    font-size: 11px;
    color: #a1a1aa;
    margin-bottom: 3px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-pin-tip-body {
    color: #fafafa;
    word-break: break-word;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .wf-pin-tip-foot {
    font-size: 10.5px;
    color: #93c5fd;
    margin-top: 4px;
  }

  /* Bottom Single-Pill Floating Island (Morph 1) */
  .wf-dock {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483645;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.13);
    border-radius: 999px;
    padding: 4px 7px;
    box-shadow: 0 18px 42px rgba(9, 9, 11, 0.22), 0 2px 8px rgba(9, 9, 11, 0.1);
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: calc(100vw - 16px);
    pointer-events: auto;
    user-select: none;
  }
  .wf-dock.is-dragged {
    transform: none;
  }
  .wf-drag-shield {
    position: fixed;
    inset: 0;
    z-index: 2147483644;
    cursor: grabbing;
    background: transparent;
    pointer-events: auto;
    user-select: none;
  }
  .wf-grip {
    width: 24px;
    height: 32px;
    border-radius: 99px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #a1a1aa;
    cursor: grab;
    flex-shrink: 0;
    touch-action: none;
  }
  .wf-grip:active { cursor: grabbing; color: #ffffff; }
  .wf-seg {
    display: inline-flex;
    background: #27272a;
    border-radius: 99px;
    padding: 2px;
    gap: 2px;
    flex-shrink: 0;
  }
  .wf-cand-btn {
    height: 28px;
    padding: 0 10px;
    border-radius: 99px;
    font-size: 12px;
    font-weight: 600;
    color: #a1a1aa;
    white-space: nowrap;
    max-width: 112px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-cand-btn:hover { color: #ffffff; }
  .wf-cand-btn[aria-pressed="true"] {
    background: #ffffff;
    color: #18181b;
  }
  .wf-div {
    width: 1px;
    height: 18px;
    background: rgba(255, 255, 255, 0.14);
    margin: 0 2px;
    flex-shrink: 0;
  }
  .wf-tool-btn {
    height: 32px;
    min-width: 32px;
    padding: 0 8px;
    border-radius: 99px;
    font-size: 12px;
    font-weight: 500;
    color: #d4d4d8;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-tool-btn.is-icon-only {
    width: 32px;
    padding: 0;
  }
  .wf-tool-btn:hover { background: rgba(255, 255, 255, 0.12); color: #ffffff; }
  .wf-tool-btn[aria-pressed="true"] {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-dock-tip {
    position: fixed;
    z-index: 2147483647;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 7px;
    padding: 5px 9px;
    font-size: 11.5px;
    line-height: 1.35;
    box-shadow: 0 8px 20px rgba(9, 9, 11, 0.24);
    pointer-events: none;
    white-space: nowrap;
    max-width: calc(100vw - 16px);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .wf-cta {
    height: 32px;
    padding: 0 13px;
    border-radius: 99px;
    background: #ffffff;
    color: #18181b;
    font-size: 12px;
    font-weight: 650;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-cta:hover { background: #e4e4e7; }

  /* Shared Card */
  .wf-card {
    background: #ffffff;
    color: #18181b;
    border: 1px solid #d4d4d8;
    border-radius: 12px;
    box-shadow: 0 18px 42px rgba(9, 9, 11, 0.18), 0 2px 8px rgba(9, 9, 11, 0.08);
    pointer-events: auto;
  }

  ${quickCss}
  .wf-quick-choices.is-dragged { transform: none; }
  .wf-qc-head.is-draggable, .wf-qc-thin.is-draggable { cursor: grab; user-select: none; }
  .wf-qc-head.is-draggable:active, .wf-qc-thin.is-draggable:active, .wf-qc-grip:active { cursor: grabbing; }
  .wf-qc-thin.is-draggable { touch-action: none; }
  .wf-qc-grip:hover { background: #f4f4f5; color: #52525b; }
  .wf-dock .wf-qc-open { background: #2563eb; color: white; }
  .wf-dock .wf-seg { min-width: 0; flex-shrink: 1; overflow-x: auto; scrollbar-width: none; }
  .wf-seg .wf-cand-btn { flex-shrink: 0; }
  .wf-qc-button:focus-visible { outline-offset: -2px; }
  .wf-qc-button:hover:not(:disabled) { background: #f4f4f5; }
  .wf-qc-view:hover:not(:disabled), .wf-qc-selected:hover:not(:disabled) { background: #dbeafe; }
  .wf-qc-primary:hover:not(:disabled) { background: #1d4ed8; }
  .wf-qc-button:disabled { opacity: .5; cursor: default; }
  .wf-qc-tab.wf-qc-selected { box-shadow: inset 0 -2px #2563eb; border-radius: 5px 5px 0 0; }
  .wf-qc-tab svg { color: #2563eb; flex-shrink: 0; }
  .wf-qc-title small { background: #eff6ff; color: #1d4ed8; padding: 1px 6px; border-radius: 4px; }
  .wf-qc-selected .wf-qc-mark { background: #2563eb; border-color: #2563eb; color: white; }
  .wf-qc-line strong { max-width: 45%; }
  .wf-quick-choices.is-thin { width: max-content; min-width: min(552px, calc(100vw - 24px)); }
  .wf-qc-compact .wf-qc-label { max-width: 106px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Quick List Popover above bottom capsule */
  .wf-list-popover {
    position: fixed;
    bottom: 68px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483645;
    width: 400px;
    max-width: calc(100vw - 20px);
    max-height: min(62vh, 480px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .wf-pop-head {
    padding: 10px 14px;
    border-bottom: 1px solid #e4e4e7;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    background: #fafafa;
  }
  .wf-pop-title { margin: 0; font-size: 13px; font-weight: 650; color: #18181b; }
  .wf-pop-body {
    padding: 12px 14px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  /* In-Place Composer Popover */
  .wf-composer-popover {
    position: fixed;
    z-index: 2147483646;
    width: 356px;
    max-width: calc(100vw - 20px);
    padding: 12px;
  }
  .wf-comp-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .wf-comp-head.is-draggable {
    cursor: grab;
    touch-action: none;
    user-select: none;
  }
  .wf-comp-head.is-draggable:active {
    cursor: grabbing;
  }
  .wf-comp-grip {
    color: #a1a1aa;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .wf-dirty-modal {
    width: min(440px, calc(100vw - 24px));
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .wf-dirty-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    color: #18181b;
  }
  .wf-dirty-desc {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.55;
    color: #52525b;
  }
  .wf-dirty-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 2px;
  }
  .wf-comp-target {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
  }
  .wf-kind-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 6px;
    border-radius: 5px;
    background: #eff6ff;
    color: #2563eb;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-fallback-pill {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 5px;
    background: #fffbeb;
    color: #b45309;
    border: 1px solid #fde68a;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .wf-selector-text {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    color: #52525b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-parent-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    background: #f4f4f5;
    border: 1px solid #e4e4e7;
    border-radius: 7px;
    padding: 4px 8px;
    margin-bottom: 8px;
    font-size: 11.5px;
    color: #3f3f46;
  }
  .wf-parent-btns {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .wf-mini-btn {
    padding: 3px 8px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 600;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #18181b;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-height: 24px;
    white-space: nowrap;
  }
  .wf-mini-btn:hover:not(:disabled) { background: #f4f4f5; }
  .wf-mini-btn:disabled { opacity: 0.42; cursor: not-allowed; }

  .wf-quote-box {
    background: #fefce8;
    border-left: 3px solid #eab308;
    padding: 6px 9px;
    border-radius: 0 6px 6px 0;
    font-size: 12px;
    color: #713f12;
    margin-bottom: 8px;
    word-break: break-word;
    max-height: 80px;
    overflow-y: auto;
  }
  .wf-textarea {
    width: 100%;
    min-height: 76px;
    padding: 8px 10px;
    border: 1px solid #d4d4d8;
    border-radius: 8px;
    font-size: 13px;
    color: #18181b;
    background: #ffffff;
    resize: vertical;
  }
  .wf-textarea:disabled {
    opacity: 0.6;
    background: #f4f4f5;
    cursor: not-allowed;
  }
  .wf-input {
    height: 32px;
    padding: 0 10px;
    border: 1px solid #d4d4d8;
    border-radius: 7px;
    font-size: 12px;
    color: #18181b;
    background: #ffffff;
    min-width: 0;
    flex: 1;
  }
  .wf-attach-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .wf-attach-hint {
    font-size: 11px;
    color: #71717a;
  }
  .wf-inline-error {
    margin-top: 6px;
    padding: 6px 8px;
    border-radius: 6px;
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
    font-size: 11.5px;
    line-height: 1.4;
  }
  .wf-thumbs {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 8px;
  }
  .wf-thumb-item {
    position: relative;
    border: 1px solid #e4e4e7;
    border-radius: 6px;
    padding: 3px;
    background: #fafafa;
    width: 96px;
  }
  .wf-thumb-item.is-missing {
    border-color: #fcd34d;
    background: #fffbeb;
  }
  .wf-thumb-img {
    width: 100%;
    height: 52px;
    object-fit: cover;
    border-radius: 4px;
    display: block;
    background: #f4f4f5;
  }
  .wf-thumb-fallback {
    width: 100%;
    height: 52px;
    border-radius: 4px;
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    color: #1e40af;
    font-size: 10px;
    padding: 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    text-align: center;
    line-height: 1.2;
  }
  .wf-thumb-size {
    font-size: 9.5px;
    color: #3b82f6;
  }
  .wf-thumb-missing {
    width: 100%;
    height: 52px;
    border-radius: 4px;
    background: #fef3c7;
    color: #92400e;
    font-size: 10px;
    padding: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    line-height: 1.25;
  }
  .wf-thumb-name {
    font-size: 10px;
    color: #52525b;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-top: 3px;
  }
  .wf-thumb-del {
    position: absolute;
    top: -6px;
    right: -6px;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .wf-comp-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
    padding-top: 8px;
    border-top: 1px solid #f4f4f5;
    flex-wrap: wrap;
  }

  /* Buttons */
  .wf-btn {
    height: 30px;
    padding: 0 11px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #18181b;
  }
  .wf-btn:hover:not(:disabled) { background: #f4f4f5; }
  .wf-btn:disabled { opacity: 0.48; cursor: not-allowed; }
  .wf-btn-primary {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }
  .wf-btn-primary:hover:not(:disabled) { background: #27272a; }
  .wf-btn-accent {
    background: #2563eb;
    border-color: #2563eb;
    color: #ffffff;
  }
  .wf-btn-accent:hover:not(:disabled) { background: #1d4ed8; }
  .wf-btn-danger {
    color: #dc2626;
    border-color: #fecaca;
    background: #ffffff;
  }
  .wf-btn-danger:hover:not(:disabled) { background: #fef2f2; }

  /* Notes list */
  .wf-note-item {
    border: 1px solid #e4e4e7;
    border-radius: 8px;
    padding: 9px 10px;
    background: #ffffff;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .wf-note-item.is-other-cand { background: #fafafa; }
  .wf-note-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .wf-note-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .wf-note-num {
    width: 19px;
    height: 19px;
    border-radius: 50%;
    background: #18181b;
    color: #ffffff;
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .wf-cand-tag {
    font-size: 10.5px;
    font-weight: 650;
    padding: 1px 6px;
    border-radius: 4px;
    background: #f4f4f5;
    color: #3f3f46;
    border: 1px solid #e4e4e7;
    white-space: nowrap;
  }
  .wf-note-target-line {
    font-size: 11px;
    color: #71717a;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-note-body {
    margin: 0;
    font-size: 12.5px;
    color: #18181b;
    line-height: 1.5;
    word-break: break-word;
    white-space: pre-wrap;
  }
  .wf-note-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .wf-icon-btn {
    width: 24px;
    height: 24px;
    border-radius: 5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #52525b;
  }
  .wf-icon-btn:hover:not(:disabled) { background: #f4f4f5; color: #18181b; }
  .wf-icon-btn.is-danger:hover:not(:disabled) { background: #fef2f2; color: #dc2626; }
  .wf-icon-btn:disabled { opacity: 0.42; cursor: not-allowed; }

  /* Centered Summary Modal (Morph 3) */
  .wf-modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 2147483646;
    background: rgba(9, 9, 11, 0.46);
    backdrop-filter: blur(2px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px 12px;
    pointer-events: auto;
  }
  .wf-modal {
    width: 680px;
    max-width: 100%;
    max-height: min(90vh, 840px);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .wf-modal.is-dual-col {
    width: min(940px, calc(100vw - 24px));
  }
  .wf-modal-columns {
    display: grid;
    grid-template-columns: 1.09fr 1fr;
    overflow-wrap: anywhere;
    overflow-y: auto;
    overscroll-behavior: contain;
    flex: 1;
    min-height: 0;
  }
  .wf-modal-col {
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    min-width: 0;
  }
  .wf-modal-col + .wf-modal-col {
    border-left: 1px solid #e4e4e7;
  }
  .wf-choices-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .wf-choices-head .wf-section-title {
    margin: 0;
  }
  .wf-choices-count {
    font-size: 11px;
    font-weight: 600;
    color: #2563eb;
    background: #eff6ff;
    border-radius: 999px;
    padding: 2px 8px;
    white-space: nowrap;
  }
  .wf-dim-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .wf-dim-card {
    border: 1px solid #e4e4e7;
    border-radius: 9px;
    padding: 10px 12px 8px;
    background: #ffffff;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .wf-dim-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 4px;
    flex-wrap: wrap;
  }
  .wf-dim-title {
    margin: 0;
    font-size: 12.5px;
    font-weight: 650;
    color: #18181b;
  }
  .wf-dim-badges {
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .wf-dim-badge {
    font-size: 10.5px;
    font-weight: 600;
    color: #52525b;
    background: #f4f4f5;
    border-radius: 4px;
    padding: 1px 6px;
    white-space: nowrap;
  }
  .wf-dim-opt-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .wf-dim-opt-btn {
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
    min-height: 29px;
    padding: 4px 7px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    text-align: left;
    font-size: 12px;
    color: #27272a;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-dim-opt-btn:hover:not(:disabled) {
    background: #f4f4f5;
  }
  .wf-dim-opt-btn::before {
    content: "";
    display: inline-block;
    width: 13px;
    height: 13px;
    border-radius: 50%;
    border: 1.5px solid #a1a1aa;
    flex-shrink: 0;
  }
  .wf-dim-opt-btn.is-multi::before {
    border-radius: 3px;
  }
  .wf-dim-opt-btn[aria-pressed="true"] {
    color: #1d4ed8;
    background: #eff6ff;
    font-weight: 600;
  }
  .wf-dim-opt-btn[aria-pressed="true"]::before {
    border: 4px solid #2563eb;
  }
  .wf-dim-opt-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wf-dim-opt-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    max-width: 64%;
    gap: 4px;
  }
  .wf-dim-view-btn {
    font-size: 11px;
    font-weight: 600;
    max-width: 100%;
    overflow-wrap: anywhere;
    color: #1d4ed8;
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    padding: 4px 7px;
    border-radius: 16px;
  }
  .wf-dim-view-btn.is-current {
    background: #dbeafe;
    color: #1e40af;
    border-color: #93c5fd;
  }
  .wf-dim-view-btn:hover { border-color: #2563eb; }
  .wf-dim-neutral {
    display: flex;
    align-items: center;
    gap: 10px;
    padding-top: 5px;
    margin-top: 3px;
    border-top: 1px solid #f4f4f5;
    flex-wrap: wrap;
  }
  .wf-dim-neutral .wf-dim-opt-btn {
    flex: 0 1 auto;
    font-size: 11.5px;
    color: #71717a;
    min-height: 25px;
    padding: 2px 7px;
  }
  .wf-dim-neutral .wf-dim-opt-btn[aria-pressed="true"] {
    color: #18181b;
    background: #f4f4f5;
  }
  .wf-dim-neutral .wf-dim-opt-btn[aria-pressed="true"]::before {
    border-color: #18181b;
  }
  @media (max-width: 860px) {
    .wf-modal.is-dual-col {
      width: min(620px, calc(100vw - 20px));
    }
    .wf-modal-columns {
      display: block;
    }
    .wf-modal-col + .wf-modal-col {
      border-left: none;
      border-top: 1px solid #e4e4e7;
    }
  }
  .wf-modal-head {
    flex-shrink: 0;
    padding: 12px 18px;
    border-bottom: 1px solid #e4e4e7;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: #fafafa;
    flex-wrap: wrap;
  }
  .wf-modal-title { margin: 0; font-size: 15px; font-weight: 650; color: #18181b; }
  .wf-modal-sub { font-size: 11.5px; color: #71717a; margin-top: 2px; }
  .wf-modal-body {
    padding: 14px 18px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    flex: 1;
    min-height: 0;
  }
  .wf-section-title {
    margin: 0 0 8px;
    font-size: 12px;
    font-weight: 650;
    color: #52525b;
    letter-spacing: 0.01em;
  }
  .wf-export-toggle {
    background: transparent;
    color: #52525b;
  }
  .wf-export-panel {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 10px;
    background: #fff;
    border: 1px solid #e4e4e7;
    border-radius: 8px;
  }
  .wf-modal-foot {
    flex-shrink: 0;
    max-height: 52vh;
    overflow-y: auto;
    overflow-wrap: anywhere;
    padding: 12px 18px;
    border-top: 1px solid #e4e4e7;
    background: #fafafa;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Preferences */
  .wf-pref-chips {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .wf-pref-chip {
    padding: 4px 10px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 550;
    border: 1px solid #d4d4d8;
    background: #ffffff;
    color: #3f3f46;
    min-height: 28px;
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .wf-pref-chip:hover:not(:disabled) { border-color: #a1a1aa; color: #18181b; }
  .wf-pref-chip:disabled { opacity: 0.48; cursor: not-allowed; }
  .wf-pref-chip[aria-pressed="true"] {
    background: #2563eb;
    border-color: #2563eb;
    color: #ffffff;
  }
  .wf-pref-chip.is-neutral[aria-pressed="true"] {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }

  /* Status & Delivery */
  .wf-status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 8px;
    font-size: 12px;
    flex-wrap: wrap;
  }
  .wf-status-row.is-local {
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    color: #065f46;
  }
  .wf-status-row.is-offline {
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
  }
  .wf-status-row.is-info {
    background: #eff6ff;
    border: 1px solid #bfdbfe;
    color: #1e3a8a;
  }
  .wf-pair-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .wf-md-preview {
    background: #18181b;
    color: #e4e4e7;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    line-height: 1.45;
    padding: 9px 10px;
    border-radius: 8px;
    max-height: 150px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
    margin: 0;
  }
  .wf-banner {
    padding: 8px 10px;
    border-radius: 7px;
    font-size: 12px;
    line-height: 1.45;
  }
  .wf-banner.is-ok {
    background: #ecfdf5;
    border: 1px solid #a7f3d0;
    color: #065f46;
  }
  .wf-banner.is-warn {
    background: #fffbeb;
    border: 1px solid #fde68a;
    color: #92400e;
  }
  .wf-banner.is-error {
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
  }

  .wf-empty {
    padding: 10px 12px;
    text-align: center;
    font-size: 12px;
    color: #71717a;
    border: 1px dashed #e4e4e7;
    border-radius: 8px;
    background: #ffffff;
  }
  .wf-subtle-note {
    font-size: 11.5px;
    color: #71717a;
    line-height: 1.4;
  }
  .wf-row-between {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .wf-row-gap {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  /* Style / Text Tweaks Panel inside Composer */
  .wf-composer-popover.is-tweaks-open {
    width: 392px;
  }
  .wf-tweak-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 8px;
    flex-wrap: wrap;
  }
  .wf-tweak-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border-radius: 6px;
    font-size: 11.5px;
    font-weight: 600;
    border: 1px solid #d4d4d8;
    background: #fafafa;
    color: #18181b;
  }
  .wf-tweak-toggle:hover:not(:disabled) {
    background: #f4f4f5;
    border-color: #a1a1aa;
  }
  .wf-tweak-toggle:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wf-tweak-toggle[aria-expanded="true"] {
    background: #eff6ff;
    border-color: #93c5fd;
    color: #1d4ed8;
  }
  .wf-tweak-disabled-hint {
    font-size: 11px;
    color: #b45309;
    background: #fffbeb;
    border: 1px solid #fde68a;
    border-radius: 6px;
    padding: 4px 8px;
    margin-bottom: 8px;
    line-height: 1.4;
  }
  .wf-tweak-panel {
    border: 1px solid #e4e4e7;
    border-radius: 8px;
    background: #fafafa;
    padding: 8px 10px;
    margin-bottom: 8px;
    max-height: 248px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .wf-tweak-group-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    font-weight: 650;
    color: #3f3f46;
  }
  .wf-tweak-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .wf-tweak-grid.is-2col {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .wf-tweak-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .wf-tweak-field-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    font-size: 10.5px;
    color: #52525b;
  }
  .wf-tweak-field.is-changed .wf-tweak-field-head {
    color: #1d4ed8;
    font-weight: 600;
  }
  .wf-tweak-input,
  .wf-tweak-select {
    width: 100%;
    height: 26px;
    padding: 0 6px;
    border: 1px solid #d4d4d8;
    border-radius: 5px;
    font-size: 11.5px;
    color: #18181b;
    background: #ffffff;
    min-width: 0;
  }
  .wf-tweak-field.is-changed .wf-tweak-input,
  .wf-tweak-field.is-changed .wf-tweak-select {
    border-color: #2563eb;
    background: #eff6ff;
  }
  .wf-tweak-input[aria-invalid="true"] {
    border-color: #dc2626;
    background: #fef2f2;
  }
  .wf-tweak-input:disabled,
  .wf-tweak-select:disabled {
    opacity: 0.55;
    cursor: not-allowed;
    background: #f4f4f5;
  }
  .wf-tweak-color-wrap {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .wf-tweak-color-picker {
    width: 24px;
    height: 24px;
    padding: 1px;
    border: 1px solid #d4d4d8;
    border-radius: 5px;
    background: #ffffff;
    flex-shrink: 0;
    cursor: pointer;
  }
  .wf-tweak-undo {
    width: 18px;
    height: 18px;
    border-radius: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #2563eb;
    background: #eff6ff;
    flex-shrink: 0;
  }
  .wf-tweak-undo:hover { background: #dbeafe; }
  .wf-tweak-switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid #e4e4e7;
    background: #ffffff;
    font-size: 11.5px;
    color: #18181b;
  }
  .wf-tweak-switch-row.is-changed {
    border-color: #2563eb;
    background: #eff6ff;
  }
  .wf-tweak-switch-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    font-weight: 550;
  }

  /* Move Intent Card & SVG Guide Layer */
  .wf-move-svg {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    pointer-events: none;
    z-index: 2147483637;
    overflow: visible;
  }
  .wf-move-card {
    position: fixed;
    width: 348px;
    max-width: calc(100vw - 20px);
    padding: 12px;
    z-index: 2147483646;
    pointer-events: auto;
  }
  .wf-move-rels {
    display: flex;
    gap: 4px;
    background: #f4f4f5;
    padding: 3px;
    border-radius: 8px;
    margin-bottom: 8px;
  }
  .wf-move-rel-btn {
    flex: 1;
    height: 28px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #52525b;
    background: transparent;
    transition: background 120ms ease, color 120ms ease;
  }
  .wf-move-rel-btn:hover { color: #18181b; }
  .wf-move-rel-btn[aria-pressed="true"] {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-move-route {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 8px;
    min-width: 0;
  }
  .wf-move-chip {
    flex: 1;
    min-width: 0;
    padding: 4px 7px;
    border-radius: 6px;
    background: #f4f4f5;
    border: 1px solid #e4e4e7;
    font-size: 11px;
    color: #27272a;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wf-move-arrow {
    color: #2563eb;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
  }

  /* Hidden element in-place rescue placeholder */
  .wf-rescue-box {
    position: fixed;
    border: 1.5px dashed #2563eb;
    background: rgba(37, 99, 235, 0.07);
    border-radius: 6px;
    pointer-events: none;
    z-index: 2147483638;
  }
  .wf-rescue-btn {
    position: fixed;
    z-index: 2147483639;
    pointer-events: auto;
    transform: translate(-50%, -50%);
    background: #eff6ff;
    color: #1d4ed8;
    border: 1.5px dashed #2563eb;
    border-radius: 999px;
    padding: 3px 9px;
    font-size: 11px;
    font-weight: 650;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
    box-shadow: 0 2px 8px rgba(37, 99, 235, 0.16);
  }
  .wf-rescue-btn:hover {
    background: #dbeafe;
  }

  /* Note card diff chips (styleTweaks / textOverride / move) */
  .wf-diff-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    background: #f8fafc;
    border: 1px solid #e2e8f0;
    border-radius: 6px;
    padding: 5px 7px;
    font-size: 11px;
    color: #334155;
  }
  .wf-diff-row {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
    line-height: 1.35;
  }
  .wf-diff-prop {
    font-weight: 600;
    color: #475569;
  }
  .wf-diff-orig {
    color: #64748b;
    text-decoration: line-through;
  }
  .wf-diff-val {
    color: #1d4ed8;
    font-weight: 600;
  }
  .wf-color-swatch {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    border: 1px solid rgba(0, 0, 0, 0.2);
    display: inline-block;
    vertical-align: -1px;
    margin-right: 3px;
  }

  /* Compare Original floating bottom bar (collapsed summary modal) */
  .wf-contrast-bar {
    position: fixed;
    bottom: 68px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483646;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.16);
    border-radius: 999px;
    padding: 6px 10px 6px 14px;
    box-shadow: 0 14px 36px rgba(9, 9, 11, 0.28);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    pointer-events: auto;
    max-width: calc(100vw - 20px);
    white-space: nowrap;
  }
  .wf-contrast-label {
    font-size: 12px;
    font-weight: 600;
    color: #e4e4e7;
  }
  .wf-contrast-btn {
    height: 26px;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    background: rgba(255, 255, 255, 0.14);
    color: #ffffff;
    display: inline-flex;
    align-items: center;
    gap: 4px;
  }
  .wf-contrast-btn:hover { background: rgba(255, 255, 255, 0.24); }
  .wf-contrast-btn.is-primary {
    background: #2563eb;
    color: #ffffff;
  }
  .wf-contrast-btn.is-primary:hover { background: #1d4ed8; }
  .wf-mini-btn[aria-pressed="true"] {
    background: #18181b;
    border-color: #18181b;
    color: #ffffff;
  }

  /* Toast (Bottom Pill above dock) */
  .wf-toast {
    position: fixed;
    bottom: 66px;
    top: auto;
    left: 50%;
    transform: translateX(-50%);
    z-index: 2147483647;
    background: #18181b;
    color: #fafafa;
    border: 1px solid rgba(255, 255, 255, 0.14);
    padding: 7px 14px;
    border-radius: 999px;
    font-size: 12px;
    box-shadow: 0 8px 24px rgba(9, 9, 11, 0.22);
    pointer-events: none;
    max-width: min(420px, calc(100vw - 24px));
    text-align: center;
  }
  .wf-toast.is-below-banner {
    bottom: 66px;
  }

  /* Narrow Screen Safety (390x844 zero horizontal overflow) */
  @media (max-width: 640px) {
    .wf-dock {
      bottom: 10px;
      padding: 3px 4px;
      gap: 1px;
      max-width: calc(100vw - 8px);
      overflow-x: auto;
    }
    .wf-qc-symbol, .wf-qc-toggle-word { display: none; }
    .wf-quick-choices { bottom: 60px; }
    .wf-qc-head { padding: 5px 6px; gap: 2px; }
    .wf-qc-tab { max-width: 100%; }
    .wf-tool-btn .wf-lbl, .wf-cta-extra, .wf-grip { display: none; }
    .wf-cand-btn { padding: 0 5px; height: 26px; font-size: 11px; max-width: 72px; white-space: nowrap; }
    .wf-tool-btn { min-width: 25px; padding: 0 4px; height: 28px; gap: 3px; font-size: 11px; }
    .wf-tool-btn.is-icon-only { width: 25px; padding: 0; }
    .wf-div { margin: 0 1px; }
    .wf-cta { padding: 0 8px; height: 28px; font-size: 11px; gap: 3px; }
    .wf-list-popover { bottom: 58px; width: calc(100vw - 16px); }
    .wf-toast, .wf-toast.is-below-banner { bottom: 54px; }
    .wf-modal-head, .wf-modal-body, .wf-modal-foot { padding: 10px 12px; }
  }
  .wf-toast.is-top { top: 16px; bottom: auto; overflow-wrap: anywhere; }
`;

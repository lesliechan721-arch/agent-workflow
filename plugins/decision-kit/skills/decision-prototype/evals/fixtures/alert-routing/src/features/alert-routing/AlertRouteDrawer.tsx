import { useState } from 'react';
import type { AlertRoute, RouteSettings, RouteState } from './types.js';

const targets = [
  { id: 'on-call', name: '平台值班组' },
  { id: 'support', name: '客户支持组' },
];

export function AlertRouteDrawer({ route, onClose, onSave }: {
  route: AlertRoute;
  onClose: () => void;
  onSave: (route: AlertRoute) => void;
}) {
  const [draft, setDraft] = useState<RouteSettings>(route.settings);
  const [muted, setMuted] = useState(route.state === 'muted');
  const missing = !targets.some(target => target.id === draft.targetId);
  const state: RouteState = missing ? 'broken_target' : muted ? 'muted' : 'active';

  return <aside className="drawer" aria-label="告警路由">
    <button onClick={onClose}>关闭</button>
    <h2>告警路由</h2>
    <form onSubmit={event => {
      event.preventDefault();
      if (!missing) onSave({ settings: draft, state });
    }}>
      <label>监控服务<input required value={draft.serviceKey}
        onChange={e => setDraft({ ...draft, serviceKey: e.target.value })} /></label>
      <label>最低级别<select value={draft.severityFloor}
        onChange={e => setDraft({ ...draft, severityFloor: e.target.value === 'warning' ? 'warning' : 'critical' })}>
        <option value="warning">警告及以上</option>
        <option value="critical">仅严重</option>
      </select></label>
      <label>通知对象<select value={draft.targetId}
        onChange={e => setDraft({ ...draft, targetId: e.target.value })}>
        {missing && <option disabled value={draft.targetId}>{draft.targetId}</option>}
        {targets.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select></label>
      <label>重复提醒间隔（分钟）<input type="number" min="1" required value={draft.repeatMinutes}
        onChange={e => setDraft({ ...draft, repeatMinutes: e.target.valueAsNumber })} /></label>
      <label>未响应多久升级（分钟）<input type="number" min="1" required value={draft.escalateAfterMinutes}
        onChange={e => setDraft({ ...draft, escalateAfterMinutes: e.target.valueAsNumber })} /></label>
      <output>{state}</output>
      <button type="button" disabled={missing} onClick={() => setMuted(!muted)}>{muted ? '恢复' : '静音'}</button>
      <button disabled={missing}>保存</button>
    </form>
  </aside>;
}

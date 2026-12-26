import { useState } from 'react';
import { AlertRouteDrawer } from '../features/alert-routing/AlertRouteDrawer.js';
import type { AlertRoute } from '../features/alert-routing/types.js';
import './workspace.css';

const initialRoute: AlertRoute = {
  settings: {
    serviceKey: '跨境支付订单回调与对账服务',
    severityFloor: 'warning',
    targetId: 'archived-pager',
    repeatMinutes: 10,
    escalateAfterMinutes: 30,
  },
  state: 'broken_target',
};

export function WorkspaceShell() {
  const [panel, setPanel] = useState<'team' | 'route' | null>(null);
  const [route, setRoute] = useState(initialRoute);
  return <>
    <header>北区工作台 <button onClick={() => setPanel('team')}>团队管理</button></header>
    <main>
      <section><h2>计费</h2>本月已用 360 分钟</section>
      <section><h2>团队</h2>平台组 · 12 人</section>
      <section><h2>服务告警</h2>{route.settings.serviceKey}
        <button onClick={() => setPanel('route')}>编辑告警路由</button>
      </section>
    </main>
    {panel === 'team' && <aside className="drawer" aria-label="团队管理">
      <button onClick={() => setPanel(null)}>关闭</button>
      <h2>平台组</h2><p>本周值班人 · 林川</p>
    </aside>}
    {panel === 'route' && <AlertRouteDrawer route={route} onClose={() => setPanel(null)}
      onSave={next => { setRoute(next); setPanel(null); }} />}
  </>;
}

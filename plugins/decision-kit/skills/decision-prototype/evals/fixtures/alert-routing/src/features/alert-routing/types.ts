export type RouteState = 'active' | 'muted' | 'broken_target';

export interface RouteSettings {
  serviceKey: string;
  severityFloor: 'critical' | 'warning';
  targetId: string;
  repeatMinutes: number;
  escalateAfterMinutes: number;
}

export interface AlertRoute {
  settings: RouteSettings;
  state: RouteState;
}

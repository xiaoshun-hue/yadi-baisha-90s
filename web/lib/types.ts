export type OnlineState = 'ble' | 'cloud' | 'offline';

export type AlertKind =
  | 'moved'
  | 'low_battery'
  | 'charge_done'
  | 'offline_timeout'
  | 'geofence_enter'
  | 'geofence_exit'
  | 'unlocked_too_long'
  | 'long_ride'
  | 'overspeed'
  | 'maintenance_due'
  | 'fault_code'
  | 'login_remote';

/** 车辆最新快照，对应 supabase.vehicle_state */
export interface VehicleState {
  vehicle_id: string;
  online_state: OnlineState;
  soc: number | null;
  voltage_mv: number | null;
  current_ma: number | null;
  speed_kmh: number | null;
  odo_km: number | null;
  range_km: number | null;
  battery_temp_c: number | null;
  locked: boolean | null;
  charging: boolean | null;
  last_seen_at: string | null;
  source: 'route_a' | 'gateway' | 'manual' | string;
}

export interface Vehicle {
  id: string;
  name: string;
  model: string;
  sn: string | null;
  capacity_ah: number | null;
  rated_voltage_v: number | null;
}

export interface AlertItem {
  id: number;
  kind: AlertKind;
  level: 'info' | 'warn' | 'critical';
  title: string;
  body: string | null;
  occurred_at: string;
  lat: number | null;
  lon: number | null;
  read_at: string | null;
}

/** 页面一次性拿到的聚合数据 */
export interface DashboardData {
  demo: boolean;
  fetchedAt: string;
  vehicle: Vehicle;
  state: VehicleState;
  series: Array<{ ts: string; soc: number; mv: number }>;
  week: { km: number; rides: number; hours: number; kwh: number; charges: number };
  alerts: AlertItem[];
  stale: boolean;
}

export type ControlAction = 'lock' | 'unlock' | 'find_flash' | 'find_horn' | 'seat';

/** 唯一允许的控制动作白名单——新增动作必须同步改服务端与审计枚举 */
export const CONTROL_WHITELIST: readonly ControlAction[] = [
  'lock',
  'unlock',
  'find_flash',
  'find_horn',
  'seat',
] as const;

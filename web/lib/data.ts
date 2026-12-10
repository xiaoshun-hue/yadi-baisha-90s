import { createClient } from '@supabase/supabase-js';
import type { DashboardData, AlertItem, Vehicle, VehicleState } from './types';
import { demoData } from './demo';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const STALE_MS = 10 * 60 * 1000;

/**
 * 服务端取数（只在 Server Component / Route Handler 里调用）。
 * 单用户自用：用 service_role 直连，绕开 RLS 少写一套登录态。
 * 若将来要多账号，请换成 @supabase/ssr 的 Cookie 会话 + anon key，让 RLS 生效。
 */
export async function loadDashboard(): Promise<DashboardData> {
  if (!url || !serviceKey) return demoData();

  try {
    const db = createClient(url, serviceKey, { auth: { persistSession: false } });

    const { data: vehicles } = await db
      .from('vehicles')
      .select('id,name,model,sn,capacity_ah,rated_voltage_v')
      .order('created_at', { ascending: true })
      .limit(1);

    const vehicle = (vehicles?.[0] as Vehicle | undefined) ?? null;
    if (!vehicle) return demoData();

    const [stateRes, seriesRes, tripsRes, alertsRes, chargeRes] = await Promise.all([
      db.from('vehicle_state').select('*').eq('vehicle_id', vehicle.id).maybeSingle(),
      db
        .from('telemetry')
        .select('ts,soc,voltage_mv')
        .eq('vehicle_id', vehicle.id)
        .gte('ts', new Date(Date.now() - 24 * 3600 * 1000).toISOString())
        .order('ts', { ascending: true }),
      db
        .from('trips')
        .select('distance_km,duration_s')
        .eq('vehicle_id', vehicle.id)
        .gte('started_at', new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()),
      db
        .from('alerts')
        .select('id,kind,level,title,body,occurred_at,lat,lon,read_at')
        .eq('vehicle_id', vehicle.id)
        .order('occurred_at', { ascending: false })
        .limit(5),
      db
        .from('charging_sessions')
        .select('kwh_est,minutes')
        .eq('vehicle_id', vehicle.id)
        .gte('started_at', new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString()),
    ]);

    const state = (stateRes.data as VehicleState | null) ?? null;
    const series = (seriesRes.data ?? []).map((r: any) => ({
      ts: r.ts as string,
      soc: Number(r.soc ?? 0),
      mv: Number(r.voltage_mv ?? 0),
    }));

    const trips = tripsRes.data ?? [];
    const week = {
      km: round(trips.reduce((s: number, t: any) => s + Number(t.distance_km ?? 0), 0), 1),
      rides: trips.length,
      hours: round(trips.reduce((s: number, t: any) => s + Number(t.duration_s ?? 0), 0) / 3600, 1),
      kwh: round(
        (chargeRes.data ?? []).reduce((s: number, c: any) => s + Number(c.kwh_est ?? 0), 0),
        2,
      ),
      charges: (chargeRes.data ?? []).length,
    };

    const lastSeen = state?.last_seen_at ? Date.parse(state.last_seen_at) : 0;
    const stale = !lastSeen || Date.now() - lastSeen > STALE_MS;

    return {
      demo: false,
      fetchedAt: new Date().toISOString(),
      stale,
      vehicle,
      state:
        state ??
        ({
          vehicle_id: vehicle.id,
          online_state: 'offline',
          soc: null,
          voltage_mv: null,
          current_ma: null,
          speed_kmh: null,
          odo_km: null,
          range_km: null,
          battery_temp_c: null,
          locked: null,
          charging: null,
          last_seen_at: null,
          source: 'manual',
        } satisfies VehicleState),
      series,
      week,
      alerts: (alertsRes.data ?? []) as AlertItem[],
    };
  } catch {
    // 任何取数异常都回落到演示数据，页面不白屏
    return demoData();
  }
}

function round(n: number, d = 1) {
  const p = 10 ** d;
  return Math.round(n * p) / p;
}

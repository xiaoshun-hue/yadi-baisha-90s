import type { DashboardData } from './types';

const now = new Date();

/** 24 小时电量曲线：夜里慢降，下午充电 */
function makeSeries() {
  const out: Array<{ ts: string; soc: number; mv: number }> = [];
  let soc = 88;
  for (let i = 47; i >= 0; i--) {
    const t = new Date(now.getTime() - i * 30 * 60 * 1000);
    const h = t.getHours();
    if (h >= 13 && h <= 15) soc = Math.min(92, soc + 1.9);
    else soc = Math.max(60, soc - 0.28);
    out.push({
      ts: t.toISOString(),
      soc: Math.round(soc),
      mv: Math.round(46500 + soc * 74),
    });
  }
  return out;
}

/** 未配置 Supabase 时的演示数据：结构与真实接口完全一致 */
export function demoData(): DashboardData {
  const series = makeSeries();
  const last = series[series.length - 1];
  return {
    demo: true,
    fetchedAt: now.toISOString(),
    stale: false,
    vehicle: {
      id: 'demo-vehicle',
      name: '白鲨 90S',
      model: '雅迪 一代白鲨 90S',
      sn: 'D3F82',
      capacity_ah: 24,
      rated_voltage_v: 48,
    },
    state: {
      vehicle_id: 'demo-vehicle',
      online_state: 'cloud',
      soc: 78,
      voltage_mv: 52310,
      current_ma: -1200,
      speed_kmh: 0,
      odo_km: 1203.4,
      range_km: 46,
      battery_temp_c: 26.1,
      locked: true,
      charging: false,
      last_seen_at: last.ts,
      source: 'gateway',
    },
    series,
    week: { km: 21.4, rides: 7, hours: 2.1, kwh: 0.46, charges: 3 },
    alerts: [
      {
        id: 1,
        kind: 'moved',
        level: 'critical',
        title: '异动告警',
        body: '上锁状态下位置偏移 38 m · 麻园路',
        occurred_at: new Date(now.getTime() - 12 * 60 * 1000).toISOString(),
        lat: 27.2986,
        lon: 105.2851,
        read_at: null,
      },
      {
        id: 2,
        kind: 'low_battery',
        level: 'warn',
        title: '低电量提醒',
        body: '电量 18%，剩余约 11 km',
        occurred_at: new Date(now.getTime() - 5 * 3600 * 1000).toISOString(),
        lat: null,
        lon: null,
        read_at: null,
      },
      {
        id: 3,
        kind: 'charge_done',
        level: 'info',
        title: '充电完成',
        body: '充电 3.2 h · 0.72 kWh · 自动统计',
        occurred_at: new Date(now.getTime() - 16 * 3600 * 1000).toISOString(),
        lat: null,
        lon: null,
        read_at: new Date().toISOString(),
      },
    ],
  };
}

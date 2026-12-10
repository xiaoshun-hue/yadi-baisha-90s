import { NextResponse } from 'next/server';
import { loadDashboard } from '@/lib/data';

/**
 * 最新车辆状态（供手机端 PWA 轮询 / 未来小程序复用）。
 * 与首页共用同一份取数逻辑，保证「网页看板」和「接口」永远不是一个数。
 */
export const dynamic = 'force-dynamic';

export async function GET() {
  const d = await loadDashboard();
  return NextResponse.json(
    {
      demo: d.demo,
      stale: d.stale,
      fetchedAt: d.fetchedAt,
      vehicle: { id: d.vehicle.id, name: d.vehicle.name, model: d.vehicle.model },
      state: d.state,
      week: d.week,
      unread: d.alerts.filter((a) => !a.read_at).length,
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

import { NextResponse } from 'next/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { CONTROL_WHITELIST, type ControlAction } from '@/lib/types';

/**
 * 控制类接口：只允许原厂已开放的动作。
 * 这里做四件事：鉴权 → 白名单 → 归属校验 → 写审计，然后才转给上游。
 * 上游调用未配置时返回 501，绝不假装成功。
 */

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

function bad(code: string, message: string, status = 400) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export async function POST(req: Request) {
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return bad('backend_not_configured', '服务端未配置 Supabase，控制类接口不可用', 503);
  }

  const auth = req.headers.get('authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return bad('auth_required', '请先登录', 401);

  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  // 1) 鉴权：用 anon+用户 token 校验身份，避免自己解 JWT
  const { data: userRes, error: userErr } = await db.auth.getUser(token);
  if (userErr || !userRes.user) return bad('auth_required', '登录已过期，请重新登录', 401);
  const userId = userRes.user.id;

  // 2) 入参
  let body: { vehicle?: string; action?: string };
  try {
    body = await req.json();
  } catch {
    return bad('bad_request', '请求体不是合法 JSON');
  }
  const vehicleId = body.vehicle;
  const action = body.action as ControlAction | undefined;

  if (!vehicleId || !action) return bad('bad_request', '缺少 vehicle 或 action');

  // 3) 白名单：不在名单内的动作，代码里没有对应实现
  if (!CONTROL_WHITELIST.includes(action)) {
    await audit(db, { userId, vehicleId, action: 'remote_lock', result: 'denied', meta: { reason: 'unsupported_action', action } });
    return bad('control_unsupported', `原厂未开放该动作：${action}`);
  }

  // 4) 归属：必须是本人车辆
  const { data: vehicle } = await db
    .from('vehicles')
    .select('id,owner_id')
    .eq('id', vehicleId)
    .maybeSingle();
  if (!vehicle || vehicle.owner_id !== userId) {
    return bad('forbidden_vehicle', '无权操作该车辆', 403);
  }

  // 5) 在线校验：离线下发等于发一条没人收的指令
  const { data: state } = await db
    .from('vehicle_state')
    .select('online_state,last_seen_at')
    .eq('vehicle_id', vehicleId)
    .maybeSingle();
  if (!state || state.online_state === 'offline') {
    await audit(db, { userId, vehicleId, action: auditAction(action), result: 'failed', meta: { reason: 'vehicle_offline' } });
    return bad('vehicle_offline', '车辆离线，无法下发控制指令', 409);
  }

  // 6) 转发上游（路线 A：原厂开放接口；路线 B：网关只读，不做控制）
  //    TODO: 在这里接入你自己的合法上游实现；在此之前一律返回未配置，避免“假成功”。
  // const upstream = await upstreamCall(action, vehicleId);

  await audit(db, { userId, vehicleId, action: auditAction(action), result: 'failed', meta: { reason: 'upstream_not_configured' } });
  return NextResponse.json(
    { error: { code: 'upstream_not_configured', message: '上游控制通道尚未接入（需你在自己的环境里配置原厂开放接口）' } },
    { status: 501 },
  );
}

function auditAction(a: ControlAction) {
  switch (a) {
    case 'lock': return 'remote_lock';
    case 'unlock': return 'remote_unlock';
    case 'find_flash': return 'find_flash';
    case 'find_horn': return 'find_horn';
    case 'seat': return 'seat_unlock';
    default: return 'remote_lock';
  }
}

async function audit(
  db: SupabaseClient<any, 'public', any>,
  args: { userId: string; vehicleId: string; action: string; result: 'ok' | 'denied' | 'failed'; meta?: Record<string, unknown> },
) {
  // 审计失败不能影响主流程，但必须留痕到日志方便排查
  const { error } = await db.from('audit_logs').insert({
    user_id: args.userId,
    vehicle_id: args.vehicleId,
    action: args.action,
    result: args.result,
    meta: args.meta ?? {},
  });
  if (error) console.error('[audit] insert failed', error.message);
}

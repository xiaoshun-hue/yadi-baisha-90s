import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

/** 是否已配置后端；未配置时页面自动进入演示模式 */
export const hasBackend = Boolean(url && anon);

/**
 * 浏览器/服务端通用客户端（anon key + 用户 JWT，受 RLS 约束）。
 * 注意：不要在这里用 service_role，服务端专用逻辑放 lib/server.ts 或 Edge Function。
 */
export function supabaseClient(): SupabaseClient {
  if (!url || !anon) {
    throw new Error('缺少 NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY');
  }
  return createClient(url, anon, {
    auth: { persistSession: true, autoRefreshToken: true },
    global: { headers: { 'x-application-name': 'baisha-90s-dashboard' } },
  });
}

/**
 * 带用户 JWT 的客户端：服务端组件里用 Cookie 里的 access_token 构造，
 * 这样 RLS 才能识别 auth.uid()。
 */
export function supabaseWithToken(accessToken: string): SupabaseClient {
  if (!url || !anon) {
    throw new Error('缺少 Supabase 环境变量');
  }
  return createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false },
  });
}

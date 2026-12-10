-- 老库升级：给已经建过表的项目补一张 token 缓存表（新库直接跑 schema.sql 即可，已包含）
-- 只给 service_role 用：开 RLS 但不建任何策略，前端(anon/authenticated)完全读不到。
create table if not exists public.sync_state (
  key text primary key,
  value text,
  updated_at timestamptz not null default now()
);
alter table public.sync_state enable row level security;
comment on table public.sync_state is '同步器内部状态（雅迪 token 缓存等），仅 service_role 可读写';

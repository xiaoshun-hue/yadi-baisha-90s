-- ============================================================
-- 白鲨 90S · 车主软件增强  数据库初始化
-- 目标：Supabase Postgres 15（免费版可跑）
-- 用法：Supabase 控制台 → SQL Editor → 整段粘贴 → Run
-- 说明：只建「车主侧」数据，不触碰车辆任何控制固件/参数
-- ============================================================

create extension if not exists pgcrypto;

-- pg_cron 若未开启，脚本不中断；可在 Dashboard → Database → Extensions 里手动开启后重跑第 12 节
do $$ begin
  create extension if not exists pg_cron;
exception when others then
  raise notice 'pg_cron 未启用，第 12 节定时任务将跳过';
end $$;

-- ---------- 私有 schema：密钥/凭据，不暴露给 PostgREST ----------
create schema if not exists private;
revoke all on schema private from anon, authenticated;

create table if not exists private.device_secrets (
  id          uuid primary key default gen_random_uuid(),
  vehicle_id  uuid,
  kind        text not null check (kind in ('push','gateway','traj_key','upstream')),
  name        text,
  secret      text not null,           -- 加密存储由 Supabase 磁盘/表空间加密兜底
  enc_v       int  default 1,          -- 轨迹加密密钥版本
  created_at  timestamptz default now(),
  rotated_at  timestamptz
);

-- ---------- 枚举 ----------
do $$ begin
  create type online_state_t as enum ('ble','cloud','offline');
exception when duplicate_object then null; end $$;

do $$ begin
  create type alert_kind_t as enum (
    'moved','low_battery','charge_done','offline_timeout','geofence_enter','geofence_exit',
    'unlocked_too_long','long_ride','overspeed','maintenance_due','fault_code','login_remote');
exception when duplicate_object then null; end $$;

do $$ begin
  create type action_t as enum (
    'remote_lock','remote_unlock','find_flash','find_horn','seat_unlock',
    'share_create','share_revoke','login','settings_change','gateway_rotate');
exception when duplicate_object then null; end $$;

-- ============================================================
-- 1. 账号
-- ============================================================
create table if not exists public.profiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  email         text,
  nickname      text,
  role          text not null default 'owner' check (role in ('owner','viewer')),
  tz            text default 'Asia/Shanghai',
  last_login_at timestamptz,
  created_at    timestamptz default now()
);

create table if not exists public.login_logs (
  id         bigserial primary key,
  user_id    uuid references auth.users(id) on delete cascade,
  email      text,
  success    boolean not null,
  ip_hash    text,
  city       text,
  ua         text,
  method     text default 'password',
  created_at timestamptz default now()
);
create index if not exists idx_login_logs_user on public.login_logs(user_id, created_at desc);

-- 新用户自动建档
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, nickname)
  values (new.id, new.email, split_part(coalesce(new.email,''), '@', 1))
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists trg_new_user on auth.users;
create trigger trg_new_user after insert on auth.users
  for each row execute function public.handle_new_user();

-- ============================================================
-- 2. 车辆
-- ============================================================
create table if not exists public.vehicles (
  id             uuid primary key default gen_random_uuid(),
  owner_id       uuid not null references auth.users(id) on delete cascade,
  name           text not null default '白鲨 90S',
  model          text not null default '雅迪 一代白鲨 90S',
  sn             text unique,                  -- 车架/整车序列号后 6 位即可
  bluetooth_id   text,
  battery_type   text default 'lead-acid',
  capacity_ah    numeric(5,1),
  rated_voltage_v int,
  purchased_at   date,
  created_at     timestamptz default now(),
  updated_at     timestamptz default now()
);
create index if not exists idx_vehicles_owner on public.vehicles(owner_id);

create table if not exists public.vehicle_state (
  vehicle_id      uuid primary key references public.vehicles(id) on delete cascade,
  online_state    online_state_t not null default 'offline',
  soc             smallint check (soc between 0 and 100),
  voltage_mv      int,
  current_ma      int,
  speed_kmh       numeric(4,1) default 0,
  odo_km          numeric(10,1),
  range_km        numeric(5,1),
  battery_temp_c  numeric(4,1),
  locked          boolean,
  charging        boolean default false,
  last_seen_at    timestamptz,
  source          text default 'route_a',       -- route_a | gateway | manual
  raw             jsonb,
  updated_at      timestamptz default now()
);

create table if not exists public.telemetry (
  id          bigserial primary key,
  vehicle_id  uuid not null references public.vehicles(id) on delete cascade,
  ts          timestamptz not null,
  soc         smallint,
  voltage_mv  int,
  current_ma  int,
  speed_kmh   numeric(4,1),
  odo_km      numeric(10,1),
  temp_c      numeric(4,1),
  locked      boolean,
  charging    boolean,
  source      text default 'route_a',
  raw         jsonb
);
create index if not exists idx_telemetry_v_ts on public.telemetry(vehicle_id, ts desc);

create table if not exists public.gateway_devices (
  id             uuid primary key default gen_random_uuid(),
  vehicle_id     uuid not null references public.vehicles(id) on delete cascade,
  name           text default 'ESP32-C3 网关',
  token_hash     text not null,                 -- sha256(token)，明文只在设备端
  fw_ver         text,
  last_report_at timestamptz,
  created_at     timestamptz default now(),
  revoked_at     timestamptz
);

-- ============================================================
-- 3. 行程与轨迹
-- ============================================================
create table if not exists public.trips (
  id          uuid primary key default gen_random_uuid(),
  vehicle_id  uuid not null references public.vehicles(id) on delete cascade,
  started_at  timestamptz not null,
  ended_at    timestamptz,
  distance_km numeric(7,2) default 0,
  duration_s  int default 0,
  avg_speed   numeric(4,1),
  max_speed   numeric(4,1),
  energy_wh   numeric(7,1),
  soc_start   smallint,
  soc_end     smallint,
  start_label text,
  end_label   text,
  created_at  timestamptz default now()
);
create index if not exists idx_trips_v_time on public.trips(vehicle_id, started_at desc);

-- 轨迹点：仅存密文，明文不落库
create table if not exists public.trip_points (
  trip_id uuid not null references public.trips(id) on delete cascade,
  seq     int  not null,
  ts      timestamptz not null,
  enc     bytea not null,
  enc_v   int default 1,
  primary key (trip_id, seq)
);

-- ============================================================
-- 4. 围栏与告警
-- ============================================================
create table if not exists public.geofences (
  id           uuid primary key default gen_random_uuid(),
  vehicle_id   uuid not null references public.vehicles(id) on delete cascade,
  name         text not null default '家',
  center_lat   double precision not null,
  center_lon   double precision not null,
  radius_m     int not null default 200,
  enter_alert  boolean default false,
  exit_alert   boolean default true,
  enabled      boolean default true,
  created_at   timestamptz default now()
);

create table if not exists public.geofence_events (
  id          bigserial primary key,
  fence_id    uuid references public.geofences(id) on delete cascade,
  vehicle_id  uuid references public.vehicles(id) on delete cascade,
  kind        text not null check (kind in ('enter','exit')),
  lat         double precision,
  lon         double precision,
  occurred_at timestamptz not null default now()
);
create index if not exists idx_fence_events_v on public.geofence_events(vehicle_id, occurred_at desc);

create table if not exists public.alerts (
  id          bigserial primary key,
  vehicle_id  uuid not null references public.vehicles(id) on delete cascade,
  kind        alert_kind_t not null,
  level       text not null default 'info' check (level in ('info','warn','critical')),
  title       text not null,
  body        text,
  lat         double precision,
  lon         double precision,
  occurred_at timestamptz not null default now(),
  payload     jsonb,
  read_at     timestamptz
);
create index if not exists idx_alerts_v_time on public.alerts(vehicle_id, occurred_at desc);

create table if not exists public.alert_prefs (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  kind        alert_kind_t not null,
  enabled     boolean not null default true,
  channels    text[] default array['bark']::text[],
  threshold   jsonb,                     -- {"soc":20} / {"minutes":30} / {"kmh":25}
  quiet_from  time,
  quiet_to    time,
  updated_at  timestamptz default now(),
  unique (user_id, kind)
);

create table if not exists public.push_channels (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  kind       text not null check (kind in ('bark','pushplus','wecom','webhook','ntfy')),
  label      text,
  endpoint   text,                       -- 不含 key；key 存 private.device_secrets
  secret_ref uuid,                       -- 指向 private.device_secrets.id
  enabled    boolean default true,
  created_at timestamptz default now()
);

create table if not exists public.notification_queue (
  id           bigserial primary key,
  user_id      uuid references auth.users(id) on delete cascade,
  channel_id   uuid references public.push_channels(id) on delete cascade,
  alert_id     bigint references public.alerts(id) on delete set null,
  kind         alert_kind_t,
  title        text,
  body         text,
  merged_count int default 1,
  scheduled_at timestamptz default (now() + interval '30 seconds'),
  sent_at      timestamptz,
  status       text not null default 'pending' check (status in ('pending','sent','failed','skipped')),
  attempts     int default 0,
  error        text
);
create index if not exists idx_queue_pending on public.notification_queue(status, scheduled_at);

-- 告警落库后自动入队（按该用户 alert_prefs 展开渠道）
create or replace function public.enqueue_alert_notification()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_owner uuid;
  pref record;
  ch   record;
begin
  select owner_id into v_owner from public.vehicles where id = new.vehicle_id;
  if v_owner is null then return new; end if;

  select * into pref from public.alert_prefs where user_id = v_owner and kind = new.kind;
  if found and pref.enabled is false then return new; end if;

  for ch in
    select id from public.push_channels
    where user_id = v_owner and enabled
      and kind = any (coalesce(pref.channels, array['bark']::text[]))
  loop
    insert into public.notification_queue (user_id, channel_id, alert_id, kind, title, body)
    values (v_owner, ch.id, new.id, new.kind, new.title, new.body);
  end loop;
  return new;
end $$;

drop trigger if exists trg_alert_enqueue on public.alerts;
create trigger trg_alert_enqueue after insert on public.alerts
  for each row execute function public.enqueue_alert_notification();

-- ============================================================
-- 5. 安全：审计与分享
-- ============================================================
create table if not exists public.audit_logs (
  id         bigserial primary key,
  user_id    uuid references auth.users(id),
  vehicle_id uuid references public.vehicles(id) on delete set null,
  action     action_t not null,
  result     text default 'ok' check (result in ('ok','denied','failed')),
  ip_hash    text,
  meta       jsonb,
  created_at timestamptz default now()
);
create index if not exists idx_audit_v on public.audit_logs(vehicle_id, created_at desc);

create table if not exists public.share_grants (
  id             uuid primary key default gen_random_uuid(),
  vehicle_id     uuid not null references public.vehicles(id) on delete cascade,
  granted_by     uuid not null references auth.users(id) on delete cascade,
  grantee_email  text not null,
  scopes         text[] not null default array['view_state']::text[],
  expires_at     timestamptz not null default (now() + interval '1 day'),
  revoked_at     timestamptz,
  created_at     timestamptz default now()
);
create index if not exists idx_share_vehicle on public.share_grants(vehicle_id, expires_at);

-- ============================================================
-- 6. 维护与故障
-- ============================================================
create table if not exists public.maintenance_plans (
  id            uuid primary key default gen_random_uuid(),
  vehicle_id    uuid not null references public.vehicles(id) on delete cascade,
  item          text not null,                  -- 刹车 / 轮胎 / 电池检查
  interval_km   int,
  interval_days int,
  last_done_km  numeric(10,1),
  last_done_at  date,
  enabled       boolean default true
);

create table if not exists public.maintenance_logs (
  id         bigserial primary key,
  vehicle_id uuid not null references public.vehicles(id) on delete cascade,
  item       text not null,
  done_at    date not null default current_date,
  odo_km     numeric(10,1),
  cost       numeric(8,2),
  note       text
);

create table if not exists public.fault_codes (
  code     text primary key,
  title    text not null,
  meaning  text not null,
  advice   text,
  severity text default 'warn' check (severity in ('info','warn','critical'))
);

create table if not exists public.fault_events (
  id          bigserial primary key,
  vehicle_id  uuid not null references public.vehicles(id) on delete cascade,
  code        text references public.fault_codes(code),
  raw_code    text,
  occurred_at timestamptz default now(),
  cleared_at  timestamptz
);

-- ============================================================
-- 7. 充电
-- ============================================================
create table if not exists public.charging_sessions (
  id         uuid primary key default gen_random_uuid(),
  vehicle_id uuid not null references public.vehicles(id) on delete cascade,
  started_at timestamptz not null,
  ended_at   timestamptz,
  soc_start  smallint,
  soc_end    smallint,
  minutes    int,
  kwh_est    numeric(5,2),               -- 估算：容量×ΔSOC/0.85
  price_est  numeric(6,2),
  source     text default 'auto'
);
create index if not exists idx_charge_v on public.charging_sessions(vehicle_id, started_at desc);

-- ============================================================
-- 8. 设置与心跳
-- ============================================================
create table if not exists public.app_settings (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  theme       jsonb default '{"mode":"dark","accent":"#4ade80"}'::jsonb,
  layout      jsonb default '{"cards":["soc","range","lock","map","week"]}'::jsonb,
  cache_ttl_s int default 600,
  units       text default 'metric',
  updated_at  timestamptz default now()
);

create table if not exists public.heartbeat (
  id         bigserial primary key,
  note       text default 'keepalive',
  created_at timestamptz default now()
);

-- ============================================================
-- 9. updated_at 触发器
-- ============================================================
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

do $$
declare t text;
begin
  foreach t in array array['vehicles','vehicle_state','alert_prefs','app_settings']
  loop
    execute format('drop trigger if exists trg_%s_updated on public.%I', t, t);
    execute format('create trigger trg_%s_updated before update on public.%I
                    for each row execute function public.set_updated_at()', t, t);
  end loop;
end $$;

-- ============================================================
-- 10. 汇总视图
-- ============================================================
create or replace view public.daily_stats as
select
  t.vehicle_id,
  (t.ts at time zone 'Asia/Shanghai')::date as day,
  round(min(t.soc))                          as soc_min,
  round(max(t.soc))                          as soc_max,
  round(avg(t.soc))                          as soc_avg,
  max(t.odo_km) - min(t.odo_km)              as km_day,
  round(avg(t.voltage_mv))                   as mv_avg,
  count(*)                                   as samples
from public.telemetry t
group by 1, 2;

-- ============================================================
-- 11. RLS
-- ============================================================
do $$
declare t text;
begin
  foreach t in array array[
    'profiles','login_logs','vehicles','vehicle_state','telemetry','gateway_devices',
    'trips','trip_points','geofences','geofence_events','alerts','alert_prefs',
    'push_channels','notification_queue','audit_logs','share_grants',
    'maintenance_plans','maintenance_logs','fault_codes','fault_events',
    'charging_sessions','app_settings']
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- profiles：本人可读写
drop policy if exists p_profiles_self on public.profiles;
create policy p_profiles_self on public.profiles
  for all using (id = auth.uid()) with check (id = auth.uid());

-- login_logs：本人可读；插入由函数/服务端完成
drop policy if exists p_login_read on public.login_logs;
create policy p_login_read on public.login_logs
  for select using (user_id = auth.uid());

-- vehicles
drop policy if exists p_vehicles_owner on public.vehicles;
create policy p_vehicles_owner on public.vehicles
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

-- 通用：按 vehicle 归属校验（子表统一用这个函数）
create or replace function public.is_my_vehicle(v uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.vehicles where id = v and owner_id = auth.uid());
$$;

create or replace function public.can_view_vehicle(v uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_my_vehicle(v)
      or exists (
        select 1 from public.share_grants g
        join public.vehicles veh on veh.id = g.vehicle_id
        where g.vehicle_id = v
          and g.grantee_email = coalesce(auth.jwt() ->> 'email','')
          and g.revoked_at is null
          and g.expires_at > now()
          and 'view_state' = any (g.scopes)
      );
$$;

do $$
declare t text;
begin
  foreach t in array array[
    'vehicle_state','telemetry','gateway_devices','trips',
    'geofences','geofence_events','alerts','maintenance_plans','maintenance_logs',
    'fault_events','charging_sessions']
  loop
    execute format($f$drop policy if exists p_%1$s_rw on public.%1$I$f$, t);
    execute format($f$create policy p_%1$s_rw on public.%1$I for all
      using (public.is_my_vehicle(vehicle_id))
      with check (public.is_my_vehicle(vehicle_id))$f$, t);
    execute format($f$drop policy if exists p_%1$s_share on public.%1$I$f$, t);
    execute format($f$create policy p_%1$s_share on public.%1$I for select
      using (public.can_view_vehicle(vehicle_id))$f$, t);
  end loop;
end $$;

-- trip_points 没有 vehicle_id，按 trip 归属单独写策略
drop policy if exists p_trip_points_rw on public.trip_points;
create policy p_trip_points_rw on public.trip_points for all
  using (exists (select 1 from public.trips t where t.id = trip_id and public.is_my_vehicle(t.vehicle_id)))
  with check (exists (select 1 from public.trips t where t.id = trip_id and public.is_my_vehicle(t.vehicle_id)));

drop policy if exists p_trip_points_share on public.trip_points;
create policy p_trip_points_share on public.trip_points for select
  using (exists (select 1 from public.trips t where t.id = trip_id and public.can_view_vehicle(t.vehicle_id)));

-- 按 user_id 归属的表
do $$
declare t text;
begin
  foreach t in array array['alert_prefs','push_channels','notification_queue','app_settings']
  loop
    execute format($f$drop policy if exists p_%1$s_self on public.%1$I$f$, t);
    execute format($f$create policy p_%1$s_self on public.%1$I for all
      using (user_id = auth.uid()) with check (user_id = auth.uid())$f$, t);
  end loop;
end $$;

-- audit_logs：只增、可读，不可改不可删
drop policy if exists p_audit_insert on public.audit_logs;
create policy p_audit_insert on public.audit_logs
  for insert with check (user_id = auth.uid() and public.is_my_vehicle(vehicle_id));

drop policy if exists p_audit_read on public.audit_logs;
create policy p_audit_read on public.audit_logs
  for select using (user_id = auth.uid() or public.is_my_vehicle(vehicle_id));

-- share_grants：车主管，被授权人可读自己那条
drop policy if exists p_share_owner on public.share_grants;
create policy p_share_owner on public.share_grants
  for all using (public.is_my_vehicle(vehicle_id)) with check (public.is_my_vehicle(vehicle_id));

drop policy if exists p_share_grantee on public.share_grants;
create policy p_share_grantee on public.share_grants
  for select using (grantee_email = coalesce(auth.jwt() ->> 'email',''));

-- fault_codes：公共字典只读
drop policy if exists p_fault_codes_read on public.fault_codes;
create policy p_fault_codes_read on public.fault_codes
  for select to authenticated using (true);

-- heartbeat 不开放给前端
alter table public.heartbeat enable row level security;

-- ============================================================
-- 12. 定时任务
-- ============================================================
-- 保留策略：明细 90 天、告警 180 天
do $$ begin
  perform cron.unschedule('baisha_retention');
exception when others then null; end $$;

do $$ begin
  perform cron.schedule('baisha_retention', '10 3 * * *', $job$
    delete from public.telemetry where ts < now() - interval '90 days';
    delete from public.alerts    where occurred_at < now() - interval '180 days';
    delete from public.notification_queue where status <> 'pending' and scheduled_at < now() - interval '30 days';
  $job$);
exception when others then
  raise notice 'baisha_retention 创建失败：请确认 pg_cron 已开启';
end $$;

-- 心跳：规避 Supabase 免费版 7 天无活动暂停
do $$ begin
  perform cron.unschedule('baisha_heartbeat');
exception when others then null; end $$;

do $$ begin
  perform cron.schedule('baisha_heartbeat', '7 * * * *', $job$
    insert into public.heartbeat (note) values ('alive');
    delete from public.heartbeat where created_at < now() - interval '7 days';
  $job$);
exception when others then
  raise notice 'baisha_heartbeat 创建失败：请确认 pg_cron 已开启';
end $$;

-- 离线判定：超过 10 分钟未上报则标记 offline（三态一致性）
do $$ begin
  perform cron.unschedule('baisha_offline_mark');
exception when others then null; end $$;

do $$ begin
  perform cron.schedule('baisha_offline_mark', '*/5 * * * *', $job$
    update public.vehicle_state
       set online_state = 'offline', updated_at = now()
     where last_seen_at < now() - interval '10 minutes'
       and online_state <> 'offline';
  $job$);
exception when others then
  raise notice 'baisha_offline_mark 创建失败：请确认 pg_cron 已开启';
end $$;

-- ============================================================
-- 13. 故障码字典（示例，按原车手册校订后再补充）
-- ============================================================
insert into public.fault_codes (code, title, meaning, advice, severity) values
 ('E01','控制器通讯异常','控制器与仪表之间通信中断，常见于线束接触不良','检查仪表与控制器插头是否松动，仍报码请联系售后','critical'),
 ('E02','电机霍尔故障','电机内部霍尔元件信号异常，可能伴随起步抖动','避免继续载重骑行，尽快到售后检测电机','critical'),
 ('E03','转把异常','转把信号超出正常范围，车辆可能限制输出','检查转把回位是否顺畅、线束是否进水','warn'),
 ('E04','刹把断电开关异常','刹车断电开关常闭，可能导致无法正常加速','检查刹把回弹与断电开关','warn'),
 ('E05','电池欠压保护','电池电压低于保护阈值，输出被限制','先充电；频繁出现说明电池老化或单节落后','warn'),
 ('E06','充电器通讯异常','充电器与 BMS 通讯中断','检查充电器插头、确认使用原厂充电器','warn'),
 ('E07','过温保护','控制器或电池温度过高，输出受限','停放在阴凉处冷却后再骑行','warn'),
 ('E08','防盗模块异常','震动传感器或防盗模块自检失败','异动告警可能失效，尽快检修','critical')
on conflict (code) do nothing;

-- ============================================================
-- 14. 默认告警偏好（新用户首次登录后在应用中初始化亦可）
-- ============================================================
-- 示例：insert into public.alert_prefs (user_id, kind, enabled, channels, threshold)
--       values ('<你的 uuid>', 'unlocked_too_long', true, array['bark'], '{"minutes":10}');

-- ============================================================
-- 完
-- ============================================================

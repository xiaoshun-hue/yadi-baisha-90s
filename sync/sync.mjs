#!/usr/bin/env node
/**
 * 雅迪智行 → Supabase 同步器（路线 A：用你自己的账号拉你自己车的数据）
 *
 * 设计原则：
 *   1. 只读取，不下发任何控制命令；
 *   2. 接口地址、字段路径全部写在 config.json 里，接口改版只改配置不改代码；
 *   3. 默认 --dry 先把你账号返回的原始 JSON 打印出来，确认字段对上了再写库。
 *
 * 用法：
 *   node sync.mjs --dry            只登录 + 调接口 + 打印原始 JSON，不写库
 *   node sync.mjs                  正式同步一次（写 vehicle_state / telemetry / trips / alerts）
 *   node sync.mjs --loop 300       本地常驻，每 300 秒跑一次
 *
 * 环境变量（GitHub Actions 里配 Secrets，不要写进仓库）：
 *   YADEA_PHONE / YADEA_PASSWORD   雅迪智行账号
 *   YADEA_TOKEN                    （可选）已抓到的长期 token，配了就不走登录
 *   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY
 *   BARK_KEY                       （可选）Bark 推送 key
 */

import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry');
const loopIdx = argv.indexOf('--loop');
const LOOP = loopIdx >= 0 ? Number(argv[loopIdx + 1] || 300) : 0;

const CONFIG_PATH = process.env.SYNC_CONFIG || path.join(process.cwd(), 'sync', 'config.json');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`找不到配置：${CONFIG_PATH}\n先复制 sync/config.example.json 成 sync/config.json 再改。`);
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

/* ---------- 小工具 ---------- */
const env = k => process.env[k] || '';
const get = (obj, p) => {
  if (!p) return undefined;
  return String(p).split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
};
const tpl = (s, vars) =>
  String(s).replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
const num = v => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ---------- 字段抽取：支持 "a.b.c" 或 { path, scale } ---------- */
function pick(obj, spec) {
  if (spec == null) return null;
  if (typeof spec === 'string') return get(obj, spec);
  const v = get(obj, spec.path);
  if (spec.scale != null) {
    const n = num(v);
    return n === null ? null : n * Number(spec.scale);
  }
  return v;
}
function pickBool(obj, spec) {
  const v = pick(obj, spec);
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v === 1;
  return ['1', 'true', 'locked', 'yes', 'on'].includes(String(v).toLowerCase());
}

/* ---------- 智行接口调用 ---------- */
async function call(spec, vars) {
  const url = tpl(spec.url, vars);
  const headers = {};
  for (const [k, v] of Object.entries(spec.headers || {})) headers[k] = tpl(v, vars);
  const init = { method: spec.method || 'GET', headers };
  if (spec.body) {
    headers['content-type'] = headers['content-type'] || 'application/json';
    init.body = JSON.stringify(
      typeof spec.body === 'string' ? JSON.parse(tpl(spec.body, vars)) : JSON.parse(tpl(JSON.stringify(spec.body), vars))
    );
  }
  const res = await fetch(url, init);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  if (!res.ok) {
    throw new Error(`${spec.name || 'call'} ${res.status} ${text.slice(0, 200)}`);
  }
  return json;
}

async function login() {
  const tokenEnv = env('YADEA_TOKEN');
  if (tokenEnv) {
    log('使用环境变量里的 YADEA_TOKEN');
    return { TOKEN: tokenEnv, PHONE: env('YADEA_PHONE'), PASSWORD: '' };
  }
  const vars = { PHONE: env('YADEA_PHONE'), PASSWORD: env('YADEA_PASSWORD'), TOKEN: '' };
  if (!vars.PHONE || !vars.PASSWORD) throw new Error('缺少 YADEA_PHONE / YADEA_PASSWORD');
  const j = await call({ ...cfg.yadea.login, name: 'login' }, vars);
  const token = get(j, cfg.yadea.login.tokenPath || 'data.token');
  if (!token) throw new Error(`登录成功但取不到 token（tokenPath=${cfg.yadea.login.tokenPath}）`);
  log('登录成功，token 长度', String(token).length);
  const extra = { TOKEN: token, PHONE: vars.PHONE, PASSWORD: '' };
  for (const [k, p] of Object.entries(cfg.yadea.login.extraPaths || {})) extra[k] = get(j, p);
  return extra;
}

/* ---------- Supabase ---------- */
const SB = () => env('SUPABASE_URL').replace(/\/+$/, '');
const SKEY = () => env('SUPABASE_SERVICE_ROLE_KEY');

async function sb(pathAndQuery, opt = {}) {
  const res = await fetch(`${SB()}/rest/v1/${pathAndQuery}`, {
    method: opt.method || 'GET',
    headers: {
      apikey: SKEY(),
      authorization: `Bearer ${SKEY()}`,
      'content-type': 'application/json',
      ...(opt.prefer ? { prefer: opt.prefer } : {}),
    },
    body: opt.body ? JSON.stringify(opt.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(`Supabase ${res.status} ${text.slice(0, 300)}`);
  return json;
}

/* ---------- 告警 ---------- */
async function pushAlert(a) {
  const { vehicle_id, kind, level, title, body, lat, lon } = a;
  const since = new Date(Date.now() - 30 * 60e3).toISOString();
  const dup = await sb(
    `alerts?vehicle_id=eq.${vehicle_id}&kind=eq.${kind}&occurred_at=gte.${since}&select=id&limit=1`
  );
  if (dup && dup.length) { log('告警去重，跳过', kind); return; }

  await sb('alerts', {
    method: 'POST',
    prefer: 'return=minimal',
    body: { vehicle_id, kind, level, title, body, lat, lon, occurred_at: new Date().toISOString() },
  });
  log('已写告警', kind, title);

  const key = env('BARK_KEY');
  if (key) {
    const u = `https://api.day.app/${encodeURIComponent(key)}/${encodeURIComponent(title)}/${encodeURIComponent(body || '')}?group=yadi&level=${level === 'critical' ? 'critical' : 'active'}`;
    try { await fetch(u); log('Bark 已推送'); } catch (e) { log('Bark 推送失败', e.message); }
  }
}

/* ---------- 单轮同步 ---------- */
async function once() {
  const vars = await login();
  if (cfg.yadea.vehicleId) vars.VEHICLE_ID = cfg.yadea.vehicleId;

  const collected = {};
  for (const spec of cfg.yadea.calls || []) {
    try {
      const j = await call(spec, vars);
      collected[spec.name] = j;
      if (DRY) {
        log(`--- ${spec.name} ---`);
        console.log(JSON.stringify(j, null, 2).slice(0, 4000));
      }
    } catch (e) {
      log(`调用 ${spec.name} 失败：${e.message}`);
    }
  }
  if (DRY) { log('dry 模式：以上为原始返回，未写库'); return; }

  const vehicleId = cfg.vehicle.id;
  if (!vehicleId) throw new Error('config.vehicle.id 未配置');

  /* 状态 */
  const stSpec = (cfg.yadea.calls || []).find(c => c.name === 'state');
  const rawState = collected.state;
  if (stSpec && rawState) {
    const m = stSpec.map || {};
    const soc = num(pick(rawState, m.soc));
    const vm = num(pick(rawState, m.voltageMv));
    const odo = num(pick(rawState, m.odoKm));
    const lat = num(pick(rawState, m.lat));
    const lon = num(pick(rawState, m.lon));
    const locked = pickBool(rawState, m.locked);
    const charging = pickBool(rawState, m.charging);
    const speed = num(pick(rawState, m.speed));
    const now = new Date().toISOString();

    const prevRows = await sb(`vehicle_state?vehicle_id=eq.${vehicleId}&select=*`);
    const prev = (prevRows && prevRows[0]) || null;

    await sb('vehicle_state', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        vehicle_id: vehicleId,
        online_state: 'cloud',
        soc, voltage_mv: vm == null ? null : Math.round(vm),
        odo_km: odo, speed_kmh: speed, locked, charging,
        last_seen_at: now, updated_at: now, source: 'route_a',
        raw: Object.assign({}, rawState, { lat, lon }),
      },
    });

    await sb('telemetry', {
      method: 'POST',
      prefer: 'return=minimal',
      body: {
        vehicle_id: vehicleId, ts: now, soc,
        voltage_mv: vm == null ? null : Math.round(vm),
        speed_kmh: speed, odo_km: odo, locked, charging,
        source: 'route_a', raw: null,
      },
    });
    log('已写状态', { soc, vm, odo, locked, charging });

    /* 规则：低电量 / 忘锁车 / 异动 / 充电完成 */
    const th = cfg.alerts || {};
    if (soc != null && soc <= (th.lowSoc || 20)) {
      await pushAlert({ vehicle_id: vehicleId, kind: 'low_battery', level: 'warn', title: '低电量提醒', body: `电量 ${soc}%，记得找地方充电`, lat, lon });
    }
    if (locked === false) {
      const since = prev && prev.locked === false && prev.updated_at ? Date.parse(prev.updated_at) : Date.now();
      if (Date.now() - since >= (th.unlockedMin || 10) * 60e3) {
        await pushAlert({ vehicle_id: vehicleId, kind: 'unlocked_too_long', level: 'warn', title: '忘锁车提醒', body: `已经 ${th.unlockedMin || 10} 分钟以上没上锁`, lat, lon });
      }
    }
    if (locked === true && lat != null && lon != null && prev && prev.raw && prev.raw.lat != null && prev.raw.lon != null) {
      const dist = haversine(prev.raw.lat, prev.raw.lon, lat, lon);
      if (dist >= (th.moveMeters || 50)) {
        await pushAlert({ vehicle_id: vehicleId, kind: 'moved', level: 'critical', title: '异动告警', body: `上锁状态下位置偏移 ${Math.round(dist)} m`, lat, lon });
      }
    }
    if (prev && prev.charging === true && charging === false && soc != null && prev.soc != null && soc > prev.soc) {
      await pushAlert({ vehicle_id: vehicleId, kind: 'charge_done', level: 'info', title: '充电完成', body: `${prev.soc}% → ${soc}%`, lat: null, lon: null });
    }
  }

  /* 行程 */
  const trSpec = (cfg.yadea.calls || []).find(c => c.name === 'trips');
  const rawTrips = collected.trips;
  if (trSpec && rawTrips) {
    const arr = trSpec.arrayPath ? get(rawTrips, trSpec.arrayPath) : rawTrips;
    const list = Array.isArray(arr) ? arr : [];
    const m = trSpec.map || {};
    let added = 0;
    for (const t of list.slice(0, 30)) {
      const startedAt = pick(t, m.startedAt);
      if (!startedAt) continue;
      const iso = new Date(String(startedAt).length <= 10 ? Number(startedAt) : startedAt).toISOString();
      const exists = await sb(`trips?vehicle_id=eq.${vehicleId}&started_at=eq.${encodeURIComponent(iso)}&select=id&limit=1`);
      if (exists && exists.length) continue;
      await sb('trips', {
        method: 'POST', prefer: 'return=minimal',
        body: {
          vehicle_id: vehicleId, started_at: iso,
          ended_at: pick(t, m.endedAt) || null,
          distance_km: num(pick(t, m.distanceKm)),
          duration_s: Math.round(num(pick(t, m.durationS)) || 0),
          max_speed: num(pick(t, m.maxSpeed)),
          soc_start: num(pick(t, m.socStart)),
          soc_end: num(pick(t, m.socEnd)),
        },
      });
      added++;
    }
    log('行程新增', added, '/', list.length);
  }
  log('本轮完成');
}

function haversine(a1, o1, a2, o2) {
  const R = 6371000, r = Math.PI / 180;
  const dA = (a2 - a1) * r, dO = (o2 - o1) * r;
  const h = Math.sin(dA / 2) ** 2 + Math.cos(a1 * r) * Math.cos(a2 * r) * Math.sin(dO / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/* ---------- 入口 ---------- */
(async () => {
  if (!DRY && (!SB() || !SKEY())) throw new Error('缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  await once();
  if (LOOP > 0) {
    log(`进入循环，每 ${LOOP}s 一次`);
    setInterval(() => once().catch(e => log('本轮失败：', e.message)), LOOP * 1000);
  }
})().catch(e => { console.error('同步失败：', e.message); process.exit(1); });

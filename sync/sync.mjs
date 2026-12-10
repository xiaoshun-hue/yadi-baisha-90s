#!/usr/bin/env node
/**
 * 雅迪一代白鲨 90S · 云端同步器（路线 A：只读拉取自己智行账号的数据）
 * ---------------------------------------------------------------
 * 做什么：
 *   1. 用你自己的雅迪智行账号登录云端（密码登录，不抓包、不改车）
 *   2. 拉「绑定车辆实时快照」→ 写 Supabase 的 vehicles / vehicle_state / telemetry
 *   3. 可选拉骑行轨迹 → 写 trips
 * 不做什么：不下发任何控制指令，不改限速/动力/BMS，不刷固件。
 *
 * 用法：
 *   node sync/sync.mjs --dry          只打印云端原始 JSON，不写库（第一次一定先跑这个）
 *   node sync/sync.mjs                同步一次
 *   node sync/sync.mjs --loop 900     每 900 秒同步一次（本地常驻用）
 *   node sync/sync.mjs --tracks       额外拉最近骑行记录写 trips
 *
 * 环境变量：
 *   YADEA_ACCOUNT             智行账号（手机号）
 *   YADEA_PASSWORD            智行密码
 *   SUPABASE_URL              形如 https://xxxx.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY 服务端密钥（只放 GitHub Secrets / 本地，别给前端）
 *   YADEA_OWNER_ID            可选：车辆归属用户 UUID（只有一辆车时可省略）
 */

import crypto from 'node:crypto';

const API_USER = 'https://tspapph5.yadeaiot.com.cn/prod-api/user';
const API_WG = 'https://tspapph5.yadeaiot.com.cn/prod-wg/api/app';
const APP_ID = 'cfb00038ddac4c9ebc85821694bbd3fa';
const SECRET = Buffer.from('RFC1J02e116b45a0', 'utf8'); // AES-128-ECB key（H5 前端内置）
const UA = 'YadeaApp/7.3.0';
const CODE_OK = '000000';

const ARGS = process.argv.slice(2);
const DRY = ARGS.includes('--dry');
const WITH_TRACKS = ARGS.includes('--tracks');
const LOOP_IDX = ARGS.indexOf('--loop');
const LOOP_SEC = LOOP_IDX >= 0 ? Number(ARGS[LOOP_IDX + 1] || 900) : 0;

const { YADEA_ACCOUNT, YADEA_PASSWORD, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
let OWNER_ID = process.env.YADEA_OWNER_ID || '';

const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace('T', ' '), ...a);

/* ---------------- 雅迪云端：加密与签名 ---------------- */

function aesEncrypt(plain) {
  const c = crypto.createCipheriv('aes-128-ecb', SECRET, null);
  return Buffer.concat([c.update(plain, 'utf8'), c.final()]).toString('base64');
}

function aesDecrypt(text) {
  const raw = Buffer.from(decodeURIComponent(String(text).trim()), 'base64');
  const d = crypto.createDecipheriv('aes-128-ecb', SECRET, null);
  return Buffer.concat([d.update(raw), d.final()]).toString('utf8');
}

async function yadeaRequest(method, url, { json, headers } = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'User-Agent': UA, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : undefined,
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(aesDecrypt(text)); // 云端响应体是 AES 密文
  } catch {
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`无法解析响应 (HTTP ${res.status})：${text.slice(0, 160)}`);
    }
  }
  const code = String(body.code ?? '');
  if (code === CODE_OK) return 'data' in body ? body.data : body;
  const err = new Error(`[${code}] ${String(body.msg ?? '').slice(0, 160)}`);
  err.code = code;
  throw err;
}

/* ---------------- 登录（token 复用，避免把手机 App 顶下线） ---------------- */

async function login() {
  if (!YADEA_ACCOUNT || !YADEA_PASSWORD) throw new Error('缺少 YADEA_ACCOUNT / YADEA_PASSWORD');
  const data = await yadeaRequest('POST', `${API_USER}/loginByPassword`, {
    json: { account: YADEA_ACCOUNT, password: YADEA_PASSWORD, appType: 1, accountType: 1 },
  });
  if (!data?.token) throw new Error('登录成功但没有拿到 token');
  return data.token;
}

/** 车辆接口要三个头，参数只放进 gatewaySign（URL 与 body 一律留空） */
async function wgCall(method, path, params = {}, token) {
  const ts = Date.now();
  const sign = aesEncrypt(`gatewayTimestamp=${ts}&json=${JSON.stringify(params)}`);
  return yadeaRequest(method, `${API_WG}${path}`, {
    headers: {
      gatewayAppId: APP_ID,
      gatewayTimestamp: String(ts),
      gatewaySign: sign,
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      Authorization: `Bearer ${token}`,
    },
  });
}

/* ---------------- Supabase（只走 REST，service_role 直写） ---------------- */

function sbHeaders(extra = {}) {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('缺少 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY');
  }
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function sb(pathAndQuery, { method = 'GET', body, prefer } = {}) {
  const res = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/${pathAndQuery}`, {
    method,
    headers: sbHeaders(prefer ? { Prefer: prefer } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${pathAndQuery} → ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function loadToken() {
  try {
    const rows = await sb('sync_state?key=eq.yadea_token&select=value');
    return rows?.[0]?.value || '';
  } catch (e) {
    log('读取 token 缓存失败（不影响同步，只是每次都会重新登录）：', e.message.slice(0, 120));
    return '';
  }
}

async function saveToken(token) {
  try {
    await sb('sync_state', {
      method: 'POST',
      body: { key: 'yadea_token', value: token, updated_at: new Date().toISOString() },
      prefer: 'resolution=merge-duplicates,return=minimal',
    });
  } catch (e) {
    log('写入 token 缓存失败（不影响同步）：', e.message.slice(0, 120));
  }
}

/* ---------------- 字段映射（云端字段名以实测为准，取不到就留空） ---------------- */

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const pick = (o, ...keys) => {
  for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return null;
};
const toDate = (v) => {
  if (!v) return null;
  if (typeof v === 'number') return new Date(v);
  const s = String(v).replace(' ', 'T');
  return new Date(/(Z|[+-]\d\d:\d\d)$/.test(s) ? s : `${s}+08:00`);
};

function mapBike(bike, real) {
  real = real || {};
  // 快照里的 updateTime 可能是很久以前（车休眠时不再上报），GPS 最后一次定位时间更接近真实活动
  const seen = toDate(pick(real, 'gpsLocationTime', 'collectTime') || pick(bike, 'updateTime', 'lastUpdateTime'));
  const fresh = seen && Date.now() - seen.getTime() < 30 * 60 * 1000;
  const volt = num(pick(real, 'volt', 'voltage'));
  const cur = num(pick(real, 'cur', 'current'));
  const socv = num(pick(real, 'soc1')) ?? num(pick(bike, 'soc1', 'soc'));
  return {
    vin: String(pick(bike, 'vin', 'frameNo') || pick(real, 'vin') || ''),
    name: pick(bike, 'bikeNickName', 'bikeName', 'nickName', 'name') || '白鲨 90S',
    soc: socv,
    range_km: num(pick(real, 'remMileage')) ?? num(pick(bike, 'remMileage')),
    odo_km: num(pick(real, 'totalMileage')) ?? num(pick(bike, 'totalMileage')),
    voltage_mv: volt === null ? null : Math.round(volt * 1000),
    current_ma: cur === null ? null : Math.round(cur * 1000),
    battery_temp_c: num(pick(real, 'temp', 'batteryTemp')),
    speed_kmh: num(pick(real, 'speed')),
    locked: null, // 云端 lockStatus 语义未验证，先不猜，避免看板显示错误状态
    charging: cur !== null ? cur < -0.2 : false, // 电流为负视为充电中（实测 cur=0 为静置）
    online_state: fresh ? 'cloud' : 'offline',
    last_seen_at: seen ? seen.toISOString() : null,
    raw: { bike, real },
  };
}

/* ---------------- 落库 ---------------- */

async function ensureVehicle(m) {
  const found = await sb(`vehicles?sn=eq.${encodeURIComponent(m.vin)}&select=id,owner_id`);
  if (found?.length) return found[0];
  // 先在 App 里手工建过车（没填车架号）时，直接认领那一辆，避免出现两台车
  const blank = await sb('vehicles?sn=is.null&select=id,owner_id&order=created_at.asc&limit=1');
  if (blank?.length) {
    const row = blank[0];
    await sb(`vehicles?id=eq.${row.id}`, {
      method: 'PATCH',
      body: { sn: m.vin, name: m.name, model: '雅迪 一代白鲨 90S', updated_at: new Date().toISOString() },
      prefer: 'return=minimal',
    });
    log('认领已有车辆记录，写入车架号', m.vin);
    return row;
  }
  if (!OWNER_ID) {
    const p = await sb('profiles?select=id&limit=1');
    OWNER_ID = p?.[0]?.id;
    if (!OWNER_ID) throw new Error('库里还没有用户，请先在 App 里注册账号并建车');
  }
  const rows = await sb('vehicles', {
    method: 'POST',
    body: { owner_id: OWNER_ID, name: m.name, model: '雅迪 一代白鲨 90S', sn: m.vin },
    prefer: 'return=representation',
  });
  log('新建车辆记录', m.vin, rows?.[0]?.id);
  return rows[0];
}

async function writeState(vehicleId, m) {
  const state = {
    vehicle_id: vehicleId,
    online_state: m.online_state,
    soc: m.soc === null ? null : Math.max(0, Math.min(100, Math.round(m.soc))),
    voltage_mv: m.voltage_mv,
    current_ma: m.current_ma,
    speed_kmh: m.speed_kmh,
    odo_km: m.odo_km,
    range_km: m.range_km,
    battery_temp_c: m.battery_temp_c,
    locked: m.locked,
    charging: m.charging,
    last_seen_at: m.last_seen_at,
    source: 'route_a',
    raw: m.raw,
    updated_at: new Date().toISOString(),
  };
  await sb('vehicle_state', { method: 'POST', body: state, prefer: 'resolution=merge-duplicates,return=minimal' });
  await sb('telemetry', {
    method: 'POST',
    body: [{
      vehicle_id: vehicleId,
      ts: new Date().toISOString(),
      soc: state.soc,
      voltage_mv: m.voltage_mv,
      current_ma: m.current_ma,
      speed_kmh: m.speed_kmh,
      odo_km: m.odo_km,
      temp_c: m.battery_temp_c,
      locked: m.locked,
      charging: m.charging,
      source: 'route_a',
      raw: m.raw,
    }],
    prefer: 'return=minimal',
  });
  return state;
}

async function syncTracks(vehicleId, vin, token) {
  const data = await wgCall('GET', '/vehicle-base/track-ride-detail/page-list',
    { vin, metricType: 0, current: 1, size: 30, type: 1 }, token);
  let n = 0;
  for (const day of data?.records || []) {
    for (const seg of day.trackRideQueryVOList || []) {
      const km = num(seg.mileage);
      if (!km) continue;
      const started = toDate(seg.startTime);
      const ended = toDate(seg.endTime);
      await sb('trips', {
        method: 'POST',
        body: [{
          vehicle_id: vehicleId,
          started_at: started ? started.toISOString() : null,
          ended_at: ended ? ended.toISOString() : null,
          distance_km: km,
          duration_s: num(seg.trackTime),
          avg_speed: num(seg.averageSpeed),
          max_speed: num(seg.maxSpeed),
          energy_wh: num(seg.consumePower),
        }],
        prefer: 'return=minimal',
      });
      n++;
    }
  }
  log(`轨迹写入 ${n} 段`);
  return n;
}

/* ---------------- 主流程 ---------------- */

async function runOnce() {
  let token = DRY ? '' : await loadToken();
  if (!token) {
    token = await login();
    log('登录成功');
    if (!DRY) await saveToken(token);
  }

  let bikes;
  try {
    bikes = await wgCall('POST', '/userBike/queryBindingBike', {}, token);
  } catch (e) {
    if (String(e.code) === '100995' || /token|登录/.test(e.message)) {
      token = await login(); // 旧 token 被顶掉：重登一次
      if (!DRY) await saveToken(token);
      bikes = await wgCall('POST', '/userBike/queryBindingBike', {}, token);
    } else throw e;
  }

  const list = Array.isArray(bikes) ? bikes : bikes?.records || bikes?.list || [];
  if (!list.length) throw new Error('账号下没有查到车辆');

  if (DRY) {
    const out = [];
    for (const bike of list) {
      let real = null;
      try {
        real = await wgCall('POST', '/bikeRealStatus/getVehRealStatus', { vin: bike.vin }, token);
      } catch (e) {
        log('实时状态接口失败：', e.message);
      }
      out.push({ bike, real });
    }
    console.log(JSON.stringify(out, null, 2));
    return out;
  }

  for (const bike of list) {
    let real = null;
    try {
      real = await wgCall('POST', '/bikeRealStatus/getVehRealStatus', { vin: bike.vin }, token);
    } catch (e) {
      log('实时状态接口失败，降级用快照：', e.message);
    }
    const m = mapBike(bike, real);
    if (!m.vin) { log('跳过：没有 vin'); continue; }
    const v = await ensureVehicle(m);
    const st = await writeState(v.id, m);
    log(`同步 ${m.vin} 电量 ${st.soc ?? '—'}% 续航 ${m.range_km ?? '—'}km 总里程 ${m.odo_km ?? '—'} 状态 ${st.online_state}`);
    if (WITH_TRACKS) await syncTracks(v.id, m.vin, token);
  }
  return list;
}

async function main() {
  if (DRY) { await runOnce(); return; }
  if (LOOP_SEC > 0) {
    for (;;) {
      try { await runOnce(); } catch (e) { log('失败：', e.message); }
      await new Promise((r) => setTimeout(r, LOOP_SEC * 1000));
    }
  }
  await runOnce();
}

main().catch((e) => {
  log('失败：', e.message);
  process.exit(1);
});

import { loadDashboard } from '@/lib/data';
import ControlBar from './ControlBar';

export const dynamic = 'force-dynamic';

const C = 2 * Math.PI * 56;

/** 服务端渲染的迷你折线图，零依赖 */
function Spark({ series }: { series: Array<{ ts: string; soc: number }> }) {
  const W = 600, H = 132, pad = 6;
  if (series.length < 2) {
    return <div className="sub" style={{ padding: '40px 0' }}>暂无曲线数据（需要至少两条上报记录）</div>;
  }
  const max = Math.max(...series.map((p) => p.soc)) + 4;
  const min = Math.min(...series.map((p) => p.soc)) - 4;
  const x = (i: number) => pad + ((W - pad * 2) * i) / (series.length - 1);
  const y = (v: number) => pad + (H - pad * 2) * (1 - (v - min) / (max - min || 1));
  const line = series.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.soc).toFixed(1)}`).join(' ');
  const area = `${line} L${x(series.length - 1).toFixed(1)} ${H - pad} L${x(0).toFixed(1)} ${H - pad} Z`;

  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="近 24 小时电量曲线">
      <defs>
        <linearGradient id="ga" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#4ade80" stopOpacity="0.26" />
          <stop offset="100%" stopColor="#4ade80" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="gl" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#22d3ee" />
          <stop offset="100%" stopColor="#4ade80" />
        </linearGradient>
      </defs>
      <path d={area} fill="url(#ga)" />
      <path d={line} fill="none" stroke="url(#gl)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={x(series.length - 1)} cy={y(series[series.length - 1].soc)} r="4.5" fill="#4ade80" />
    </svg>
  );
}

function fmtTime(iso: string | null, tz = 'Asia/Shanghai') {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { timeZone: tz, hour12: false });
}

/** 告警列表用的短时间：12/10 15:17 */
function fmtShort(iso: string | null, tz = 'Asia/Shanghai') {
  if (!iso) return '—';
  return new Date(iso)
    .toLocaleString('zh-CN', {
      timeZone: tz,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    .replace(/\//g, '/');
}

export default async function Page() {
  const d = await loadDashboard();
  const { state, vehicle, alerts, week, series } = d;

  const soc = state.soc ?? 0;
  const online = state.online_state !== 'offline';
  const socColor = soc <= 10 ? '#f87171' : soc <= 20 ? '#fbbf24' : '#4ade80';

  return (
    <main className="wrap">
      <div className={d.demo ? 'banner' : d.stale ? 'banner stale' : 'banner ok'}>
        {d.demo
          ? '演示模式：未配置 Supabase 环境变量或暂无车辆数据，当前为假数据'
          : d.stale
            ? `数据可能不是最新 · 最后上报 ${fmtTime(state.last_seen_at)}`
            : `数据已同步 · ${fmtTime(state.last_seen_at)}`}
      </div>

      <header>
        <div className="brand">
          <b>{vehicle.name}</b>
          <span>
            {vehicle.model}
            {state.odo_km != null ? ` · 累计 ${state.odo_km} km` : ''}
          </span>
        </div>
        <div className="status">
          <i className={`dot ${state.online_state}`} />
          <span>
            {state.online_state === 'ble' ? '蓝牙近场' : state.online_state === 'cloud' ? '在线云端' : '离线'}
          </span>
        </div>
      </header>

      <section className="card">
        <div className="hero">
          <div className="ring">
            <svg width="132" height="132" viewBox="0 0 132 132" aria-hidden="true">
              <circle cx="66" cy="66" r="56" fill="none" stroke="#1e2733" strokeWidth="11" />
              <circle
                cx="66"
                cy="66"
                r="56"
                fill="none"
                stroke={socColor}
                strokeWidth="11"
                strokeLinecap="round"
                strokeDasharray={C.toFixed(1)}
                strokeDashoffset={(C * (1 - soc / 100)).toFixed(1)}
              />
            </svg>
            <div className="center">
              <div className="num">
                {state.soc ?? '—'}
                <i>%</i>
              </div>
              <div className="cap">
                {state.charging ? '充电中' : state.range_km != null ? `剩余 ≈ ${state.range_km} km` : '剩余续航未知'}
              </div>
            </div>
          </div>
          <div className="kv">
            <div className="kv-row">
              <span className="k">电池电压</span>
              <span className="v">{state.voltage_mv ? `${(state.voltage_mv / 1000).toFixed(1)} V` : '—'}</span>
            </div>
            <div className="kv-row">
              <span className="k">电池温度</span>
              <span className="v">{state.battery_temp_c != null ? `${state.battery_temp_c} ℃` : '—'}</span>
            </div>
            <div className="kv-row">
              <span className="k">锁车状态</span>
              <span className="v">{state.locked === null ? '未知' : state.locked ? '已上锁' : '未上锁'}</span>
            </div>
            <div className="kv-row">
              <span className="k">数据来源</span>
              <span className="v">{state.source === 'gateway' ? '蓝牙网关' : state.source === 'route_a' ? '云侧同步' : '手动'}</span>
            </div>
          </div>
        </div>

        <ControlBar vehicleId={vehicle.id} online={online} />
        <div className="warn">
          只调用原厂已开放的四个动作（上锁 / 解锁 / 寻车闪灯鸣笛 / 座桶），不下发任何其他指令；离线时按钮自动禁用；每次调用都写审计日志。
        </div>
      </section>

      <div className="sec-title">
        <b>近 24 小时电量</b>
        <span>{series.length} 个采样点</span>
      </div>
      <section className="card">
        <Spark series={series} />
        <div className="warn">
          电池电压趋势仅用于观察衰减，不干预 BMS，不构成维修结论。
        </div>
      </section>

      <div className="sec-title">
        <b>本周</b>
        <span>最近 7 天</span>
      </div>
      <section className="card">
        <div className="kpi">
          <div>
            <div className="v">{week.km}</div>
            <div className="k">里程 km</div>
          </div>
          <div>
            <div className="v">{week.rides}</div>
            <div className="k">骑行次数</div>
          </div>
          <div>
            <div className="v">{week.hours}</div>
            <div className="k">骑行小时</div>
          </div>
        </div>
        <div className="kpi">
          <div>
            <div className="v">{week.kwh}</div>
            <div className="k">耗电 kWh</div>
          </div>
          <div>
            <div className="v">{week.charges}</div>
            <div className="k">充电次数</div>
          </div>
          <div>
            <div className="v">{vehicle.capacity_ah ?? '—'}</div>
            <div className="k">电池 Ah</div>
          </div>
        </div>
      </section>

      <div className="sec-title">
        <b>最近告警</b>
        <span>{alerts.filter((a) => !a.read_at).length} 条未读</span>
      </div>
      <section className="card">
        {alerts.length === 0 ? (
          <div className="sub">暂无告警。开启告警开关后，异动 / 低电量 / 离线等事件会出现在这里。</div>
        ) : (
          <div className="alerts">
            {alerts.map((a) => (
              <div className="alert" key={a.id}>
                <i className={`d ${a.level}`} />
                <div>
                  <div className="tt">{a.title}</div>
                  <div className="ms">{a.body ?? '—'}</div>
                </div>
                <div className="tm">{fmtShort(a.occurred_at)}</div>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="warn" style={{ marginTop: 18 }}>
        看板只做展示与提醒，不替代原厂 App 的任何功能；车辆维修与安全判断以官方售后为准。
      </div>

      <nav>
        <div className="inner">
          <span className="on"><span className="g">◉</span>总览</span>
          <span><span className="g">⌖</span>轨迹</span>
          <span><span className="g">▤</span>报表</span>
          <span><span className="g">⚙</span>车况</span>
          <span><span className="g">☰</span>我的</span>
        </div>
      </nav>
    </main>
  );
}

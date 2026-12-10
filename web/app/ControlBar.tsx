'use client';

import { useState } from 'react';

type Action = { key: string; label: string; primary?: boolean };

const ACTIONS: Action[] = [
  { key: 'unlock', label: '解锁', primary: true },
  { key: 'find_flash', label: '闪灯' },
  { key: 'find_horn', label: '鸣笛' },
  { key: 'seat', label: '座桶' },
];

export default function ControlBar({ vehicleId, online }: { vehicleId: string; online: boolean }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function call(action: string) {
    // 二次确认：真实解锁建议再加 4 位 PIN
    if (!confirm(`确认执行「${action}」？该操作会写入审计日志。`)) return;
    setBusy(action);
    setMsg(null);
    try {
      const res = await fetch('/api/control', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vehicle: vehicleId, action }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMsg(json?.error?.message ?? `失败（${res.status}）`);
      } else {
        setMsg('已下发，等待车辆回执…');
      }
    } catch {
      // 控制类超时按「未知结果」处理，绝不自动重试
      setMsg('网络超时，结果未知，请到原厂 App 确认后再操作');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div>
      <div className="btnrow">
        {ACTIONS.map((a) => (
          <button
            key={a.key}
            className={a.primary ? 'btn primary' : 'btn'}
            disabled={!online || busy !== null}
            onClick={() => call(a.key)}
          >
            {busy === a.key ? '下发中…' : a.label}
          </button>
        ))}
      </div>
      {msg && <div className="warn">{msg}</div>}
    </div>
  );
}

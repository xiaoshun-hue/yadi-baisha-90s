import type { Metadata, Viewport } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: '白鲨 90S · 车主看板',
  description: '雅迪一代白鲨 90S 的车主自用看板：电量、轨迹、告警与报表（不改动车辆任何硬件与协议）',
  applicationName: '白鲨看板',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: '#0a0e13',
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}

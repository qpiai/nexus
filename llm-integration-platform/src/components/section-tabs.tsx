'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';

interface Tab { href: string; label: string; also?: string[] }

/** A row of tabs that groups related pages under one sidebar item (same look as the Settings tabs). */
function Tabs({ label, tabs }: { label: string; tabs: Tab[] }) {
  const pathname = usePathname();
  const is = (t: Tab) => [t.href, ...(t.also || [])].some(h => pathname === h || pathname.startsWith(h + '/'));
  return (
    <nav aria-label={label} className="px-3 md:px-6 lg:px-8 pt-3">
      <div className="flex gap-1 overflow-x-auto rounded-xl bg-accent/40 p-1 w-fit max-w-full">
        {tabs.map(t => (
          <Link key={t.href} href={t.href} aria-current={is(t) ? 'page' : undefined}
            className={cn('whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-medium transition-colors', is(t) ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
            {t.label}
          </Link>
        ))}
      </div>
    </nav>
  );
}

export const DEVICES_PATHS = ['/devices', '/deploy', '/monitor', '/remote'];
export const CHAT_PATHS = ['/chat', '/vision'];
export const STUDIO_PATHS = ['/studio', '/pipeline'];

export function DevicesTabs() {
  return <Tabs label="Devices" tabs={[{ href: '/devices', label: 'My devices' }, { href: '/deploy', label: 'Send a model' }, { href: '/monitor', label: 'Live status' }, { href: '/remote', label: 'Test on a device' }]} />;
}
export function ChatTabs() {
  return <Tabs label="Chat" tabs={[{ href: '/chat', label: 'Text' }, { href: '/vision', label: 'Pictures' }]} />;
}
export function StudioTabs() {
  return <Tabs label="Studio" tabs={[{ href: '/studio', label: 'Apps' }, { href: '/pipeline', label: 'Train any model' }]} />;
}

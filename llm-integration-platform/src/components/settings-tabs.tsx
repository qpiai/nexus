'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { User, Plug, Cpu, Shield } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useUser } from '@/components/user-provider';

/** One home for account, API access and (for admins) providers and users. Shown at the top of each of those pages. */
export function SettingsTabs() {
  const pathname = usePathname();
  const { user } = useUser();
  const admin = user?.role === 'admin';
  const tabs = [
    { href: '/profile', label: 'Account', icon: User, show: true },
    { href: '/gateway', label: 'API', icon: Plug, show: true },
    { href: '/admin/providers', label: 'AI providers', icon: Cpu, show: admin },
    { href: '/admin', label: 'Users', icon: Shield, show: admin },
  ].filter(t => t.show);
  return (
    <nav aria-label="Settings" className="px-3 md:px-6 lg:px-8 pt-3">
      <div className="flex gap-1 overflow-x-auto rounded-xl bg-accent/40 p-1 w-fit max-w-full">
        {tabs.map(t => {
          const active = pathname === t.href;
          return (
            <Link key={t.href} href={t.href}
              className={cn('flex items-center gap-2 whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-medium transition-colors',
                active ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
              <t.icon className="h-4 w-4" />{t.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}

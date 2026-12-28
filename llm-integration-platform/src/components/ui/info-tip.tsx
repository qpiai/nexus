'use client';

import { useId, useState } from 'react';
import { Info } from 'lucide-react';
import { cn } from '@/lib/utils';

/** A small (i) that explains a term in plain words. Opens on hover, focus or tap. */
export function InfoTip({ text, className, side = 'top' }: { text: string; className?: string; side?: 'top' | 'bottom' }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className={cn('relative inline-flex align-middle', className)}>
      <button type="button" aria-label="What does this mean?" aria-describedby={open ? id : undefined}
        onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen((o) => !o); }}
        className="rounded-full text-muted-foreground/70 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
        <Info className="h-3.5 w-3.5" />
      </button>
      {open && (
        <span role="tooltip" id={id}
          className={cn('absolute left-1/2 z-50 w-64 -translate-x-1/2 rounded-lg border border-white/10 bg-[var(--tooltip-bg)] px-3 py-2 text-xs font-normal normal-case leading-relaxed tracking-normal text-foreground shadow-xl',
            side === 'top' ? 'bottom-full mb-2' : 'top-full mt-2')}>
          {text}
        </span>
      )}
    </span>
  );
}

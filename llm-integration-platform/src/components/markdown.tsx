'use client';

import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';

/**
 * Renders model or agent output as Markdown.
 * Safe by default: raw HTML in the text is not rendered (react-markdown escapes it).
 * Tables, code and long words scroll or wrap inside their box, so they never widen the page.
 */

const components: Components = {
  h1: ({ children }) => <h3 className="mt-3 mb-1.5 text-base font-semibold text-foreground">{children}</h3>,
  h2: ({ children }) => <h4 className="mt-3 mb-1.5 text-[15px] font-semibold text-foreground">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-2.5 mb-1 text-sm font-semibold text-foreground">{children}</h5>,
  h4: ({ children }) => <h6 className="mt-2 mb-1 text-sm font-medium text-foreground">{children}</h6>,
  p: ({ children }) => <p className="my-1.5 leading-relaxed">{children}</p>,
  ul: ({ children }) => <ul className="my-1.5 ml-4 list-disc space-y-0.5 marker:text-primary/70">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 ml-4 list-decimal space-y-0.5 marker:text-primary/70">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5 leading-relaxed">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 break-all hover:text-primary/80">
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-primary/40 pl-3 text-muted-foreground italic">{children}</blockquote>
  ),
  hr: () => <hr className="my-3 border-white/[0.08]" />,
  code: ({ className, children }) => {
    const isBlock = /language-/.test(className ?? '') || String(children).includes('\n');
    if (isBlock) {
      return (
        <code className={cn('block font-mono text-[12px] leading-relaxed text-foreground', className)}>{children}</code>
      );
    }
    return (
      <code className="rounded bg-white/[0.07] px-1 py-0.5 font-mono text-[12px] text-primary break-words">{children}</code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-2 max-w-full overflow-x-auto rounded-lg border border-white/[0.06] bg-black/30 p-3">{children}</pre>
  ),
  table: ({ children }) => (
    <div className="my-2 max-w-full overflow-x-auto rounded-lg border border-white/[0.06]">
      <table className="w-full min-w-max border-collapse text-left text-[12px]">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-white/[0.04]">{children}</thead>,
  th: ({ children }) => <th className="border-b border-white/[0.08] px-2.5 py-1.5 font-semibold text-foreground">{children}</th>,
  td: ({ children }) => <td className="border-b border-white/[0.04] px-2.5 py-1.5 align-top">{children}</td>,
};

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn('markdown min-w-0 max-w-full break-words text-sm text-foreground/90', className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  );
}

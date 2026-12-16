'use client';

import { Check, Copy } from 'lucide-react';
import * as React from 'react';
import { useToast } from '@/components/brand/toast';
import { cn } from '@/lib/utils';

/** How long the copied check mark stays before the copy icon returns. */
const COPIED_FEEDBACK_MS = 1200;

/**
 * A shortened hash or identifier that copies the full value when pressed. It is a button, so it
 * must never sit inside a link or another button (nested interactive controls). A copy the browser
 * refuses (no clipboard, no permission) is reported in a toast instead of failing silently.
 */
export function HashChip({
  hash,
  length = 10,
  className,
  mono = true,
}: {
  hash: string;
  length?: number;
  className?: string | undefined;
  mono?: boolean;
}) {
  const [copied, setCopied] = React.useState(false);
  const { toast } = useToast();
  const truncated = hash.length > length ? `${hash.slice(0, length)}…` : hash;

  async function copy(): Promise<void> {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) throw new Error('This browser offers no clipboard here.');
      await navigator.clipboard.writeText(hash);
      setCopied(true);
      window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    } catch (err) {
      toast({
        title: 'Copy failed',
        variant: 'destructive',
        description: `${err instanceof Error ? err.message : 'The browser refused the copy.'} Select the value and copy it yourself: ${hash}`,
      });
    }
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      className={cn(
        // At least 24 by 24 CSS pixels, the smallest pointer target WCAG 2.5.8 allows.
        'inline-flex min-h-6 min-w-6 items-center gap-1.5 rounded-md border border-border-subtle bg-surface-1 px-2 py-0.5 text-xs text-text-muted transition-colors hover:border-border-strong hover:text-text-default',
        mono && 'font-mono tracking-tight',
        className,
      )}
      // The name keeps the visible hash so speech input can target it (WCAG 2.5.3).
      aria-label={`Copy hash ${truncated}`}
    >
      <span>{truncated}</span>
      {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
    </button>
  );
}

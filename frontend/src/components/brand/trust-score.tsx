import { cn } from '@/lib/utils';

export function TrustScore({ score, className }: { score: number; className?: string | undefined }) {
  const safe = Math.max(0, Math.min(100, Math.round(score)));
  // Literal class names: Tailwind only generates classes it finds verbatim in the source.
  const stroke = safe >= 90 ? 'stroke-success' : safe >= 70 ? 'stroke-info' : safe >= 50 ? 'stroke-warning' : 'stroke-destructive';

  return (
    <div className={cn('flex items-center gap-5', className)}>
      <div className="relative grid h-24 w-24 shrink-0 place-items-center">
        <svg viewBox="0 0 100 100" className="absolute inset-0 -rotate-90">
          <circle cx="50" cy="50" r="44" fill="none" strokeWidth="8" className="stroke-surface-2" />
          <circle
            cx="50"
            cy="50"
            r="44"
            fill="none"
            strokeWidth="8"
            strokeDasharray={`${(safe / 100) * 276} 276`}
            strokeLinecap="round"
            className={cn('transition-all duration-slow', stroke)}
          />
        </svg>
        <div className="text-2xl font-semibold tracking-tight text-text-strong">{safe}</div>
      </div>
      <div>
        <div className="text-sm font-semibold text-text-strong">Trust score</div>
        <div className="text-sm text-text-muted">Composite of eval pass rate, approval coverage, and runtime reliability.</div>
      </div>
    </div>
  );
}

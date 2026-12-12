'use client';

import * as React from 'react';
import { Button } from '@/components/ui/button';
import { StatusPill } from '@/components/brand/status-pill';
import { isJobActive, type JobState } from '@/lib/background-runs-api';

const ELAPSED_TICK_MS = 1_000;

function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** A durable job as this line needs it. */
interface JobLike {
  state: JobState;
  createdAt: string;
  startedAt: string | null;
  error: string | null;
}

/**
 * Where a job the server runs for a page stands, in one line: while it goes,
 * what it is doing, for how long, and a way to cancel it; once it was
 * cancelled, failed or ran out of time, why. A completed job shows nothing:
 * the page shows its result. The job carries on if the page is left.
 */
export function BackgroundJobStatus({ job, noun, activity, failure, cancelling, cancelError, onCancel }: {
  job: JobLike;
  /** What the job is, in lower case: "preview run", "replay", "compile". */
  noun: string;
  /** What a running job is doing, as a sentence fragment. */
  activity: string;
  /** Why a failed job failed, when the page knows better than the job's error. */
  failure?: string | null;
  cancelling: boolean;
  cancelError: string | null;
  onCancel: () => void;
}) {
  return (
    // Polite, and only this line: the page's own lists change on every poll and would be read out again each time.
    <div aria-live="polite" className="space-y-2 text-sm">
      {isJobActive(job) ? (
        <RunningLine job={job} noun={noun} activity={activity} cancelling={cancelling} onCancel={onCancel} />
      ) : job.state === 'cancelled' ? (
        <p className="flex flex-wrap items-center gap-2 text-text-default">
          <StatusPill kind="neutral" label="Cancelled" />
          The {noun} was cancelled. Anything it spent is still charged.
        </p>
      ) : job.state === 'failed' || job.state === 'timed-out' ? (
        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-destructive">
          The {noun} {job.state === 'timed-out' ? 'ran out of time' : 'failed'}{(failure ?? job.error) ? `: ${failure ?? job.error}` : '.'}
        </p>
      ) : null}
      {cancelError ? <p role="alert" className="text-destructive">{cancelError}</p> : null}
    </div>
  );
}

function RunningLine({ job, noun, activity, cancelling, onCancel }: { job: JobLike; noun: string; activity: string; cancelling: boolean; onCancel: () => void }) {
  const since = Date.parse(job.startedAt ?? job.createdAt);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const queued = job.state === 'queued';
  return (
    <div className="flex flex-wrap items-center gap-2 text-text-default">
      <StatusPill kind={queued ? 'neutral' : job.state === 'paused' ? 'warning' : 'pending'} label={queued ? 'Queued' : job.state === 'paused' ? 'Paused' : 'Working'} />
      <span>{queued ? 'Waiting for a free worker' : activity}.</span>
      <span aria-hidden="true" className="text-text-muted">{elapsedText(now - since)} elapsed</span>
      <Button type="button" variant="outline" size="sm" onClick={onCancel} disabled={cancelling}>
        {cancelling ? 'Cancelling…' : `Cancel ${noun}`}
      </Button>
      <span className="basis-full text-xs text-text-muted">It goes on if you leave this page. Cancelling stops it and its spending.</span>
    </div>
  );
}

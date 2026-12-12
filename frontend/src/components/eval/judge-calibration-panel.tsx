'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Scale, X } from 'lucide-react';
import { evalSuiteApi, getErrorMessage, type JudgeCalibration } from '@/lib/api';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { Button } from '@/components/ui/button';

/** Cases drawn from a run each time a person asks for more to label. */
const SAMPLE_SIZE = 20;

const STATUS_TEXT: Record<JudgeCalibration['status'], { label: string; tone: string }> = {
  calibrated: { label: 'Calibrated', tone: 'bg-success/15 text-success' },
  miscalibrated: { label: 'Disagrees with people', tone: 'bg-destructive/15 text-destructive' },
  insufficient: { label: 'Needs labels', tone: 'bg-surface-2 text-text-muted' },
};

/**
 * Lets people label a random sample of a suite's trials and shows how far
 * the suite's model judge agrees with them. Trials are shown without the
 * judge's verdict so a label is a person's own judgement. Until the judge
 * is calibrated the suite cannot pass a gate or back a proposal.
 */
export function JudgeCalibrationPanel({ suiteId, runId }: { suiteId: string; runId: string | null }) {
  const queryClient = useQueryClient();
  const [labelError, setLabelError] = useState<string | null>(null);
  const calibration = useQuery({
    queryKey: ['eval-suite-calibration', suiteId],
    queryFn: () => evalSuiteApi.calibration(suiteId),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['eval-suite-calibration', suiteId] });
  const sample = useMutation({
    mutationFn: () => evalSuiteApi.sampleForLabels(suiteId, runId ?? '', SAMPLE_SIZE),
    onSuccess: refresh,
  });
  const label = useMutation({
    mutationFn: (input: { reviewId: string; decision: 'approve' | 'reject' }) => evalSuiteApi.label(input.reviewId, input.decision),
    onMutate: () => setLabelError(null),
    onError: (error) => setLabelError(getErrorMessage(error, 'The label could not be saved.')),
    onSuccess: refresh,
  });

  if (calibration.isError) {
    return (
      <Surface>
        <SurfaceHeader title="Judge calibration" />
        <p role="alert" className="text-sm text-destructive">{getErrorMessage(calibration.error, 'Judge calibration could not be loaded.')}</p>
      </Surface>
    );
  }
  const data = calibration.data;
  if (!data) return null;
  if (!data.usesModelJudge) {
    return (
      <Surface>
        <SurfaceHeader title="Judge calibration" description="This suite grades with rules only, so there is no model judge to calibrate." />
      </Surface>
    );
  }
  const status = STATUS_TEXT[data.status];
  const next = data.open[0];

  return (
    <Surface>
      <SurfaceHeader
        title="Judge calibration"
        description={`The model judge is trusted once its verdicts agree with yours beyond chance: Cohen's kappa of at least ${data.kappaFloor} over ${data.minimumLabels} or more labels covering both good and bad outputs. Until then this suite cannot pass a gate or back a proposal.`}
      />
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${status.tone}`}>
          <Scale className="h-3 w-3" />{status.label}
        </span>
        <span className="text-text-muted">{data.labels} label(s)</span>
        <span className="text-text-muted">Agreement {(data.agreement * 100).toFixed(0)}%</span>
        <span className="font-mono text-text-default">κ {data.kappa === null ? '—' : data.kappa.toFixed(2)}</span>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => sample.mutate()} disabled={!runId || sample.isPending}>
          Sample {SAMPLE_SIZE} cases from the selected run
        </Button>
        {!runId ? <span className="text-xs text-text-subtle">Select a completed run in the history below.</span> : null}
        {sample.data !== undefined ? <span className="text-xs text-text-subtle">{sample.data} case(s) queued.</span> : null}
      </div>
      {sample.isError ? (
        <p role="alert" className="mt-2 text-sm text-destructive">{getErrorMessage(sample.error, 'The run could not be sampled.')}</p>
      ) : null}

      {next ? (
        <div className="mt-4 rounded-lg border border-border-subtle bg-surface-1/50 p-3">
          <div className="mb-2 flex items-center justify-between text-xs text-text-subtle">
            <span>Case {next.caseId}</span>
            <span>{data.open.length} awaiting a label</span>
          </div>
          <pre tabIndex={0} className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-surface-0 p-3 font-mono text-xs text-text-default">{next.output || '(no output)'}</pre>
          <div className="mt-3 flex gap-2">
            <Button onClick={() => label.mutate({ reviewId: next.id, decision: 'approve' })} disabled={label.isPending}>
              <Check className="mr-1.5 h-3.5 w-3.5" />Good output
            </Button>
            <Button variant="outline" onClick={() => label.mutate({ reviewId: next.id, decision: 'reject' })} disabled={label.isPending}>
              <X className="mr-1.5 h-3.5 w-3.5" />Bad output
            </Button>
          </div>
          {labelError ? <p role="alert" className="mt-2 text-sm text-destructive">{labelError}</p> : null}
        </div>
      ) : (
        <p className="mt-4 text-sm text-text-muted">No trials are waiting for a label.</p>
      )}
    </Surface>
  );
}

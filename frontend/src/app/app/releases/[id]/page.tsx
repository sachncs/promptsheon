'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import {
  ArrowLeft, GitBranch, ShieldCheck, AlertCircle, Play, RotateCcw, FastForward, KeyRound, FlaskConical,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRequireSession } from '@/hooks/use-session';
import { releaseApi, approvalApi, auditApi, capabilityApi, evalApi, type ApprovalEntry, type AuditEntry, type EvalRun, type Release } from '@/lib/api';
import { canaryRuleFormOf, percentOf, readCanaryRuleForm, type CanaryRuleErrors, type CanaryRuleForm } from '@/lib/canary-rule';
import { armLeftOut, armPassRate, liveDecisionLabel, liveSamplingLine } from '@/lib/canary-live';
import { AUDIT_QUERY_ROOT, releaseAuditFilter, releaseAuditQueryKey } from '@/lib/release-audit';
import { auditActionLabel, auditActorLabel, auditEntryNote } from '@/lib/audit-entry';
import { PageHeader } from '@/components/brand/page-header';
import { Surface, SurfaceHeader } from '@/components/brand/surface';
import { StatusPill, statusKindOf } from '@/components/brand/status-pill';
import { StepRail, type Step } from '@/components/brand/step-rail';
import { Timeline } from '@/components/brand/timeline';
import { EmptyState } from '@/components/brand/empty-state';
import { QueryError } from '@/components/brand/query-error';
import { getErrorMessage } from '@/lib/errors';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/brand/tabs';
import { useToast } from '@/components/brand/toast';
import { PromotionChecks, promotionChecksKey, usePromotionChecks } from '@/components/release/promotion-checks';
import { useEvaluateRelease } from '@/components/release/use-evaluate-release';
import { SignReleaseDialog } from '@/components/release/sign-release-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

/** Longest rollback reason the server stores. */
const ROLLBACK_REASON_MAX = 500;

/** How often the release's evaluation runs are read again while one is running. */
const EVALUATION_POLL_MS = 3_000;

/** Whether one of the release's own evaluation runs is still running. */
function evaluationRunning(runs: readonly EvalRun[] | undefined): boolean {
  return runs?.some((run) => run.source === 'release' && run.status === 'running') ?? false;
}

const RAIL_STEPS: Step[] = [
  { id: 'draft', label: 'Draft', description: 'Initial capability manifest.', status: 'draft' },
  { id: 'review', label: 'Review', description: 'Awaiting approvals from a second pair of eyes.', status: 'review' },
  { id: 'approved', label: 'Approved', description: 'Maker-checker satisfied. Ready to route.', status: 'approved' },
  { id: 'canary', label: 'Canary', description: 'Weighted rollout. Eval scores are monitored.', status: 'canary' },
  { id: 'active', label: 'Active', description: 'Receiving 100% of production traffic.', status: 'active' },
  { id: 'rolled-back', label: 'Rolled back', description: 'Reverted to a prior stable release.', status: 'rolled-back' },
];

export default function ReleaseDetailPage() {
  const session = useRequireSession();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const qc = useQueryClient();
  const { toast } = useToast();
  const [canaryOpen, setCanaryOpen] = useState(false);
  const [ruleForm, setRuleForm] = useState<CanaryRuleForm>({ percent: '10', windowSeconds: '', segmentExpr: '', liveSamplePercent: '' });
  const [ruleErrors, setRuleErrors] = useState<CanaryRuleErrors>({});
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollbackReason, setRollbackReason] = useState('');
  const [rollbackReasonError, setRollbackReasonError] = useState<string | null>(null);
  const [signOpen, setSignOpen] = useState(false);
  const promotionChecks = usePromotionChecks(id);

  const release = useQuery({
    queryKey: ['release', id],
    queryFn: () => releaseApi.get(id).then((r) => r.data),
    enabled: Boolean(id),
  });

  const approvals = useQuery({
    queryKey: ['approvals', id],
    queryFn: (): Promise<ApprovalEntry[]> => approvalApi.list(id).then((r) => r.data.approvals),
    enabled: Boolean(id),
  });

  const audit = useQuery({
    queryKey: releaseAuditQueryKey(id),
    queryFn: () => auditApi.list(releaseAuditFilter(id)).then((r) => r.data),
    enabled: Boolean(id),
  });

  // The release a rollback would bring back, read when the dialog opens so it names the release that takes over.
  const rollbackTarget = useQuery({
    queryKey: ['release', id, 'rollback-target'],
    queryFn: () => releaseApi.rollbackTarget(id),
    enabled: Boolean(id) && rollbackOpen,
  });

  const capabilityId = release.data?.capabilityId;
  const capability = useQuery({
    queryKey: ['capability', capabilityId],
    queryFn: () => capabilityApi.get(capabilityId!).then((r) => r.data),
    enabled: Boolean(capabilityId),
  });

  // A canary's sampled live runs against its stable release's in its segment, as the rollback monitor reads them.
  const canaryLive = useQuery({
    queryKey: ['release-canary-live', id],
    queryFn: () => releaseApi.canaryLive(id),
    enabled: Boolean(id) && release.data?.status === 'canary',
    refetchInterval: 30_000,
  });

  // The release's own evaluation runs (one per dataset), read again while one runs; the same key as the approval page's.
  const evaluations = useQuery({
    queryKey: ['eval-runs', 'release', id],
    queryFn: () => evalApi.list(id).then((r) => r.data),
    enabled: Boolean(id),
    refetchInterval: (query) => (evaluationRunning(query.state.data) ? EVALUATION_POLL_MS : false),
  });
  const evaluating = evaluationRunning(evaluations.data);
  const evaluateRelease = useEvaluateRelease('Its runs are listed on the capability\'s Evaluations page; the promotion checks update when it finishes.');

  // When the evaluation finishes, the "passing evaluation" check may have changed: read the checks again.
  const wasEvaluating = useRef(false);
  useEffect(() => {
    if (wasEvaluating.current && !evaluating) void qc.invalidateQueries({ queryKey: promotionChecksKey(id) });
    wasEvaluating.current = evaluating;
  }, [evaluating, id, qc]);

  const currentStep = useMemo(() => {
    const s = release.data?.status ?? 'draft';
    const stepId = s === 'rolled_back' ? 'rolled-back' : s;
    if (RAIL_STEPS.some((step) => step.id === stepId)) return stepId;
    return 'draft';
  }, [release.data]);

  // Every transition appends to the audit log (and may change the capability's other releases), so those are read again too.
  const refreshRelease = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['release', id] }),
    qc.invalidateQueries({ queryKey: AUDIT_QUERY_ROOT }),
    qc.invalidateQueries({ queryKey: ['releases'] }),
  ]);

  const handleActivate = async () => {
    try {
      await releaseApi.transition(id, 'active');
      void refreshRelease();
      toast({ title: 'Release activated', variant: 'success', description: 'Now receiving 100% of production traffic.' });
    } catch (err) {
      toast({ title: 'Activate failed', variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  const handleTransition = async (to: 'review' | 'canary', label: string) => {
    try {
      await releaseApi.transition(id, to);
      void refreshRelease();
      toast({ title: `${label} started`, variant: 'success', description: `Release moved to ${to}.` });
    } catch (err) {
      toast({ title: `${label} failed`, variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  const openCanaryRule = (current: Release) => {
    setRuleForm(canaryRuleFormOf(current));
    setRuleErrors({});
    setCanaryOpen(true);
  };

  const editRule = (field: keyof CanaryRuleForm, value: string) => {
    setRuleForm((form) => ({ ...form, [field]: value }));
    setRuleErrors((errors) => ({ ...errors, [field]: undefined }));
  };

  const handleCanary = async () => {
    const read = readCanaryRuleForm(ruleForm);
    if (!read.ok) {
      setRuleErrors(read.errors);
      return;
    }
    try {
      await releaseApi.canaryRule(id, read.rule);
      setCanaryOpen(false);
      refreshRelease();
      toast({ title: `Canary rule saved: ${read.rule.percent}%`, variant: 'success', description: read.rule.segmentExpr ? 'Only matching requests can reach this canary.' : 'Every request can reach this canary.' });
    } catch (err) {
      toast({ title: 'Canary rule failed', variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  const openRollback = () => {
    setRollbackReason('');
    setRollbackReasonError(null);
    setRollbackOpen(true);
  };

  const handleRollback = async () => {
    const reason = rollbackReason.trim();
    if (!reason) {
      setRollbackReasonError('Say why this release is rolled back; the reason is kept in the audit log.');
      return;
    }
    try {
      const { data } = await releaseApi.rollback(id, reason);
      setRollbackOpen(false);
      void refreshRelease();
      void qc.invalidateQueries({ queryKey: ['release', data.reactivated.id] });
      toast({ title: 'Rolled back', variant: 'success', description: `v${data.reactivated.capabilityVersion} is active again in ${data.reactivated.environment}.` });
    } catch (err) {
      toast({ title: 'Rollback failed', variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  const handleAutoRollback = async () => {
    try {
      const assessment = await releaseApi.autoRollback(id);
      void refreshRelease();
      // "No rollback" is not a health verdict: the reason may be that no evaluation has finished yet.
      const outcome = {
        rolled_back: { title: 'Regression detected — rolled back', variant: 'warning' },
        rollback_failed: { title: 'Regression detected — rollback failed', variant: 'destructive' },
        no_action: { title: 'No rollback', variant: 'default' },
      } as const satisfies Record<typeof assessment.action, { title: string; variant: 'warning' | 'destructive' | 'default' }>;
      toast({ ...outcome[assessment.action], description: assessment.reason });
    } catch (err) {
      toast({ title: 'Canary assessment failed', variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  // Moves a release in review whose every promotion gate is met to approved; the server re-checks the gates.
  const handleApprove = async () => {
    try {
      await releaseApi.transition(id, 'approved');
      void refreshRelease();
      toast({ title: 'Release approved', variant: 'success', description: 'Start the canary when you are ready to route traffic.' });
    } catch (err) {
      void refreshRelease();
      toast({ title: 'Approve failed', variant: 'destructive', description: getErrorMessage(err) });
    }
  };

  if (!session) return null;
  if (release.isLoading) return <div className="text-text-muted text-sm">Loading release…</div>;
  if (release.isError) return <QueryError message={release.error} onRetry={() => void release.refetch()} />;
  if (!release.data) {
    return (
      <EmptyState
        icon={GitBranch}
        title="Release not found"
        description="The release may have been removed or the link is stale."
        action={
          <Link href="/app/releases">
            <Button variant="outline"><ArrowLeft className="mr-1.5 h-3.5 w-3.5" />Back to releases</Button>
          </Link>
        }
      />
    );
  }

  const r: Release = release.data;

  const releaseStatus = r.status;
  const isTerminal = releaseStatus === 'rolled_back';
  const canaryOrActive = releaseStatus === 'canary' || releaseStatus === 'active';
  const readyToApprove = releaseStatus === 'review' && promotionChecks.data?.blockedBy === null;
  const capabilityName = capability.data?.name ?? 'Capability';
  const capabilityHref = `/app/capabilities/${encodeURIComponent(r.capabilityId)}`;

  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <Link href="/app/releases" className="inline-flex items-center gap-1.5 text-text-muted hover:text-text-default">
            <ArrowLeft className="h-3 w-3" />Releases
          </Link>
          <Link href={capabilityHref} className="text-brand-highlight hover:underline">
            Open {capability.data?.name ?? 'the capability'}
          </Link>
        </div>
        <PageHeader
          eyebrow={`Release · ${r.environment ?? 'production'}`}
          title={`${capabilityName} v${r.capabilityVersion}`}
          subtitle="Governed progression through draft → review → approved → canary → active. A rollback brings back the previous release in one step."
          actions={
            <div className="flex items-center gap-2">
              <StatusPill kind={statusKindOf(releaseStatus, 'draft')} label={releaseStatus} />
            </div>
          }
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Surface>
          <SurfaceHeader title="Release path" description="Where this release is in the state machine." />
          <StepRail steps={RAIL_STEPS} current={currentStep} className="mt-3" />
          <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border-subtle pt-4">
            {releaseStatus === 'draft' && (
              <Button size="sm" onClick={() => void handleTransition('review', 'Review')}>
                <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />Send to review
              </Button>
            )}
            {releaseStatus === 'review' && (
              <Button size="sm" onClick={() => void handleApprove()} disabled={!readyToApprove}>
                <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />Approve release
              </Button>
            )}
            {releaseStatus === 'review' && (
              <Link href={`/app/approvals/${id}`}>
                <Button size="sm" variant="outline">Open approvals</Button>
              </Link>
            )}
            {releaseStatus === 'approved' && (
              <Button size="sm" onClick={() => void handleTransition('canary', 'Canary')}>
                <FastForward className="mr-1.5 h-3.5 w-3.5" />Start canary
              </Button>
            )}
            {releaseStatus === 'canary' && (
              <Button size="sm" onClick={handleActivate}>
                <Play className="mr-1.5 h-3.5 w-3.5" />Activate
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => openCanaryRule(r)} disabled={!canaryOrActive || isTerminal}>
              <FastForward className="mr-1.5 h-3.5 w-3.5" />Canary {r.canaryPercent ?? 10}%
            </Button>
            <Button size="sm" variant="outline" onClick={openRollback} disabled={!canaryOrActive || isTerminal}>
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" />Roll back
            </Button>
          </div>
          <div className="mt-5 border-t border-border-subtle pt-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-text-subtle">Promotion checks</div>
            <div className="mt-3">
              <PromotionChecks releaseId={id} />
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
              <Link href={`${capabilityHref}/eval`} className="mr-auto text-xs text-brand-highlight hover:underline">
                Evaluation runs
              </Link>
              <Button
                size="sm"
                variant="outline"
                onClick={() => evaluateRelease.mutate(id)}
                disabled={isTerminal || evaluating || evaluateRelease.isPending}
              >
                <FlaskConical className="mr-1.5 h-3.5 w-3.5" />
                {evaluating ? 'Evaluating…' : evaluateRelease.isPending ? 'Starting…' : 'Evaluate release'}
              </Button>
              <Button size="sm" variant="outline" onClick={() => setSignOpen(true)} disabled={isTerminal}>
                <KeyRound className="mr-1.5 h-3.5 w-3.5" />{r.signature ? 'Replace signature' : 'Sign release'}
              </Button>
            </div>
          </div>
        </Surface>
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="approvals">Approvals</TabsTrigger>
          <TabsTrigger value="canary">Canary</TabsTrigger>
          <TabsTrigger value="audit">Audit</TabsTrigger>
        </TabsList>

        <TabsContent value="overview">
          <Surface>
            <SurfaceHeader title="Identity" />
            <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Capability</dt>
                <dd className="mt-1 text-text-default">
                  <Link href={capabilityHref} className="text-brand-highlight hover:underline">
                    {capability.data?.name ?? r.capabilityId}
                  </Link>
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Version</dt>
                <dd className="mt-1 font-mono text-xs text-text-default">v{r.capabilityVersion}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Environment</dt>
                <dd className="mt-1 text-text-default">{r.environment}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">State</dt>
                <dd className="mt-1"><StatusPill kind={statusKindOf(releaseStatus, 'draft')} label={releaseStatus} /></dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Release signature</dt>
                <dd className="mt-1">
                  <StatusPill
                    kind={r.signature && r.signedKeyId ? 'approved' : 'warning'}
                    label={r.signature && r.signedKeyId ? 'signed' : 'unsigned — signing required'}
                  />
                </dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Updated</dt>
                <dd className="mt-1 text-text-default">—</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wider text-text-subtle">Created</dt>
                <dd className="mt-1 text-text-default">{r.createdAt ? new Date(r.createdAt).toLocaleString() : '—'}</dd>
              </div>
            </dl>
          </Surface>
        </TabsContent>

        <TabsContent value="approvals">
          <Surface>
            <SurfaceHeader title="Approvals" description="Maker-checker coverage on this release." />
            {approvals.isError ? (
              <QueryError message={approvals.error} onRetry={() => void approvals.refetch()} />
            ) : approvals.data?.length ? (
              <ul className="space-y-3">
                {approvals.data.map((a) => (
                  <li key={`${a.userId}-${a.createdAt}`} className="flex items-start gap-3">
                    <ShieldCheck aria-hidden="true" className={`mt-0.5 h-4 w-4 ${a.vote === 'approve' ? 'text-success' : 'text-destructive'}`} />
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-text-strong">{auditActorLabel({ userId: a.userId, actorName: a.voterName })}</div>
                      <div className="text-xs text-text-muted">
                        {a.vote === 'approve' ? 'Approved' : 'Rejected'} · <time dateTime={a.createdAt}>{new Date(a.createdAt).toLocaleString()}</time>
                      </div>
                      {a.comment ? <p className="mt-1 text-sm text-text-default">{a.comment}</p> : null}
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                icon={AlertCircle}
                title="No approvals yet"
                description="When a second reviewer signs off, the approval will be shown here."
              />
            )}
          </Surface>
        </TabsContent>

        <TabsContent value="canary">
          <Surface>
            <SurfaceHeader title="Canary" description="Weighted traffic split for this release." />
            {(() => {
              const pct = Number(r.canaryPercent ?? 0);
              return (
                <div className="space-y-4">
                  <div className="flex items-baseline justify-between">
                    <div className="font-mono text-3xl font-semibold text-text-strong">{pct}%</div>
                    <div className="text-xs text-text-muted">of its segment&apos;s traffic</div>
                  </div>
                  <div className="h-3 overflow-hidden rounded-full bg-surface-2">
                    <div className="h-full bg-brand" style={{ width: `${pct}%` }} />
                  </div>
                  <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                    <dt className="text-text-subtle">Segment</dt>
                    <dd className="font-mono text-text-strong break-all">{r.canarySegmentExpr ?? 'every request'}</dd>
                    <dt className="text-text-subtle">Evaluation window</dt>
                    <dd className="font-mono text-text-strong">{r.canaryWindowSeconds ? `last ${r.canaryWindowSeconds}s` : 'newest evaluation, however old'}</dd>
                    <dt className="text-text-subtle">Live sample rate</dt>
                    <dd className="font-mono text-text-strong" data-testid="canary-live-sample-rate">
                      {percentOf(r.canaryLiveSampleRate)}%{r.canaryLiveSampleRate == null ? ' (default)' : ''}
                    </dd>
                  </dl>
                  {releaseStatus === 'canary' && (
                    <section aria-labelledby="canary-live-heading" className="space-y-2 rounded-md border border-border-subtle p-3" data-testid="canary-live">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 id="canary-live-heading" className="text-sm font-medium text-text-strong">Live traffic against the stable release</h3>
                        {canaryLive.data && (() => {
                          const { label, tone } = liveDecisionLabel(canaryLive.data.decision);
                          return <StatusPill kind={tone} label={label} />;
                        })()}
                      </div>
                      {canaryLive.isError ? (
                        <QueryError message={canaryLive.error} onRetry={() => void canaryLive.refetch()} />
                      ) : canaryLive.data ? (
                        <>
                          <p className="text-xs text-text-muted">{liveSamplingLine(canaryLive.data)}</p>
                          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                            <dt className="text-text-subtle">Canary</dt>
                            <dd className="text-text-strong">{armPassRate(canaryLive.data.canary)}{armLeftOut(canaryLive.data.canary) ? ` · ${armLeftOut(canaryLive.data.canary)}` : ''}</dd>
                            <dt className="text-text-subtle">Stable, same segment</dt>
                            <dd className="text-text-strong">{armPassRate(canaryLive.data.stable)}{armLeftOut(canaryLive.data.stable) ? ` · ${armLeftOut(canaryLive.data.stable)}` : ''}</dd>
                            <dt className="text-text-subtle">Scoring cost</dt>
                            <dd className="font-mono text-text-strong">${(canaryLive.data.canary.costUsd + canaryLive.data.stable.costUsd).toFixed(4)}</dd>
                          </dl>
                          <p className="text-xs text-text-muted">{canaryLive.data.evidence}</p>
                        </>
                      ) : (
                        <p className="text-xs text-text-muted">Reading live traffic…</p>
                      )}
                    </section>
                  )}
                  <p className="text-sm text-text-muted leading-relaxed">
                    While this release is a canary, requests to its active release that match the segment are
                    sent to it at this percentage; other requests stay on the active release. Rollback and
                    rotation judge it on its own evaluation runs that finished within the window, and on a sample
                    of its live runs scored against the active release&apos;s runs for the same segment: a canary
                    whose live runs score worse is rolled back, even before an evaluation finishes.
                  </p>
                  <Button size="sm" variant="outline" onClick={handleAutoRollback} disabled={isTerminal || (releaseStatus !== 'canary' && releaseStatus !== 'active')}>
                    <AlertCircle className="mr-1.5 h-3.5 w-3.5" />Assess health &amp; auto-rollback
                  </Button>
                </div>
              );
            })()}
          </Surface>
        </TabsContent>

        <TabsContent value="audit">
          <Surface>
            <SurfaceHeader title="Lifecycle" description="Append-only audit events for this release, each approver's vote included." />
            {audit.isError ? (
              <QueryError message={audit.error} onRetry={() => void audit.refetch()} />
            ) : audit.data?.length ? (
              <Timeline
                entries={audit.data.map((a: AuditEntry) => ({
                  id: a.id,
                  title: auditActionLabel(a.action),
                  description: auditEntryNote(a.details) ?? undefined,
                  actor: auditActorLabel(a),
                  timestamp: new Date(a.timestamp).toLocaleString(),
                  tone: auditTone(a.action),
                }))}
              />
            ) : (
              <EmptyState icon={AlertCircle} title="No lifecycle events yet" description="State transitions are appended to the audit chain." />
            )}
          </Surface>
        </TabsContent>
      </Tabs>

      <Dialog open={canaryOpen} onOpenChange={setCanaryOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Canary rule</DialogTitle>
            <DialogDescription>
              Which requests this canary may serve, what share of them, and how recent the evaluations it is judged on must be.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleCanary();
            }}
          >
            <CanaryRuleField id="release-canary-percent" label="Percent" error={ruleErrors.percent}
              hint="Share of matching requests sent to this canary, 0-100.">
              <Input id="release-canary-percent" type="number" min={0} max={100} inputMode="numeric"
                value={ruleForm.percent} onChange={(e) => editRule('percent', e.target.value)}
                aria-invalid={Boolean(ruleErrors.percent)} aria-describedby="release-canary-percent-note" className="font-mono" />
            </CanaryRuleField>
            <CanaryRuleField id="release-canary-window" label="Evaluation window (seconds)" error={ruleErrors.windowSeconds}
              hint="Judge rollback and rotation only on evaluations that finished this recently. Blank: the newest, however old.">
              <Input id="release-canary-window" type="number" min={1} inputMode="numeric" placeholder="none"
                value={ruleForm.windowSeconds} onChange={(e) => editRule('windowSeconds', e.target.value)}
                aria-invalid={Boolean(ruleErrors.windowSeconds)} aria-describedby="release-canary-window-note" className="font-mono" />
            </CanaryRuleField>
            <CanaryRuleField id="release-canary-segment" label="Segment" error={ruleErrors.segmentExpr}
              hint='e.g. header.x-segment-cohort == "beta" or user in ["u1", "u2"]. Blank: every request.'>
              <Input id="release-canary-segment" placeholder="every request"
                value={ruleForm.segmentExpr} onChange={(e) => editRule('segmentExpr', e.target.value)}
                aria-invalid={Boolean(ruleErrors.segmentExpr)} aria-describedby="release-canary-segment-note" className="font-mono" />
            </CanaryRuleField>
            <CanaryRuleField id="release-canary-live-sample" label="Live sample (percent)" error={ruleErrors.liveSamplePercent}
              hint={`Share of live runs, and of the active release's runs in the segment, scored with the release's scorers; each judged score is a model call. Blank: the default ${percentOf(null)}%. 0: off.`}>
              <Input id="release-canary-live-sample" type="number" min={0} max={100} step="0.01" inputMode="decimal" placeholder={`${percentOf(null)}`}
                value={ruleForm.liveSamplePercent} onChange={(e) => editRule('liveSamplePercent', e.target.value)}
                aria-invalid={Boolean(ruleErrors.liveSamplePercent)} aria-describedby="release-canary-live-sample-note" className="font-mono" />
            </CanaryRuleField>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCanaryOpen(false)}>Cancel</Button>
              <Button type="submit">Save rule</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={rollbackOpen} onOpenChange={setRollbackOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Roll back {capabilityName} v{r.capabilityVersion}</DialogTitle>
            <DialogDescription>
              This release stops serving and the release below takes over, in one step. The rollback and its reason are
              recorded in the audit log.
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void handleRollback();
            }}
          >
            <div className="rounded-md border border-border-subtle bg-surface-2/40 px-3 py-2 text-sm" data-testid="rollback-target">
              <div className="text-xs uppercase tracking-wider text-text-subtle">Takes over</div>
              {rollbackTarget.isError ? (
                <QueryError message={rollbackTarget.error} onRetry={() => void rollbackTarget.refetch()} />
              ) : rollbackTarget.isPending ? (
                <p className="mt-1 text-text-muted">Finding the release that takes over…</p>
              ) : rollbackTarget.data ? (
                <p className="mt-1 text-text-strong">
                  <Link href={`/app/releases/${encodeURIComponent(rollbackTarget.data.id)}`} className="text-brand-highlight hover:underline">
                    {capabilityName} v{rollbackTarget.data.capabilityVersion}
                  </Link>{' '}
                  in {rollbackTarget.data.environment}
                </p>
              ) : (
                <p className="mt-1 text-text-muted">
                  No earlier release of {capabilityName} in {r.environment} can take over, so this release cannot be rolled back.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <label htmlFor="release-rollback-reason" className="text-xs uppercase tracking-wider text-text-subtle">Reason</label>
              <Textarea
                id="release-rollback-reason"
                rows={3}
                maxLength={ROLLBACK_REASON_MAX}
                required
                aria-required="true"
                aria-invalid={Boolean(rollbackReasonError)}
                aria-describedby="release-rollback-reason-note"
                placeholder="e.g. error rate doubled after the canary"
                value={rollbackReason}
                onChange={(event) => {
                  setRollbackReason(event.target.value);
                  setRollbackReasonError(null);
                }}
              />
              <p
                id="release-rollback-reason-note"
                className={rollbackReasonError ? 'text-xs text-destructive' : 'text-xs text-text-muted'}
                role={rollbackReasonError ? 'alert' : undefined}
              >
                {rollbackReasonError ?? 'Required. Kept with the rollback in the audit log.'}
              </p>
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRollbackOpen(false)}>Cancel</Button>
              <Button type="submit" variant="destructive" disabled={!rollbackTarget.data}>
                <RotateCcw className="mr-1.5 h-3.5 w-3.5" />Roll back
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <SignReleaseDialog releaseId={id} open={signOpen} onOpenChange={setSignOpen} onSigned={refreshRelease} />
    </div>
  );
}

/** One field of the canary rule form, with its hint or, once it is wrong, what to fix. */
function CanaryRuleField({ id, label, hint, error, children }: { id: string; label: string; hint: string; error: string | undefined; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs uppercase tracking-wider text-text-subtle">{label}</label>
      {children}
      <p id={`${id}-note`} className={error ? 'text-xs text-destructive' : 'text-xs text-text-muted'} role={error ? 'alert' : undefined}>
        {error ?? hint}
      </p>
    </div>
  );
}

/** The tone of a release audit entry: votes and activations read as good news, rejections and rollbacks as warnings. */
function auditTone(action: string): 'info' | 'success' | 'warning' | 'danger' {
  if (action === 'release.vote.approve' || action === 'release.approved' || action === 'release.active') return 'success';
  if (action === 'release.vote.reject') return 'danger';
  if (action === 'release.rollback' || action === 'release.auto_rollback' || action === 'release.rolled_back') return 'warning';
  return 'info';
}

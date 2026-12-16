import { describeCanarySegmentError, parseCanarySegment } from '@promptsheon/shared/canary-segment';
import { CANARY_WINDOW_MAX_SECONDS } from '@promptsheon/shared/validation';

/** The canary rule form's fields, as typed. */
export interface CanaryRuleForm {
  percent: string;
  windowSeconds: string;
  segmentExpr: string;
}

/** A canary rule as `PUT /api/releases/:id/canary-rule` takes it; null clears a window or segment. */
export interface CanaryRule {
  percent: number;
  windowSeconds: number | null;
  segmentExpr: string | null;
}

/** The form's fields that are wrong, each with what to do about it. */
export type CanaryRuleErrors = Partial<Record<keyof CanaryRuleForm, string>>;

/** The form filled in with a release's stored rule. */
export function canaryRuleFormOf(release: { canaryPercent: number; canaryWindowSeconds?: number | null | undefined; canarySegmentExpr?: string | null | undefined }): CanaryRuleForm {
  return {
    percent: String(release.canaryPercent),
    windowSeconds: release.canaryWindowSeconds == null ? '' : String(release.canaryWindowSeconds),
    segmentExpr: release.canarySegmentExpr ?? '',
  };
}

const WHOLE_NUMBER = /^\d+$/;

/**
 * Reads the form into the rule to send, or says what is wrong with each field. A blank window
 * judges on the newest evaluation however old; a blank segment targets every request. The
 * segment is checked with the same parser the server uses, so the message is the server's.
 */
export function readCanaryRuleForm(form: CanaryRuleForm): { ok: true; rule: CanaryRule } | { ok: false; errors: CanaryRuleErrors } {
  const errors: CanaryRuleErrors = {};
  const percentText = form.percent.trim();
  const percent = Number(percentText);
  if (!WHOLE_NUMBER.test(percentText) || percent > 100) errors.percent = 'Enter a whole number from 0 to 100.';

  const windowText = form.windowSeconds.trim();
  const windowSeconds = windowText === '' ? null : Number(windowText);
  if (windowSeconds !== null && (!WHOLE_NUMBER.test(windowText) || windowSeconds < 1 || windowSeconds > CANARY_WINDOW_MAX_SECONDS)) {
    errors.windowSeconds = `Enter whole seconds from 1 to ${CANARY_WINDOW_MAX_SECONDS} (30 days), or leave it blank to judge on the newest evaluation.`;
  }

  const segmentText = form.segmentExpr.trim();
  let segmentExpr: string | null = null;
  if (segmentText !== '') {
    const parsed = parseCanarySegment(segmentText);
    if (parsed.ok) segmentExpr = segmentText;
    else errors.segmentExpr = `Invalid segment: ${describeCanarySegmentError(parsed)}.`;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, rule: { percent, windowSeconds, segmentExpr } };
}

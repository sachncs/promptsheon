import { describeCanarySegmentError, parseCanarySegment } from '@promptsheon/shared/canary-segment';
import { CANARY_WINDOW_MAX_SECONDS, DEFAULT_CANARY_LIVE_SAMPLE_RATE } from '@promptsheon/shared/validation';

/** The canary rule form's fields, as typed. */
export interface CanaryRuleForm {
  percent: string;
  windowSeconds: string;
  segmentExpr: string;
  /** The share of live runs scored, in percent; blank for the default. */
  liveSamplePercent: string;
}

/**
 * A canary rule as `PUT /api/releases/:id/canary-rule` takes it; null clears a window or
 * segment, and a null live sample rate samples at the server's default.
 */
export interface CanaryRule {
  percent: number;
  windowSeconds: number | null;
  segmentExpr: string | null;
  liveSampleRate: number | null;
}

/** The form's fields that are wrong, each with what to do about it. */
export type CanaryRuleErrors = Partial<Record<keyof CanaryRuleForm, string>>;

/** The form filled in with a release's stored rule. */
export function canaryRuleFormOf(release: {
  canaryPercent: number;
  canaryWindowSeconds?: number | null | undefined;
  canarySegmentExpr?: string | null | undefined;
  canaryLiveSampleRate?: number | null | undefined;
}): CanaryRuleForm {
  return {
    percent: String(release.canaryPercent),
    windowSeconds: release.canaryWindowSeconds == null ? '' : String(release.canaryWindowSeconds),
    segmentExpr: release.canarySegmentExpr ?? '',
    liveSamplePercent: release.canaryLiveSampleRate == null ? '' : String(percentOf(release.canaryLiveSampleRate)),
  };
}

/**
 * A live sample rate (0-1) as the percent shown, to at most two decimals: `0.05` reads `5`, and a
 * rule with no rate reads as the default the server samples at.
 */
export function percentOf(rate: number | null | undefined): number {
  return Math.round((rate ?? DEFAULT_CANARY_LIVE_SAMPLE_RATE) * 10_000) / 100;
}

const WHOLE_NUMBER = /^\d+$/;
/** A percent with at most two decimals. */
const PERCENT = /^\d+(\.\d{1,2})?$/;

/**
 * Reads the form into the rule to send, or says what is wrong with each field. A blank window
 * judges on the newest evaluation however old; a blank segment targets every request; a blank
 * live sample share samples at the default, and 0 turns live scoring off. The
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

  const sampleText = form.liveSamplePercent.trim();
  const samplePercent = sampleText === '' ? null : Number(sampleText);
  if (samplePercent !== null && (!PERCENT.test(sampleText) || samplePercent > 100)) {
    errors.liveSamplePercent = `Enter a share from 0 to 100 percent (at most two decimals), or leave it blank for the default ${percentOf(null)}%.`;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, rule: { percent, windowSeconds, segmentExpr, liveSampleRate: samplePercent === null ? null : samplePercent / 100 } };
}

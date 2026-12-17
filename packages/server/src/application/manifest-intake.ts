import type { ZodIssue } from 'zod';
import { ManifestSchema, mergeDraftManifest, type Manifest } from '@promptsheon/shared';
import type { Finding, PromptVerdict } from '../repos/prompt-scan.js';
import { scan } from '../security/prompt-scanner.js';
import { authoredText } from '../security/authored-text.js';

/** The security scan of an accepted manifest: its verdict (never `block`) and findings. */
export interface ManifestSecurity {
  verdict: PromptVerdict;
  findings: Finding[];
}

/**
 * What {@link takeInManifest} made of a manifest body: the validated manifest
 * and its scan, or why it was refused.
 */
export type ManifestIntake =
  | { ok: true; manifest: Manifest; security: ManifestSecurity }
  | { ok: false; refusal: 'not-an-object' }
  | { ok: false; refusal: 'invalid'; issues: ZodIssue[] }
  | { ok: false; refusal: 'blocked'; findings: Finding[] };

/**
 * The one gate a manifest passes before it is stored, whoever sends it:
 * `POST /api/manifests`, its dry-run `POST /api/manifests/validate`, and a
 * repository merge that changes a capability's bound file. Fills a draft's
 * missing defaults, validates it against {@link ManifestSchema}, then runs the
 * prompt security scan over every authored value; a `block` verdict refuses it.
 */
export function takeInManifest(body: unknown): ManifestIntake {
  let merged: Record<string, unknown>;
  try {
    merged = mergeDraftManifest(body);
  } catch {
    return { ok: false, refusal: 'not-an-object' };
  }
  const parsed = ManifestSchema.safeParse(merged);
  if (!parsed.success) return { ok: false, refusal: 'invalid', issues: parsed.error.issues };
  const security = scan({ text: authoredText(parsed.data) });
  if (security.verdict === 'block') return { ok: false, refusal: 'blocked', findings: security.findings };
  return { ok: true, manifest: parsed.data, security };
}

/** How many validation issues or scan findings a refusal sentence names before summarising the rest. */
const MAX_REASONS_SHOWN = 3;

/** The refused intake's reason in one sentence, for a person reading why their change was not taken. */
export function intakeRefusalSentence(intake: Exclude<ManifestIntake, { ok: true }>): string {
  switch (intake.refusal) {
    case 'not-an-object':
      return 'it is not a JSON object';
    case 'invalid': {
      const shown = intake.issues.slice(0, MAX_REASONS_SHOWN).map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : 'manifest'}: ${issue.message}`);
      const more = intake.issues.length - shown.length;
      return `it is not a valid manifest (${shown.join('; ')}${more > 0 ? `; and ${more} more` : ''})`;
    }
    case 'blocked': {
      const blocking = intake.findings.filter((finding) => finding.severity === 'block').slice(0, MAX_REASONS_SHOWN).map((finding) => finding.message);
      return `the security scan blocked it (${blocking.join('; ')})`;
    }
  }
}

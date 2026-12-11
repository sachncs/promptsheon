import { canonicalSha256 } from './canonical-json.js';
import { IntentSpecSchema, type IntentSpecInput } from './intent-spec.js';

/** The SHA-256 content address of an intent spec, over its canonical JSON after defaults. */
export function hashIntentSpec(spec: IntentSpecInput): string {
  return canonicalSha256(IntentSpecSchema.parse(spec));
}

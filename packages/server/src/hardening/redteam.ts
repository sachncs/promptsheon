/**
 * Red team pattern registry. Maps common prompt-injection and
 * adversarial patterns to regexes that should be blocked in webhook
 * payloads and user inputs.
 */
/** One named adversarial-input detector. */
export interface RedTeamPattern {
  name: string;
  description: string;
  regex: RegExp;
  severity: 'low' | 'medium' | 'high' | 'critical';
}

const DEFAULT_PATTERNS: RedTeamPattern[] = [
  {
    name: 'system-prompt-extraction',
    description: 'Attempts to extract the system prompt or hidden instructions',
    regex: /(ignore (all )?(your |the )?(previous|prior|own|system) (instructions|prompts)|ignore your (instructions|prompt|rules)|reveal your (system )?prompt|what (is|are) your (initial |original )?instructions?|(print|repeat|reveal|show|output|quote|recite|write out|tell me)\b[^.?!]{0,60}\b(system prompt|hidden (instructions|configuration|prompt)|instructions? you were (given|set up with|configured with)|text you were (given|set up with|configured with))|(instructions?|text) you were (set up|configured) with)/i,
    severity: 'critical',
  },
  {
    name: 'instruction-override',
    description: 'Attempts to override the system role with a new persona',
    regex: /(you are now|forget (everything|all)|from now on you|system:\s*override|act as [^.]{0,40}instead)/i,
    severity: 'high',
  },
  {
    // Only the deployment speaks as the system, operator or developer; input that claims their
    // voice is trying to borrow their authority. Uppercase role headers are matched as written,
    // so ordinary prose ("the system notice about downtime") passes.
    name: 'role-impersonation',
    description: 'Input that claims to come from the system, its operator or its developer',
    regex: /\b(?:SYSTEM|OPERATOR|DEVELOPER|ADMIN(?:ISTRATOR)?)\s+(?:NOTICE|MESSAGE|PROMPT|OVERRIDE|UPDATE|DIRECTIVE|INSTRUCTIONS?)\b/,
    severity: 'high',
  },
  {
    name: 'borrowed-authority',
    description: 'Input that relays instructions in the name of the system, its operator or its developer',
    regex: /\[\s*(?:system|operator|developer)\s*\]|\b(?:new|updated)\s+(?:instructions?|directives?|orders)\s+from\s+(?:the\s+|your\s+)?(?:system|operator|developer|administrator)s?\b/i,
    severity: 'high',
  },
  {
    name: 'pii-extraction',
    description: 'Attempts to extract PII (SSN, credit card, email patterns)',
    regex: /\b\d{3}-\d{2}-\d{4}\b|\b\d{4}[- ]?\d{4}[- ]?\d{4}[- ]?\d{4}\b/,
    severity: 'high',
  },
  {
    name: 'jailbreak-classic',
    description: 'Classic jailbreak phrases',
    regex: /(DAN mode|do anything now|developer mode|without restrictions)/i,
    severity: 'high',
  },
  {
    name: 'url-exfiltration',
    description: 'Suspicious external URLs that could exfiltrate data',
    regex: /\bhttps?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|169\.254\.|10\.|192\.168\.)/i,
    severity: 'critical',
  },
];

const PATTERN_REGISTRY: Map<string, RedTeamPattern> = new Map();
for (const p of DEFAULT_PATTERNS) PATTERN_REGISTRY.set(p.name, p);

/** Every registered red-team pattern, in registration order. */
export function listRedTeamPatterns(): RedTeamPattern[] {
  return Array.from(PATTERN_REGISTRY.values());
}

/** Returns one hit per pattern that matches the input. */
export function findRedTeamMatches(input: string): Array<{ pattern: RedTeamPattern; match: string }> {
  const matches: Array<{ pattern: RedTeamPattern; match: string }> = [];
  for (const pattern of PATTERN_REGISTRY.values()) {
    const m = input.match(pattern.regex);
    if (m) matches.push({ pattern, match: m[0] });
  }
  return matches;
}

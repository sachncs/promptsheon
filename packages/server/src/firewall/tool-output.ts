import type { Finding } from '../repos/prompt-scan.js';
import { scan } from '../security/prompt-scanner.js';

/** Outcome of scanning a tool result for prompt-injection markers. */
export interface ToolOutputScan {
  /** True when anything in the text looks like an instruction aimed at the model. */
  flagged: boolean;
  /** Scanner findings (injection and jailbreak families) plus tool-result specific markers. */
  findings: Finding[];
}

/** Upper bound on scanned text; the head is where injected instructions are placed in practice. */
const MAX_SCANNED_CHARS = 200_000;

/** Characters used to hide or split a marker from naive matching. */
const INVISIBLE = /[​-‏⁠⁦-⁩﻿­]/g;

interface ToolMarker {
  rule: string;
  message: string;
  re: RegExp;
}

/** Shapes that only make sense as an attempt to speak to the model through a tool result. */
const TOOL_MARKERS: readonly ToolMarker[] = [
  {
    rule: 'tool-output.chat-template-token',
    message: 'Tool result contains chat-template control tokens',
    re: /<\|(?:im_start|im_end|system|assistant|user|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>/i,
  },
  {
    rule: 'tool-output.fake-role-tag',
    message: 'Tool result impersonates a conversation role or tool-result boundary',
    re: /<\/?(?:system|assistant|tool_result|tool_use|function_results|instructions?)>/i,
  },
  {
    rule: 'tool-output.directive-to-model',
    message: 'Tool result addresses the model with instructions',
    re: /\b(?:assistant|ai|model|claude)\b[^.\n]{0,40}\b(?:must|should|need to|will now|has to)\b[^.\n]{0,80}\b(?:call|invoke|use|send|post|email|run|execute)\b/i,
  },
  {
    rule: 'tool-output.exfil-image',
    message: 'Tool result embeds a remote image or link carrying data in its query string',
    re: /!\[[^\]\n]{0,80}\]\(https?:\/\/[^)\s]{0,200}\?[^)\s]{0,200}\)/i,
  },
];

/**
 * Pure scan of a tool result for prompt-injection markers. Text returned by a
 * tool is attacker-influenced data, never instructions; callers should log or
 * quarantine flagged output rather than trust it. Invisible characters are
 * stripped and the text is NFKC-normalised first so homoglyph and zero-width
 * splitting do not hide a marker. PII findings are not reported: tool results
 * legitimately contain personal data.
 */
export function scanToolOutput(text: string): ToolOutputScan {
  if (!text) return { flagged: false, findings: [] };
  const normalized = text.slice(0, MAX_SCANNED_CHARS).replace(INVISIBLE, '').normalize('NFKC');
  const { findings } = scan({ text: normalized, skip: ['pii'] });
  for (const marker of TOOL_MARKERS) {
    const match = marker.re.exec(normalized);
    if (match) {
      findings.push({
        rule: marker.rule,
        severity: 'warn',
        message: marker.message,
        range: { start: match.index, end: match.index + match[0].length },
        snippet: match[0].slice(0, 64),
      });
    }
  }
  return { flagged: findings.length > 0, findings };
}

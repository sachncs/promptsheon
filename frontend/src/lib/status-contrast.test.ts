// Proves the status colours read at WCAG AA as text on their own tints (status pills, badges),
// in the light and the dark theme, on every surface a pill sits on.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { blend, contrastRatio, oklchToSrgb, parseOklch, type Oklch } from './color-contrast.ts';

const GLOBALS_CSS = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');

/** WCAG 1.4.3's minimum for small text. */
const AA_SMALL_TEXT = 4.5;
/** The strongest tint a status colour is drawn on behind its own text (`bg-success/20`). */
const STRONGEST_TINT = 0.2;
const TINTS = [0, 0.05, 0.1, 0.15, STRONGEST_TINT];
const STATUS_TOKENS = ['success', 'warning', 'info', 'destructive'] as const;
const SURFACE_TOKENS = ['surface-0', 'surface-1', 'surface-2'] as const;

/** The `--name: oklch(...)` declarations of the first block opened by `selector`. */
function themeTokens(selector: string): Map<string, Oklch> {
  const start = GLOBALS_CSS.indexOf(`${selector} {`);
  assert.ok(start >= 0, `globals.css has no ${selector} block`);
  const block = GLOBALS_CSS.slice(start, GLOBALS_CSS.indexOf('\n}', start));
  const tokens = new Map<string, Oklch>();
  for (const match of block.matchAll(/--([\w-]+):\s*(oklch\([^)]*\))/g)) {
    const color = parseOklch(match[2] ?? '');
    if (match[1] && color) tokens.set(match[1], color);
  }
  return tokens;
}

function token(tokens: Map<string, Oklch>, name: string): Oklch {
  const value = tokens.get(name);
  assert.ok(value, `missing --${name}`);
  return value;
}

for (const [theme, selector] of [['light', ':root'], ['dark', '.dark']] as const) {
  describe(`status colours, ${theme} theme`, () => {
    const tokens = themeTokens(selector);
    for (const status of STATUS_TOKENS) {
      it(`--${status} holds ${AA_SMALL_TEXT}:1 as text on its own tints of up to ${STRONGEST_TINT * 100}%`, () => {
        const text = oklchToSrgb(token(tokens, status));
        for (const surface of SURFACE_TOKENS) {
          const background = oklchToSrgb(token(tokens, surface));
          for (const tint of TINTS) {
            const ratio = contrastRatio(text, blend(text, background, tint));
            assert.ok(ratio >= AA_SMALL_TEXT, `--${status} on a ${tint * 100}% tint over --${surface}: ${ratio.toFixed(2)}:1`);
          }
        }
      });
    }
  });
}

describe('contrastRatio', () => {
  it('measures black on white at 21:1 and a colour on itself at 1:1', () => {
    assert.equal(contrastRatio([0, 0, 0], [1, 1, 1]).toFixed(1), '21.0');
    assert.equal(contrastRatio([0.3, 0.5, 0.7], [0.3, 0.5, 0.7]), 1);
  });
});

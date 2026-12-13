import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

/** The axe rule tags for WCAG 2.0, 2.1 and 2.2 at levels A and AA. */
const WCAG_22_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

/**
 * Elements the scan leaves out. Each is a development tool that is not part
 * of the shipped page, never a product element.
 */
const EXCLUDED_SELECTORS = [
  // `next dev` injects its error overlay and route indicator inside this
  // shadow host. Production builds do not render it, and its markup belongs
  // to Next.js, so a finding there is not one this product can fix.
  'nextjs-portal',
];

/** Formats axe violations so a failure names the rule, the impact and every offending node. */
function describeViolations(violations: Awaited<ReturnType<AxeBuilder['analyze']>>['violations']): string {
  return violations
    .map((violation) => {
      const nodes = violation.nodes.map((node) => `    ${node.target.join(' ')}\n      ${node.html.slice(0, 240)}\n      ${node.failureSummary ?? ''}`.trimEnd());
      return `${violation.id} (${violation.impact ?? 'unknown'}): ${violation.help}\n${nodes.join('\n')}`;
    })
    .join('\n');
}

/**
 * Waits until no finite CSS transition or animation is still running. A scan taken
 * mid-transition measures colours the page never rests on (a button fading back from
 * its disabled opacity, say); infinite animations such as spinners are left alone.
 */
async function waitForSettledAnimations(page: Page): Promise<void> {
  await page.waitForFunction(() => document.getAnimations().every((animation) =>
    animation.playState !== 'running' || animation.effect?.getComputedTiming().endTime === Infinity));
}

/** Scans the page once its transitions settle, and fails, naming each violation, if it breaks any WCAG 2.2 A or AA rule. */
export async function expectNoWcagViolations(page: Page, what: string): Promise<void> {
  await waitForSettledAnimations(page);
  let builder = new AxeBuilder({ page }).withTags(WCAG_22_AA_TAGS);
  for (const selector of EXCLUDED_SELECTORS) builder = builder.exclude(selector);
  const { violations } = await builder.analyze();
  expect(violations.length, `WCAG violations on ${what}:\n${describeViolations(violations)}`).toBe(0);
}

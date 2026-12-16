import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page, Response } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The recorder every UX walk shares. A walk observes and never asserts: it
 * counts the steps a person takes, times the task, and keeps every problem it
 * meets (dead ends, error toasts, failed API calls, confusing labels, missing
 * affordances, empty states without a next step, WCAG violations) with a
 * screenshot, then writes them as JSON for the findings report.
 */

/** Where the walks put screenshots and results; outside the repository by default. */
export const UX_OUT_DIR = process.env['PROMPTSHEON_UX_OUT'] ?? join(process.cwd(), 'test-results', 'ux-walks');

/** How bad a problem is for the person doing the task. */
export type Severity = 'blocker' | 'major' | 'minor' | 'polish';

/** What sort of problem a finding is. */
export type FindingKind =
  | 'dead-end'
  | 'error'
  | 'jargon'
  | 'missing-affordance'
  | 'empty-state'
  | 'accessibility'
  | 'misleading'
  | 'recording-blocker';

/** One problem a walk met. */
export interface Finding {
  severity: Severity;
  kind: FindingKind;
  where: string;
  what: string;
  why: string;
  direction: string;
  screenshot: string | null;
}

/** How a task ended. */
export type TaskStatus = 'completed' | 'completed-with-friction' | 'failed';

interface AxeRecord {
  where: string;
  violations: Array<{ id: string; impact: string | null; help: string; nodes: number; targets: string[] }>;
}

const WCAG_22_AA_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

/** Records one task's walk; see the module comment. */
export class Walk {
  private readonly started = Date.now();
  private readonly steps: string[] = [];
  private readonly findings: Finding[] = [];
  private readonly axe: AxeRecord[] = [];
  private readonly apiErrors: string[] = [];
  private readonly consoleErrors: string[] = [];
  private readonly toasts: string[] = [];
  private readonly notes: string[] = [];
  private readonly apiFallbacks: string[] = [];
  private shots = 0;
  private status: TaskStatus = 'completed';
  private brokeAt: string | null = null;

  constructor(private readonly task: number, private readonly title: string) {
    mkdirSync(UX_OUT_DIR, { recursive: true });
  }

  /** Starts listening to `page` for failed API calls, console errors and destructive toasts. */
  watch(page: Page): void {
    page.on('response', (response: Response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/') && response.status() >= 400) {
        this.apiErrors.push(`${response.status()} ${response.request().method()} ${url.pathname} (on ${new URL(page.url()).pathname})`);
      }
    });
    page.on('console', (message) => {
      if (message.type() === 'error') this.consoleErrors.push(`${message.text().slice(0, 300)} (on ${safePath(page)})`);
    });
    page.on('pageerror', (error) => this.consoleErrors.push(`pageerror: ${error.message.slice(0, 300)} (on ${safePath(page)})`));
  }

  /** Counts one thing a person does (a click, a fill, a navigation) and names it. */
  step(description: string): void {
    this.steps.push(description);
  }

  /** Keeps a neutral observation for the report. */
  note(text: string): void {
    this.notes.push(text);
  }

  /** Records that a precondition or a broken step was done through the API instead of the UI. */
  viaApi(text: string): void {
    this.apiFallbacks.push(text);
  }

  /** Takes a screenshot named after the task and `label`, returning its file name. */
  async screenshot(page: Page, label: string): Promise<string> {
    this.shots += 1;
    const name = `task${this.task}-${String(this.shots).padStart(2, '0')}-${label.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`;
    await page.screenshot({ path: join(UX_OUT_DIR, name), fullPage: false }).catch(() => undefined);
    return name;
  }

  /** Records a problem, with a screenshot of the page as it stands. */
  async finding(page: Page | null, finding: Omit<Finding, 'screenshot'>): Promise<void> {
    const screenshot = page ? await this.screenshot(page, finding.kind) : null;
    this.findings.push({ ...finding, screenshot });
    if (finding.severity === 'blocker' && this.status === 'completed') this.status = 'completed-with-friction';
    else if (this.status === 'completed' && finding.severity === 'major') this.status = 'completed-with-friction';
  }

  /** Marks the task failed at `where`: the UI could not take the person further. */
  fail(where: string): void {
    this.status = 'failed';
    this.brokeAt ??= where;
  }

  /** Marks the task as having friction even without a major finding. */
  friction(): void {
    if (this.status === 'completed') this.status = 'completed-with-friction';
  }

  /** The browser errors logged so far whose text matches `pattern`. */
  consoleErrorsMatching(pattern: RegExp): string[] {
    return this.consoleErrors.filter((error) => pattern.test(error));
  }

  /** Reads the visible toasts now, keeping any that report a failure. */
  async readToasts(page: Page): Promise<string[]> {
    const items = await page.getByRole('region', { name: /Notifications/ }).getByRole('listitem').allInnerTexts().catch(() => [] as string[]);
    for (const text of items) if (!this.toasts.includes(text)) this.toasts.push(text);
    return items;
  }

  /** Scans the page for WCAG 2.2 A/AA violations and keeps them; never fails the walk. */
  async scan(page: Page, where: string): Promise<number> {
    await page.waitForFunction(() => document.getAnimations().every((animation) =>
      animation.playState !== 'running' || animation.effect?.getComputedTiming().endTime === Infinity), undefined, { timeout: 5_000 }).catch(() => undefined);
    try {
      const { violations } = await new AxeBuilder({ page }).withTags(WCAG_22_AA_TAGS).exclude('nextjs-portal').analyze();
      this.axe.push({
        where,
        violations: violations.map((violation) => ({
          id: violation.id,
          impact: violation.impact ?? null,
          help: violation.help,
          nodes: violation.nodes.length,
          targets: violation.nodes.slice(0, 4).map((node) => node.target.join(' ')),
        })),
      });
      if (violations.length > 0) await this.screenshot(page, `axe-${where}`);
      return violations.length;
    } catch (error) {
      this.notes.push(`axe scan of ${where} could not run: ${String(error).slice(0, 200)}`);
      return 0;
    }
  }

  /** Writes the walk's record as JSON next to its screenshots. */
  save(): void {
    const record = {
      task: this.task,
      title: this.title,
      status: this.status,
      brokeAt: this.brokeAt,
      steps: this.steps.length,
      stepLog: this.steps,
      seconds: Math.round((Date.now() - this.started) / 100) / 10,
      findings: this.findings,
      axe: this.axe,
      apiErrors: [...new Set(this.apiErrors)],
      consoleErrors: [...new Set(this.consoleErrors)],
      toasts: this.toasts,
      apiFallbacks: this.apiFallbacks,
      notes: this.notes,
    };
    writeFileSync(join(UX_OUT_DIR, `task-${this.task}.json`), `${JSON.stringify(record, null, 2)}\n`);
  }
}

function safePath(page: Page): string {
  try {
    return new URL(page.url()).pathname;
  } catch {
    return page.url();
  }
}

/** Whether `locator` becomes visible within `timeout` ms, without failing. */
export async function appears(locator: Locator, timeout = 5_000): Promise<boolean> {
  return locator.first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
}

/**
 * Opens a sidebar group (it may already be open) and follows one of its links,
 * as a person does. A click before hydration does nothing, so it retries.
 */
export async function sidebar(page: Page, walk: Walk, group: string, link: string): Promise<void> {
  const nav = page.getByRole('complementary', { name: 'Application navigation' });
  const button = nav.getByRole('button', { name: group, exact: true });
  const target = nav.getByRole('link', { name: link, exact: true });
  for (let attempt = 0; attempt < 5 && !(await target.isVisible()); attempt += 1) {
    if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    await target.waitFor({ state: 'visible', timeout: 1_000 }).catch(() => undefined);
  }
  walk.step(`sidebar: ${group} > ${link}`);
  const href = (await target.getAttribute('href')) ?? '';
  await target.click();
  await page.waitForURL((url) => url.pathname === href);
  await page.getByRole('main').getByRole('heading', { level: 1 }).first().waitFor();
}

/**
 * Follows one link of a capability's section bar (Overview, Runs, Datasets,
 * Evaluations, Releases, …) from any of its pages, as a person does. Returns
 * false, without clicking, when the page has no such link.
 */
export async function capabilitySection(page: Page, walk: Walk, capabilityName: string, section: string): Promise<boolean> {
  const link = page.getByRole('navigation', { name: `${capabilityName} sections`, exact: true }).getByRole('link', { name: section, exact: true });
  if (!(await appears(link, 5_000))) return false;
  walk.step(`capability section bar: ${section}`);
  const href = (await link.getAttribute('href')) ?? '';
  await link.click();
  await page.waitForURL((url) => url.pathname === href);
  return true;
}

/**
 * The card of a release on the releases list (`<article>` with the capability
 * name as its link), found by capability name and its "vN · env" line.
 */
export function releaseCard(page: Page, capabilityName: string, versionLine: RegExp): Locator {
  return page.getByRole('main').getByRole('article')
    .filter({ has: page.getByRole('link', { name: capabilityName, exact: true }) })
    .filter({ hasText: versionLine });
}

/** Clicks `locator` and counts it as a step. */
export async function click(walk: Walk, locator: Locator, description: string): Promise<void> {
  walk.step(`click: ${description}`);
  await locator.click();
}

/** Fills `locator` and counts it as a step. */
export async function fill(walk: Walk, locator: Locator, value: string, description: string): Promise<void> {
  walk.step(`fill: ${description}`);
  await locator.fill(value);
}

/**
 * Whether a clickable table row can be opened without a mouse: it is
 * focusable itself or holds a link or button. Rows the console opens on
 * click alone are out of reach of keyboard and screen-reader users.
 */
export async function rowReachableByKeyboard(row: Locator): Promise<boolean> {
  return row.first().evaluate((element) =>
    element.hasAttribute('tabindex') || element.querySelector('a[href], button, [tabindex]') !== null);
}

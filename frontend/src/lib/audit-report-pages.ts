import { exportPageFileName } from './export-download.ts';

/**
 * Where the audit reports page stands in a paged report: the page number (from
 * 1), the cursor that page was requested with (null for the first page), and
 * when the first page was generated (null while the first page is on screen).
 * Each page is a separately signed report, downloaded on its own; pages chain
 * by cursor.
 */
export interface AuditReportPage {
  readonly number: number;
  readonly cursor: string | null;
  readonly firstGeneratedAt: string | null;
}

/** The first page of a report, before anything has been read. */
export const FIRST_AUDIT_REPORT_PAGE: AuditReportPage = { number: 1, cursor: null, firstGeneratedAt: null };

/**
 * The page after `current`, requested with `nextCursor`. `generatedAt` is when
 * `current` was generated; it is kept as the report's date only when `current`
 * is the first page, so every later page carries the first page's date.
 */
export function nextAuditReportPage(current: AuditReportPage, generatedAt: string, nextCursor: string): AuditReportPage {
  return {
    number: current.number + 1,
    cursor: nextCursor,
    firstGeneratedAt: current.firstGeneratedAt ?? generatedAt,
  };
}

/**
 * File name to save `current` under, for a report on `organizationId` whose
 * page on screen was generated at `generatedAt` (ISO-8601, UTC). Every page is
 * dated by the first page's UTC day, not its own, so the pages of one report
 * share a name prefix even when they are fetched either side of midnight UTC;
 * later pages are suffixed as the CLI suffixes them (`.page-<n>.json`).
 */
export function auditReportPageFileName(organizationId: string, current: AuditReportPage, generatedAt: string): string {
  const reportDay = (current.firstGeneratedAt ?? generatedAt).slice(0, 10);
  return exportPageFileName(`audit-report-${organizationId}-${reportDay}.json`, current.number);
}

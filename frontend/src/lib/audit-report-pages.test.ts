// Proves how the audit reports page names each page's download, with no browser.
// Run with `pnpm test:unit` (Node strips the types).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { auditReportPageFileName, FIRST_AUDIT_REPORT_PAGE, nextAuditReportPage } from './audit-report-pages.ts';

const BEFORE_MIDNIGHT = '2026-12-12T23:59:58.000Z';
const AFTER_MIDNIGHT = '2026-12-13T00:00:03.000Z';
const LATER_STILL = '2026-12-13T00:00:09.000Z';

describe('auditReportPageFileName', () => {
  it('dates a first page by its own UTC day', () => {
    assert.equal(
      auditReportPageFileName('org-1', FIRST_AUDIT_REPORT_PAGE, BEFORE_MIDNIGHT),
      'audit-report-org-1-2026-12-12.json',
    );
  });

  it('keeps the first page date on every later page fetched after midnight UTC', () => {
    const second = nextAuditReportPage(FIRST_AUDIT_REPORT_PAGE, BEFORE_MIDNIGHT, 'cursor-2');
    assert.equal(auditReportPageFileName('org-1', second, AFTER_MIDNIGHT), 'audit-report-org-1-2026-12-12.page-2.json');

    const third = nextAuditReportPage(second, AFTER_MIDNIGHT, 'cursor-3');
    assert.equal(auditReportPageFileName('org-1', third, LATER_STILL), 'audit-report-org-1-2026-12-12.page-3.json');
  });

  it('dates a report started after midnight by that day', () => {
    const second = nextAuditReportPage(FIRST_AUDIT_REPORT_PAGE, AFTER_MIDNIGHT, 'cursor-2');
    assert.equal(auditReportPageFileName('org-1', second, LATER_STILL), 'audit-report-org-1-2026-12-13.page-2.json');
  });
});

describe('nextAuditReportPage', () => {
  it('advances the number and cursor and keeps the first generation time', () => {
    const second = nextAuditReportPage(FIRST_AUDIT_REPORT_PAGE, BEFORE_MIDNIGHT, 'cursor-2');
    assert.deepEqual(second, { number: 2, cursor: 'cursor-2', firstGeneratedAt: BEFORE_MIDNIGHT });
    assert.deepEqual(nextAuditReportPage(second, AFTER_MIDNIGHT, 'cursor-3'), {
      number: 3,
      cursor: 'cursor-3',
      firstGeneratedAt: BEFORE_MIDNIGHT,
    });
  });
});

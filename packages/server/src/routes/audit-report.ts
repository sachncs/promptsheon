import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AUDIT_REPORT_PAGE_MAX, decodeAuditCursor, encodeAuditCursor, type AuditChain, type AuditPageFilter } from '../audit/chain.js';
import { parseQuery } from './validate.js';
import { organizationIdOf } from '../middleware/org-context.js';
import { visibleAuditDetails } from './audit.js';
import { sendSignedJson, type ExportSigner } from '../audit/export-signer.js';

const ReportQuerySchema = z.object({
  fromTime: z.string().min(1).max(80).optional(),
  toTime: z.string().min(1).max(80).optional(),
  actor: z.string().min(1).max(120).optional(),
  resource: z.string().min(1).max(120).optional(),
  action: z.string().min(1).max(80).optional(),
  /**
   * Page size. Values up to 10000 are accepted, as before paging, but a page
   * holds at most {@link AUDIT_REPORT_PAGE_MAX} entries; the rest follow by cursor.
   */
  limit: z.coerce.number().int().min(1).max(10000).default(AUDIT_REPORT_PAGE_MAX),
  /** Opaque position from a previous page's `nextCursor`; omit for the first page. */
  cursor: z.string().min(1).max(1024).transform((value, context) => {
    const position = decodeAuditCursor(value);
    if (position === null) {
      context.addIssue({ code: 'custom', message: 'cursor is not a cursor this server returned' });
      return z.NEVER;
    }
    return position;
  }).optional(),
});
type ReportQuery = z.infer<typeof ReportQuerySchema>;

function pageFilterOf(query: ReportQuery): AuditPageFilter {
  return {
    limit: Math.min(query.limit, AUDIT_REPORT_PAGE_MAX),
    ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    ...(query.actor !== undefined ? { actor: query.actor } : {}),
    ...(query.resource !== undefined ? { resource: query.resource } : {}),
    ...(query.action !== undefined ? { action: query.action } : {}),
    ...(query.fromTime !== undefined ? { fromTime: query.fromTime } : {}),
    ...(query.toTime !== undefined ? { toTime: query.toTime } : {}),
  };
}

interface AuditReportEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  resource: string;
  details: string;
}

interface AuditReport {
  id: string;
  generatedAt: string;
  generatedBy: string | null;
  organizationId: string;
  range: { from: string | null; to: string | null };
  filters: Record<string, string | number | undefined>;
  /** The cursor this page was requested with, or null for the first page. */
  cursor: string | null;
  /** The cursor of the next page, or null when this is the last. */
  nextCursor: string | null;
  /** Entries in this page. */
  entryCount: number;
  chainValid: boolean;
  chainHead: string;
  chainVerifiedAt: string;
  signature: { algorithm: 'sha256-content-v1'; value: string };
  entries: AuditReportEntry[];
}

/**
 * T2-4 audit report generator. The /api/audit/report endpoint
 * produces a SIGNED JSON document suitable for an SOC 2 evidence
 * pack:
 *
 *   1. The content hashes (head of audit_chain_state).
 *   2. The verified group of audit_entries within the date range.
 *   3. A SHA-256 signature over the canonical JSON.
 *
 * The `signature` field is a SHA-256 content hash over the canonical
 * JSON payload before the field is added: it detects accidental change
 * but anyone can recompute it. Verification removes `signature`,
 * serializes the remaining fields in order, hashes the bytes, and
 * compares the digest. When the deployment configures an export
 * signing key, the response also carries a detached Ed25519 signature
 * over the exact body bytes (see `audit/export-signer.ts`), which only
 * the key holder can produce.
 *
 * A large range is paged: each page holds at most `AUDIT_REPORT_PAGE_MAX`
 * entries in chain order and is signed on its own. Each page names the cursor
 * it was requested with and the next page's cursor inside its signed body, so
 * the pages form a chain in which a dropped or reordered page is detectable.
 * A caller that sends no cursor gets the first page, as before paging.
 *
 * PDF export is intentionally not done server-side. Auditors
 * prefer signed JSON over PDF — easier to diff, easier to ingest
 * into their own tooling. The frontend offers a "print to PDF"
 * button on the report page that uses the browser's native print
 * API with a print stylesheet.
 */
export function registerAuditReportRoutes(
  app: FastifyInstance,
  deps: { auditChain: AuditChain; exportSigner?: ExportSigner | undefined },
) {
  app.get('/api/audit/report', async (request, reply) => {
    const orgId = organizationIdOf(request);
    if (!orgId) {
      return reply.code(401).send({
        error: { code: 'NO_ORG_CONTEXT', message: 'missing organization context' },
      });
    }
    const parsed = parseQuery(reply, ReportQuerySchema, request.query);
    if (!parsed.ok) return;
    const data = parsed.data;
    const from = data.fromTime ?? null;
    const to = data.toTime ?? null;
    const filter = pageFilterOf(data);

    // Answered from memory while the chain is unchanged, so paging a large
    // report does not re-hash the whole install's log for every page.
    const verification = deps.auditChain.verifyCurrentHead();
    const chainHead = deps.auditChain.headForOrganization(orgId);
    const page = deps.auditChain.pageForOrganization(orgId, filter);
    const filtered = page.entries;

    const report: Omit<AuditReport, 'signature'> = {
      id: `report-${Date.now()}-${randomShort()}`,
      generatedAt: new Date().toISOString(),
      generatedBy: request.userId ?? null,
      organizationId: orgId,
      range: { from, to },
      filters: {
        actor: data.actor,
        resource: data.resource,
        action: data.action,
        limit: filter.limit,
      },
      cursor: data.cursor === undefined ? null : encodeAuditCursor(data.cursor),
      nextCursor: page.nextCursor,
      entryCount: filtered.length,
      chainValid: verification.valid,
      chainHead,
      chainVerifiedAt: new Date().toISOString(),
      entries: filtered.map((row) => ({
        id: row.id,
        timestamp: row.timestamp,
        actor: row.userId,
        action: row.action,
        resource: row.resource,
        details: visibleAuditDetails(request, row.details),
      })),
    };
    const canonical = JSON.stringify(report);
    const signature = createHash('sha256').update(canonical).digest('hex');
    const full: AuditReport = { ...report, signature: { algorithm: 'sha256-content-v1', value: signature } };
    reply.header('content-disposition', `attachment; filename="audit-report-${orgId}-${report.generatedAt.slice(0, 10)}.json"`);
    return sendSignedJson(reply, deps.exportSigner, full);
  });
}

function randomShort(): string {
  return createHash('sha256').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 8);
}

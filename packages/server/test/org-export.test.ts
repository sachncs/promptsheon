import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditChain } from '../src/audit/chain.js';
import { LocalKms, VaultRepo } from '../src/repos/vault.js';
import { CostRollupRepo, OrgExportService } from '../src/repos/vault-extras.js';
import { SearchRepo } from '../src/repos/search.js';
import { registerErrorHandler } from '../src/routes/error-handler.js';
import { registerVaultRoutes } from '../src/routes/vault.js';
import { buildTestDb } from './helpers/db.js';
import { seedRelease, seedTenant, type SeededTenant } from './tenancy-fixtures.js';

/** Every table the export covers; each seeding below puts exactly one row in each. */
const EXPORTED_TABLES = [
  'workspaces', 'projects', 'capabilities', 'capability_versions', 'releases', 'release_transitions',
  'eval_suites', 'eval_suite_versions', 'human_review_queue', 'repositories', 'branches', 'tags',
  'repo_trees', 'repo_blobs', 'repo_pinned_trees', 'repo_commit_trees', 'repo_commits', 'merge_requests',
  'merge_request_approvals', 'merge_request_comments', 'signing_keys', 'vault_secrets',
];

/**
 * Gives `tenant` one row in every exported table below its workspace, each carrying `marker` in
 * an id or a value so a leaked row is visible in the export.
 */
function seedExportable(db: Database.Database, tenant: SeededTenant, marker: string): void {
  const run = (sql: string, ...params: unknown[]): void => {
    db.prepare(sql).run(...params);
  };
  const releaseId = seedRelease(db, tenant);
  const repo = `repo-${marker}`;
  const commit = `${marker}-commit`;
  const suite = `suite-${marker}`;
  const mr = `mr-${marker}`;
  run("INSERT INTO capability_versions (id, capability_id, version, created_at) VALUES (?, ?, 1, '2026-01-01T00:00:00Z')", `cv-${marker}`, tenant.capabilityId);
  run("INSERT INTO release_transitions (id, release_id, from_status, to_status, actor_id, reason, created_at) VALUES (?, ?, 'draft', 'active', ?, ?, '2026-01-01T00:00:00Z')", `rt-${marker}`, releaseId, tenant.userId, marker);
  run('INSERT INTO eval_suites (id, capability_id, name, created_by) VALUES (?, ?, ?, ?)', suite, tenant.capabilityId, marker, tenant.userId);
  run("INSERT INTO eval_suite_versions (id, suite_id, version, grader_config, created_by) VALUES (?, ?, 1, '{}', ?)", `sv-${marker}`, suite, tenant.userId);
  run("INSERT INTO human_review_queue (id, case_id, suite_id, suite_run_id, submitted_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')", `hr-${marker}`, `case-${marker}`, suite, `run-${marker}`);
  run('INSERT INTO repositories (id, workspace_id, name, slug) VALUES (?, ?, ?, ?)', repo, tenant.workspaceId, marker, marker);
  run('INSERT INTO repo_commits (oid, repository_id, ref, tree_oid, author_id, message, timestamp) VALUES (?, ?, \'main\', \'t\', ?, ?, \'2026-01-01T00:00:00Z\')', commit, repo, tenant.userId, marker);
  run("INSERT INTO branches (id, repository_id, name, head_commit_oid) VALUES (?, ?, 'main', ?)", `br-${marker}`, repo, commit);
  run("INSERT INTO tags (id, repository_id, name, commit_oid, tagger_id) VALUES (?, ?, 'v1', ?, ?)", `tag-${marker}`, repo, commit, tenant.userId);
  run('INSERT INTO repo_blobs (oid, size, content) VALUES (?, 1, ?)', `blob-${marker}`, `content of ${marker}`);
  run("INSERT INTO repo_trees (repository_id, ref, path, blob_oid) VALUES (?, 'main', 'a.md', ?)", repo, `blob-${marker}`);
  run("INSERT INTO repo_pinned_trees (repository_id, ref, tree_oid) VALUES (?, 'main', ?)", repo, `tree-${marker}`);
  run("INSERT INTO repo_commit_trees (repository_id, tree_oid, path, blob_oid) VALUES (?, ?, 'a.md', ?)", repo, `tree-${marker}`, `blob-${marker}`);
  run("INSERT INTO merge_requests (id, repository_id, number, title, source_branch, target_branch, source_commit_oid, author_id) VALUES (?, ?, 1, ?, 'feat', 'main', ?, ?)", mr, repo, marker, commit, tenant.userId);
  run("INSERT INTO merge_request_approvals (merge_request_id, user_id, decision) VALUES (?, ?, 'approve')", mr, tenant.userId);
  run('INSERT INTO merge_request_comments (id, merge_request_id, author_id, body) VALUES (?, ?, ?, ?)', `mc-${marker}`, mr, tenant.userId, marker);
  run("INSERT INTO signing_keys (id, organization_id, label, fingerprint, public_key_pem, created_by) VALUES (?, ?, ?, ?, 'pem', ?)", `sk-${marker}`, tenant.orgId, marker, `fp-${marker}`, tenant.userId);
  run('INSERT INTO vault_secrets (id, organization_id, name, ciphertext, fingerprint, created_by) VALUES (?, ?, ?, ?, ?, ?)', `vs-${marker}`, tenant.orgId, marker, `ciphertext-${marker}`, `vfp-${marker}`, tenant.userId);
}

describe('POST /api/orgs/:id/export', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let exports: OrgExportService;
  let alpha: SeededTenant;
  let dataDirectory: string;
  let exportDirectory: string;

  beforeEach(async () => {
    db = buildTestDb();
    dataDirectory = mkdtempSync(join(tmpdir(), 'org-export-'));
    exportDirectory = join(dataDirectory, 'exports');
    alpha = seedTenant(db, 'alpha');
    seedExportable(db, alpha, 'alpha');
    seedExportable(db, seedTenant(db, 'beta'), 'beta');
    // A legacy workspace with no organization, and a repository under it: it belongs to no export.
    db.prepare("INSERT INTO workspaces (id, org_id, name, organization, created_at, updated_at) VALUES ('ws-orphan', NULL, 'orphan', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run();
    db.prepare("INSERT INTO repositories (id, workspace_id, name, slug) VALUES ('repo-orphan', 'ws-orphan', 'orphan', 'orphan')").run();

    const vault = new VaultRepo(db, new LocalKms(db));
    exports = new OrgExportService(db, vault);
    app = Fastify({ logger: false });
    app.addHook('preHandler', (request, _reply, done) => {
      request.userId = alpha.userId;
      request.orgContext = { userId: alpha.userId, orgId: alpha.orgId, role: 'admin' };
      done();
    });
    registerErrorHandler(app);
    registerVaultRoutes(app, {
      vaultRepo: vault,
      orgExportService: exports,
      costRollupRepo: new CostRollupRepo(db),
      searchRepo: new SearchRepo(db),
      kms: vault.kms,
      auditChain: new AuditChain(db),
      adminOnly: () => true,
      platformOperator: () => false,
      exportDirectory,
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    db.close();
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  it("answers with one row per table of the caller's organization and records the export", async () => {
    const res = await app.inject({ method: 'POST', url: `/api/orgs/${alpha.orgId}/export` });
    expect(res.statusCode).toBe(202);
    const body = res.json() as { id: string; rowCount: Record<string, number> };
    expect(body.rowCount).toEqual(Object.fromEntries(EXPORTED_TABLES.map((table) => [table, 1])));
    const recorded = db.prepare('SELECT organization_id AS organizationId FROM org_exports WHERE id = ?').get(body.id);
    expect(recorded).toEqual({ organizationId: alpha.orgId });
  });

  it('writes the export file it records, its checksum the digest of the file, readable by the server only', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/orgs/${alpha.orgId}/export` });
    const body = res.json() as { id: string; sha256: string; blobPath: string };
    expect(body.blobPath).toBe(join(exportDirectory, `${body.id}.jsonl`));
    const content = readFileSync(body.blobPath, 'utf8');
    expect(createHash('sha256').update(content).digest('hex')).toBe(body.sha256);
    expect(content.split('\n').map((line) => JSON.parse(line) as unknown)).toEqual(JSON.parse(JSON.stringify(exports.rows(alpha.orgId))));
    expect(content).not.toContain('ciphertext');
    expect(content).not.toContain('beta');
    expect(statSync(body.blobPath).mode & 0o777).toBe(0o600);
    const recorded = db.prepare('SELECT blob_path AS blobPath, sha256 FROM org_exports WHERE id = ?').get(body.id);
    expect(recorded).toEqual({ blobPath: body.blobPath, sha256: body.sha256 });
  });

  it('carries each release\'s canary rule: its window and segment expression', () => {
    db.prepare("UPDATE releases SET canary_window_seconds = 900, canary_segment_expr = 'user == \"alpha\"' WHERE capability_id = ?").run(alpha.capabilityId);
    const exported = exports.rows(alpha.orgId).filter((entry) => entry.table === 'releases').map((entry) => entry.row);
    expect(exported).toEqual([expect.objectContaining({ canary_window_seconds: 900, canary_segment_expr: 'user == "alpha"' })]);
  });

  it("never includes another organization's rows, org-less rows or secret material", () => {
    const rows = exports.rows(alpha.orgId);
    const text = JSON.stringify(rows);
    expect(text).not.toContain('beta');
    expect(text).not.toContain('orphan');
    expect(text).not.toContain('ciphertext');
    expect(rows.filter((exported) => exported.table === 'vault_secrets').map((exported) => exported.row)).toEqual([
      expect.objectContaining({ id: 'vs-alpha', name: 'alpha', fingerprint: 'vfp-alpha' }),
    ]);
  });
});

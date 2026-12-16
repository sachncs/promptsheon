import type { ApiClient, RawApiClient, RawResponse } from './output.js';
import { ApiError, BadArgsError, NotFoundError } from './errors.js';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { EXPORT_SIGNATURE_HEADER, EXPORT_SIGNATURE_KEY_ID_HEADER, formatSignatureSidecar, isKeyId, parsePublicKeyring, readSignatureFile, verifyWithKeyring } from './signature.js';

/** Authenticated user returned by `login`. */
export interface LoginResult {
  user: { id: string; email: string; role: string };
}

/** Verifies the configured credentials against the API and returns the signed-in user. */
export async function loginCommand(client: ApiClient): Promise<LoginResult> {
  const me = await client.get<LoginResult | { error: unknown }>('/users/me');
  if ('error' in me) {
    throw new BadArgsError(`server returned error: ${JSON.stringify(me.error)}`);
  }
  return me as LoginResult;
}

/** Lists the repositories of the configured workspace. */
export async function reposListCommand(client: ApiClient): Promise<Array<{ id: string; name: string; slug: string }>> {
  const ws = process.env['PROMPTSHEON_WORKSPACE_ID'];
  if (!ws) {
    throw new BadArgsError('PROMPTSHEON_WORKSPACE_ID required');
  }
  return client.get<Array<{ id: string; name: string; slug: string }>>(`/repos?workspaceId=${ws}`);
}

/** Outcome of the evaluation gate for a repository: pass or fail and the score. */
export interface EvalGateResult {
  ok: boolean;
  score: number;
}

/**
 * Runs the evaluation gate for a repository over the trials in `trialsPath`,
 * a JSON array of `{ caseId, output, toolCalls?, finalState? }` objects. A
 * failing gate is reported in the result so the CLI can exit non-zero.
 */
export async function evalGateCommand(client: ApiClient, repoId: string, trialsPath: string): Promise<EvalGateResult> {
  if (!repoId || !trialsPath) {
    throw new BadArgsError('eval gate <repoId> <trials.json> — repoId and a trials file are required');
  }
  const trials = await jsonFile(trialsPath);
  if (!Array.isArray(trials) || trials.length === 0) {
    throw new BadArgsError(`${trialsPath} must hold a non-empty JSON array of trials`);
  }
  return client.post<EvalGateResult>(`/repos/${repoId}/eval-gate`, { trials });
}

/** Release fields shown by `release get`. */
export interface ReleaseSummary {
  id: string;
  status: string;
  capabilityId: string;
  version: number;
  manifestHash: string;
}

/** Fetches one release. */
export async function releaseGetCommand(
  client: ApiClient,
  releaseId: string,
): Promise<ReleaseSummary> {
  if (!releaseId) throw new BadArgsError('release get <id> — id is required');
  const r = await client.get<ReleaseSummary | { error: unknown }>(`/releases/${releaseId}`);
  if ('error' in r) {
    throw new NotFoundError('release', releaseId);
  }
  return r as ReleaseSummary;
}

/** The vote recorded by `release approve`, and how many approvers the release gate counts now. */
export interface ReleaseApproveResult {
  releaseId: string;
  decision: 'approve';
  distinctApprovers: number;
}

/** The maker-checker vote `release approve` casts. */
const APPROVE_VOTE = { decision: 'approve' } as const;

/**
 * Casts the authenticated member's approve vote on a release (maker-checker). The vote does not
 * move the release on: an approver promotes it once every gate is met. With `dryRun` it returns
 * the request it would send and sends nothing.
 */
export async function releaseApproveCommand(
  client: ApiClient,
  releaseId: string,
  opts: { dryRun: boolean },
): Promise<ReleaseApproveResult | { dryRun: true; wouldPost: unknown }> {
  if (!releaseId) throw new BadArgsError('release approve <id> — id is required');
  const path = `/releases/${encodeURIComponent(releaseId)}/approvals`;
  if (opts.dryRun) {
    return { dryRun: true, wouldPost: { method: 'POST', path, body: APPROVE_VOTE } };
  }
  const vote = await client.post<{ releaseId: string; decision: 'approve'; distinctApprovers: number }>(path, APPROVE_VOTE);
  return { releaseId: vote.releaseId, decision: vote.decision, distinctApprovers: vote.distinctApprovers };
}

/** Verdict and finding count of a manifest scan. */
export interface ManifestScanResult {
  verdict: 'clean' | 'warn' | 'block';
  findingsCount: number;
}

/**
 * Scans a stored manifest for prompt-risk findings with the rules the server applies when a
 * manifest is created. It reads the manifest, then posts it to the validation endpoint, which
 * stores nothing. With `dryRun` it returns the request it would send and sends nothing.
 */
export async function manifestScanCommand(
  client: ApiClient,
  manifestHash: string,
  opts: { dryRun: boolean },
): Promise<ManifestScanResult | { dryRun: true; wouldPost: unknown }> {
  if (!manifestHash) throw new BadArgsError('manifest scan <hash> — hash is required');
  const manifestPath = `/manifests/${encodeURIComponent(manifestHash)}`;
  if (opts.dryRun) {
    return { dryRun: true, wouldPost: { method: 'POST', path: '/manifests/validate', body: `the manifest GET ${manifestPath} returns` } };
  }
  const manifest = await client.get<unknown>(manifestPath);
  const checked = await client.post<{ security?: { verdict: ManifestScanResult['verdict']; findings: unknown[] } }>('/manifests/validate', manifest);
  if (!checked.security) throw new Error(`manifest ${manifestHash} could not be scanned: it no longer passes validation`);
  return { verdict: checked.security.verdict, findingsCount: checked.security.findings.length };
}

function workspaceId(): string {
  const id = process.env['PROMPTSHEON_WORKSPACE_ID'];
  if (!id) throw new BadArgsError('PROMPTSHEON_WORKSPACE_ID required');
  return id;
}

/** Parses the JSON file at `path`, reporting an unreadable or malformed file as bad arguments. */
async function jsonFile(path: string): Promise<unknown> {
  if (!path) throw new BadArgsError('a JSON file path is required');
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch (error) {
    throw new BadArgsError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Validates a specification file against the server schema without storing it. */
export async function specificationValidateCommand(client: ApiClient, path: string): Promise<unknown> {
  return client.post(`/workspaces/${workspaceId()}/agent-specifications/validate`, { specification: await jsonFile(path) });
}

/** Lists agent specifications. */
export async function specificationListCommand(client: ApiClient): Promise<unknown> {
  const params = new URLSearchParams();
  const page = optionalPositiveInteger('PROMPTSHEON_PAGE');
  const pageSize = optionalPositiveInteger('PROMPTSHEON_PAGE_SIZE');
  const status = process.env['PROMPTSHEON_SPEC_STATUS'];
  if (page !== undefined) params.set('page', String(page));
  if (pageSize !== undefined) params.set('pageSize', String(pageSize));
  if (status !== undefined) {
    if (!['draft', 'candidate', 'published', 'retired'].includes(status)) {
      throw new BadArgsError('PROMPTSHEON_SPEC_STATUS must be draft, candidate, published, or retired');
    }
    params.set('status', status);
  }
  const query = params.toString();
  return client.get(`/workspaces/${workspaceId()}/agent-specifications${query ? `?${query}` : ''}`);
}

/** Stores a specification file as a new immutable revision. Supports `dryRun`. */
export async function specificationCreateCommand(client: ApiClient, path: string, opts: { dryRun: boolean }): Promise<unknown> {
  const parentHash = process.env['PROMPTSHEON_PARENT_HASH'];
  if (parentHash !== undefined && !/^[0-9a-f]{64}$/.test(parentHash)) {
    throw new BadArgsError('PROMPTSHEON_PARENT_HASH must be a 64-character lowercase SHA-256 hash');
  }
  return client.post(`/workspaces/${workspaceId()}/agent-specifications`, {
    specification: await jsonFile(path),
    changeReason: process.env['PROMPTSHEON_CHANGE_REASON'] ?? 'created from CLI',
    ...(parentHash === undefined ? {} : { parentHash }),
  }, opts);
}

/** Fetches a specification by content hash. */
export async function specificationGetCommand(client: ApiClient, hash: string): Promise<unknown> {
  if (!hash) throw new BadArgsError('spec get <hash> — hash is required');
  return client.get(`/workspaces/${workspaceId()}/agent-specifications/${hash}`);
}

/** Fetches the ancestry of a specification. */
export async function specificationLineageCommand(client: ApiClient, hash: string): Promise<unknown> {
  if (!hash) throw new BadArgsError('spec lineage <hash> — hash is required');
  return client.get(`/workspaces/${workspaceId()}/agent-specifications/${hash}/lineage`);
}

/** Diffs two specifications by hash. */
export async function specificationDiffCommand(client: ApiClient, leftHash: string, rightHash: string): Promise<unknown> {
  if (!leftHash || !rightHash) throw new BadArgsError('spec diff <leftHash> <rightHash> — both hashes are required');
  return client.post(`/workspaces/${workspaceId()}/agent-specifications/diff`, { leftHash, rightHash });
}

/** Publishes a specification revision. Supports `dryRun`. */
export async function specificationPublishCommand(client: ApiClient, hash: string, opts: { dryRun: boolean }): Promise<unknown> {
  if (!hash) throw new BadArgsError('spec publish <hash> — hash is required');
  return client.post(`/workspaces/${workspaceId()}/agent-specifications/${hash}/publish`, {}, opts);
}

/**
 * Submits a durable execution of an agent hash with inputs read from a file. The idempotency key
 * makes a retry return the original job. Supports `dryRun`.
 */
export async function executionSubmitCommand(client: ApiClient, agentHash: string, inputPath: string, idempotencyKey: string, opts: { dryRun: boolean }): Promise<unknown> {
  if (!agentHash || !/^[0-9a-f]{64}$/.test(agentHash)) throw new BadArgsError('execution submit <agentHash> <input-file> <idempotency-key> — a 64-character agent hash is required');
  if (!idempotencyKey) throw new BadArgsError('execution submit — idempotency key is required');
  return client.post(`/workspaces/${workspaceId()}/execution-jobs`, { agentHash, inputs: await jsonFile(inputPath), idempotencyKey }, { ...opts, idempotent: true });
}

/** Fetches one execution job. */
export async function executionGetCommand(client: ApiClient, id: string): Promise<unknown> {
  if (!id) throw new BadArgsError('execution get <id> — id is required');
  return client.get(`/workspaces/${workspaceId()}/execution-jobs/${id}`);
}

/** Cancels an execution job. Supports `dryRun`. */
export async function executionCancelCommand(client: ApiClient, id: string, opts: { dryRun: boolean }): Promise<unknown> {
  if (!id) throw new BadArgsError('execution cancel <id> — id is required');
  return client.post(`/workspaces/${workspaceId()}/execution-jobs/${id}/cancel`, {}, opts);
}

/** Fetches queue depth and job counts per state. */
export async function executionMetricsCommand(client: ApiClient): Promise<unknown> {
  return client.get('/execution-jobs/metrics');
}

function optionalPositiveInteger(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new BadArgsError(`${name} must be a positive integer`);
  return value;
}

/** Lists evidence records, optionally filtered by agent hash, event type or trace. */
export async function evidenceListCommand(client: ApiClient, options: { agentHash?: string; eventType?: string; traceId?: string } = {}): Promise<unknown> {
  const params = new URLSearchParams();
  if (options.agentHash) params.set('agentHash', options.agentHash);
  if (options.eventType) params.set('eventType', options.eventType);
  if (options.traceId) params.set('traceId', options.traceId);
  const query = params.toString();
  return client.get(`/evidence${query ? `?${query}` : ''}`);
}

/** Lists the evidence recorded for one trace. */
export async function evidenceTraceCommand(client: ApiClient, traceId: string): Promise<unknown> {
  if (!traceId) throw new BadArgsError('evidence trace <traceId> — traceId is required');
  return client.get(`/traces/${encodeURIComponent(traceId)}/evidence`);
}

/** One saved page of an evidence export. */
export interface EvidenceExportPage {
  file: string;
  /** `<file>.sig`, or null when the deployment does not sign exports. */
  signatureFile: string | null;
  /** Fingerprint of the signing key, or null when unsigned. */
  keyId: string | null;
  /** Evidence records in this page. */
  items: number;
}

/** Where `evidence export` wrote the export and its detached signatures. */
export interface EvidenceExportResult {
  /** The first page's file, which is the export file named on the command line. */
  file: string;
  /** The first page's signature file, or null when unsigned. */
  signatureFile: string | null;
  /** The first page's signing key id, or null when unsigned. */
  keyId: string | null;
  /** Every page, in order; the first is {@link file}. */
  pages: EvidenceExportPage[];
  /** Evidence records across all pages. */
  items: number;
}

/** Records per export request: the server's largest page. */
export const EVIDENCE_EXPORT_PAGE_SIZE = 500;

/**
 * File of page `page` (from 1) of an export saved as `file`: the first page is
 * `file` itself, so a single-page export is one file as before, and later pages
 * are `<name>.page-<n><ext>` beside it.
 */
export function evidenceExportPageFile(file: string, page: number): string {
  if (page === 1) return file;
  const extension = extname(file);
  return `${file.slice(0, file.length - extension.length)}.page-${page}${extension}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Removes pages (and their signatures) beyond `pageCount` that an earlier, longer export left beside `file`. */
async function removeStalePages(file: string, pageCount: number): Promise<void> {
  const extension = extname(file);
  const stem = basename(file).slice(0, basename(file).length - extension.length);
  const pattern = new RegExp(`^${escapeRegExp(stem)}\\.page-(\\d+)${escapeRegExp(extension)}(\\.sig)?$`);
  const names = await readdir(dirname(file)).catch(() => [] as string[]);
  await Promise.all(names
    .filter((name) => Number(pattern.exec(name)?.[1] ?? 0) > pageCount)
    .map((name) => rm(join(dirname(file), name), { force: true })));
}

/** Reads the paging fields of a saved export page without changing the bytes that were saved. */
function pagingOf(body: Buffer): { nextCursor: string | null; items: number } {
  let document: unknown;
  try {
    document = JSON.parse(body.toString('utf8'));
  } catch {
    throw new ApiError(200, 'the evidence export is not JSON', null);
  }
  if (typeof document !== 'object' || document === null) throw new ApiError(200, 'the evidence export is not a JSON object', null);
  const { nextCursor, items } = document as Record<string, unknown>;
  if (!Array.isArray(items)) throw new ApiError(200, 'the evidence export has no items array', null);
  // A server older than cursor paging sends no nextCursor: its export is one page.
  if (nextCursor !== undefined && nextCursor !== null && typeof nextCursor !== 'string') {
    throw new ApiError(200, 'the evidence export has a malformed nextCursor', null);
  }
  return { nextCursor: nextCursor ?? null, items: items.length };
}

/**
 * Saves the organization's whole evidence export. The server signs each page
 * on its own, so every page is saved byte for byte as its own file with its own
 * `<page>.sig`, and each verifies independently; joining the pages into one
 * file would leave no signature that covers it. Each signed page names its own
 * cursor and the next page's, so the pages form a chain an auditor can check
 * for a missing page.
 *
 * Pages are first written into a temporary directory beside `file` and moved
 * into place only after every page has been fetched, so an export that fails
 * partway leaves the previous complete export untouched rather than mixing new
 * pages with an older export's later pages. Once the pages are moved, an
 * unsigned page removes any `.sig` an earlier export left beside it, and pages
 * beyond the last are removed.
 */
export async function evidenceExportCommand(client: RawApiClient, file: string): Promise<EvidenceExportResult> {
  if (!file) throw new BadArgsError('evidence export <file> — file is required');
  // A sibling directory keeps the staging area on the same filesystem, so moving a page into place is a rename.
  const staging = await mkdtemp(join(dirname(file), `.${basename(file)}.export-`));
  try {
    const staged = await fetchExportPages(client, file, staging);
    const pages: EvidenceExportPage[] = [];
    for (const page of staged) pages.push(await publishPage(page));
    await removeStalePages(file, pages.length);
    const [first] = pages;
    return {
      file,
      signatureFile: first?.signatureFile ?? null,
      keyId: first?.keyId ?? null,
      pages,
      items: pages.reduce((sum, page) => sum + page.items, 0),
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** A page written to the staging directory, and where it belongs once every page has been fetched. */
interface StagedPage {
  /** Final page file beside the export file. */
  file: string;
  /** The page's bytes in the staging directory. */
  stagedFile: string;
  /** The page's signature sidecar in the staging directory, or null when unsigned. */
  stagedSignatureFile: string | null;
  keyId: string | null;
  items: number;
}

/** Fetches every page of the export, following the cursor, and writes each into `staging`. */
async function fetchExportPages(client: RawApiClient, file: string, staging: string): Promise<StagedPage[]> {
  const pages: StagedPage[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const query = new URLSearchParams({ limit: String(EVIDENCE_EXPORT_PAGE_SIZE) });
    if (cursor !== null) query.set('cursor', cursor);
    const response = await client.getRaw(`/evidence/export?${query.toString()}`);
    const paging = pagingOf(response.body);
    const pageFile = evidenceExportPageFile(file, pages.length + 1);
    pages.push(await stagePage(pageFile, join(staging, basename(pageFile)), response, paging.items));
    cursor = paging.nextCursor;
    if (cursor !== null) {
      // A server that repeats a cursor would page forever.
      if (seenCursors.has(cursor)) throw new ApiError(200, 'the evidence export repeated a page cursor', null);
      seenCursors.add(cursor);
    }
  } while (cursor !== null);
  return pages;
}

async function stagePage(file: string, stagedFile: string, response: RawResponse, items: number): Promise<StagedPage> {
  await writeFile(stagedFile, response.body);
  const signature = response.headers.get(EXPORT_SIGNATURE_HEADER);
  if (signature === null) return { file, stagedFile, stagedSignatureFile: null, keyId: null, items };
  const keyId = response.headers.get(EXPORT_SIGNATURE_KEY_ID_HEADER);
  // Every signing server names its key; a signature without one would save a .sig that verifies against no key.
  if (keyId === null || !isKeyId(keyId)) throw new ApiError(200, `the evidence export is signed but ${EXPORT_SIGNATURE_KEY_ID_HEADER} is ${keyId === null ? 'missing' : 'not a key id'}`, null);
  const stagedSignatureFile = `${stagedFile}.sig`;
  await writeFile(stagedSignatureFile, formatSignatureSidecar(signature, keyId), 'utf8');
  return { file, stagedFile, stagedSignatureFile, keyId, items };
}

/** Moves a staged page (and its signature) into place beside the export file. */
async function publishPage(page: StagedPage): Promise<EvidenceExportPage> {
  const signatureFile = `${page.file}.sig`;
  await rename(page.stagedFile, page.file);
  if (page.stagedSignatureFile === null) {
    // A signature left by an earlier signed export would sit beside an unsigned file it does not cover.
    await rm(signatureFile, { force: true });
    return { file: page.file, signatureFile: null, keyId: null, items: page.items };
  }
  await rename(page.stagedSignatureFile, signatureFile);
  return { file: page.file, signatureFile, keyId: page.keyId, items: page.items };
}

/** Fetches the public key that verifies this deployment's newly signed exports. */
export async function evidenceSigningKeyCommand(client: ApiClient): Promise<unknown> {
  return client.get('/evidence/signing-key');
}

/** Fetches every public key this deployment has signed exports with, current and retired, with their key ids. */
export async function evidenceSigningKeysCommand(client: ApiClient): Promise<unknown> {
  return client.get('/evidence/signing-keys');
}

/** Why `evidence verify` accepted or rejected a file. */
export type EvidenceVerifyReason = 'verified' | 'bad-signature' | 'unknown-key-id' | 'unnamed-key' | 'malformed-signature-file';

/** Outcome of `evidence verify`. */
export interface EvidenceVerifyResult {
  file: string;
  signatureFile: string;
  valid: boolean;
  /** Key id the signature file names, or null for a bare signature from an older CLI. */
  keyId: string | null;
  /** Id of the key in the key file that verified the signature, or null when none did. */
  matchedKeyId: string | null;
  reason: EvidenceVerifyReason;
}

async function readArgumentFile(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    throw new BadArgsError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Checks, offline, that `file` is exactly what the deployment signed. The
 * signature file (default `<file>.sig`) names the signing key's id, and the
 * key with that id is taken from `keysFile`, which holds one or more public
 * keys (such as the output of `evidence signing-keys`, retired keys included).
 * A key id that is not in `keysFile` fails, as does a JSON signature file
 * whose key id is null. A bare base64 signature, as the first signing CLI
 * wrote, names no key, so it is valid when any key in `keysFile` verifies it.
 * The result names the key that verified the file.
 */
export async function evidenceVerifyCommand(file: string, keysFile: string, signatureFile = `${file}.sig`): Promise<EvidenceVerifyResult> {
  if (!file || !keysFile) throw new BadArgsError('evidence verify <file> <keys.pem> [signature-file] — file and public key are required');
  const keyring = parsePublicKeyring((await readArgumentFile(keysFile)).toString('utf8'));
  const [data, signatureText] = await Promise.all([readArgumentFile(file), readArgumentFile(signatureFile)]);
  const parsed = readSignatureFile(signatureText.toString('utf8'));
  if (parsed === 'malformed') return { file, signatureFile, valid: false, keyId: null, matchedKeyId: null, reason: 'malformed-signature-file' };
  if (parsed === 'unnamed-key') return { file, signatureFile, valid: false, keyId: null, matchedKeyId: null, reason: 'unnamed-key' };
  const verification = verifyWithKeyring(data, parsed, keyring);
  return verification.valid
    ? { file, signatureFile, valid: true, keyId: parsed.keyId, matchedKeyId: verification.matchedKeyId, reason: 'verified' }
    : { file, signatureFile, valid: false, keyId: parsed.keyId, matchedKeyId: null, reason: verification.reason };
}

/** One line per saved page, and the total, for `evidence export` in text mode. */
export function describeEvidenceExport(result: EvidenceExportResult): string {
  const lines = result.pages.map((page) => `${page.file}: ${page.items} records, ${page.signatureFile ? `signed by ${page.keyId ?? 'an unnamed key'} (${page.signatureFile})` : 'unsigned'}`);
  const pages = result.pages.length === 1 ? '1 page' : `${result.pages.length} pages`;
  lines.push(`saved ${result.items} evidence records in ${pages}; verify each page with its own .sig`);
  return lines.join('\n');
}

/** The verdict of `evidence verify` in text mode. */
export function describeEvidenceVerify(result: EvidenceVerifyResult): string {
  switch (result.reason) {
    case 'verified':
      return `valid: ${result.file} (key ${result.matchedKeyId ?? ''}${result.keyId === null ? ', found by trying each key: the signature file names none' : ''})`;
    case 'unnamed-key':
      return `INVALID: ${result.file}: ${result.signatureFile} names no signing key`;
    case 'unknown-key-id':
      return `INVALID: ${result.file}: signed by key ${result.keyId ?? ''}, which is not in the key file`;
    case 'malformed-signature-file':
      return `INVALID: ${result.file}: ${result.signatureFile} is not a signature file`;
    case 'bad-signature':
      return `INVALID: ${result.file}: the signature does not match the file`;
  }
}

/**
 * Formats the `evidence signing-keys` response as a keyring that
 * `evidence verify` reads: each PEM after a comment naming its key id and status.
 *
 * @throws ApiError when the response is not a list of keys.
 */
export function formatKeyring(response: unknown): string {
  const keys = typeof response === 'object' && response !== null ? (response as { keys?: unknown }).keys : undefined;
  if (!Array.isArray(keys)) throw new ApiError(200, 'the signing keys response has no keys array', response);
  return keys.map((key: unknown) => {
    const { keyId, status, publicKeyPem } = (typeof key === 'object' && key !== null ? key : {}) as Record<string, unknown>;
    if (typeof keyId !== 'string' || typeof publicKeyPem !== 'string') throw new ApiError(200, 'the signing keys response has a malformed key', response);
    return `# ${keyId} ${typeof status === 'string' ? status : ''}`.trimEnd() + `\n${publicKeyPem.trimEnd()}`;
  }).join('\n');
}

/** One file of an Open Knowledge Format bundle, at its `/`-separated path relative to the bundle root. */
export interface BundleFile {
  path: string;
  content: string;
}

/**
 * True when `path` stays inside the bundle root: relative, `/`-separated,
 * a Markdown file, and free of empty, `.` or `..` segments.
 */
export function isSafeBundlePath(path: string): boolean {
  const segments = path.split('/');
  return path.endsWith('.md') && !path.includes('\\') && !path.includes('\0')
    && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function bundleFiles(payload: unknown): BundleFile[] {
  const files = (payload as { files?: unknown } | null)?.files;
  const valid = Array.isArray(files) && files.every((file: unknown) => {
    const candidate = file as Partial<BundleFile> | null;
    return typeof candidate?.path === 'string' && typeof candidate.content === 'string' && isSafeBundlePath(candidate.path);
  });
  if (!valid) throw new ApiError(502, 'server returned a malformed knowledge bundle', payload);
  return files as BundleFile[];
}

/**
 * Writes the organization's knowledge, as an OKF bundle, into `directory`.
 * The directory must be empty or absent, so a concept removed on the server
 * cannot linger in the export and come back on the next import.
 */
export async function knowledgeExportCommand(client: ApiClient, directory: string): Promise<{ directory: string; files: number }> {
  if (!directory) throw new BadArgsError('knowledge export <dir> — dir is required');
  const existing = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (existing.length > 0) throw new BadArgsError(`${directory} is not empty; export into an empty or new directory`);
  const files = bundleFiles(await client.get<unknown>('/knowledge/bundle'));
  for (const file of files) {
    const target = join(directory, ...file.path.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
  }
  return { directory, files: files.length };
}

/** Every Markdown file under `directory`, with `/`-separated relative paths, in path order. */
async function readBundleDirectory(directory: string): Promise<BundleFile[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new BadArgsError(`${directory} is not a directory`);
    throw error;
  });
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
  return Promise.all(paths.map(async (path) => ({ path, content: await readFile(join(directory, ...path.split('/')), 'utf8') })));
}

/**
 * Imports the OKF bundle in `directory`. The server checks conformance and
 * the ontology and applies every concept or none; it rejects a bundle with
 * errors and returns the issues. A dry run lists the files it would send.
 */
export async function knowledgeImportCommand(client: ApiClient, directory: string, opts: { dryRun: boolean }): Promise<unknown> {
  if (!directory) throw new BadArgsError('knowledge import <dir> — dir is required');
  const files = await readBundleDirectory(directory);
  if (files.length === 0) throw new BadArgsError(`${directory} holds no Markdown files`);
  if (opts.dryRun) return { dryRun: true, wouldPost: { method: 'POST', path: '/knowledge/bundle', files: files.map((file) => file.path) } };
  return client.post<unknown>('/knowledge/bundle', { files });
}

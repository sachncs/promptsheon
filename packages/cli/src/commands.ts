import type { ApiClient, RawApiClient } from './output.js';
import { ApiError, BadArgsError, NotFoundError } from './errors.js';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { EXPORT_SIGNATURE_HEADER, EXPORT_SIGNATURE_KEY_ID_HEADER, parseEd25519PublicKey, verifyDetachedSignature } from './signature.js';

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

/** Release status and approver after an approval. */
export interface ReleaseApproveResult {
  id: string;
  status: string;
  approvedBy: string[];
}

/**
 * Approves a release as the authenticated user. With `dryRun` it returns the request it would send
 * and sends nothing.
 */
export async function releaseApproveCommand(
  client: ApiClient,
  releaseId: string,
  opts: { dryRun: boolean },
): Promise<ReleaseApproveResult | { dryRun: true; wouldPost: unknown }> {
  if (!releaseId) throw new BadArgsError('release approve <id> — id is required');
  if (opts.dryRun) {
    return {
      dryRun: true,
      wouldPost: {
        method: 'POST',
        path: `/releases/${releaseId}/approve`,
        body: { approverNote: '' },
      },
    };
  }
  return client.post<ReleaseApproveResult>(`/releases/${releaseId}/approve`, {
    approverNote: '',
  });
}

/** Verdict and finding count of a manifest scan. */
export interface ManifestScanResult {
  verdict: 'clean' | 'warn' | 'block';
  findingsCount: number;
}

/**
 * Scans a manifest for prompt-risk findings. With `dryRun` it returns the request it would send and
 * sends nothing.
 */
export async function manifestScanCommand(
  client: ApiClient,
  manifestHash: string,
  opts: { dryRun: boolean },
): Promise<ManifestScanResult | { dryRun: true; wouldPost: unknown }> {
  if (!manifestHash) throw new BadArgsError('manifest scan <hash> — hash is required');
  if (opts.dryRun) {
    return {
      dryRun: true,
      wouldPost: {
        method: 'POST',
        path: `/manifests/${manifestHash}/scan`,
        body: {},
      },
    };
  }
  return client.post<ManifestScanResult>(`/manifests/${manifestHash}/scan`, {});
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

/** Where `evidence export` wrote the export and its detached signature. */
export interface EvidenceExportResult {
  file: string;
  /** `<file>.sig`, or null when the deployment does not sign exports. */
  signatureFile: string | null;
  /** Fingerprint of the signing key, or null when unsigned. */
  keyId: string | null;
}

/**
 * Saves the organization's evidence export to `file` byte for byte and, when
 * the server signed it, the base64 signature to `<file>.sig`. An unsigned export
 * removes any `<file>.sig` left from an earlier export.
 */
export async function evidenceExportCommand(client: RawApiClient, file: string): Promise<EvidenceExportResult> {
  if (!file) throw new BadArgsError('evidence export <file> — file is required');
  const response = await client.getRaw('/evidence/export');
  const signature = response.headers.get(EXPORT_SIGNATURE_HEADER);
  const signatureFile = `${file}.sig`;
  await writeFile(file, response.body);
  if (signature === null) {
    // A signature left by an earlier signed export would sit beside an unsigned file it does not cover.
    await rm(signatureFile, { force: true });
    return { file, signatureFile: null, keyId: null };
  }
  await writeFile(signatureFile, `${signature}\n`, 'utf8');
  return { file, signatureFile, keyId: response.headers.get(EXPORT_SIGNATURE_KEY_ID_HEADER) };
}

/** Fetches the public key that verifies this deployment's signed exports. */
export async function evidenceSigningKeyCommand(client: ApiClient): Promise<unknown> {
  return client.get('/evidence/signing-key');
}

/** Outcome of `evidence verify`. */
export interface EvidenceVerifyResult {
  file: string;
  signatureFile: string;
  valid: boolean;
}

async function readArgumentFile(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch (error) {
    throw new BadArgsError(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Checks, offline, that `file` is exactly what the deployment signed: the
 * signature in `signatureFile` (default `<file>.sig`) must verify under the
 * Ed25519 public key in `publicKeyFile`.
 */
export async function evidenceVerifyCommand(file: string, publicKeyFile: string, signatureFile = `${file}.sig`): Promise<EvidenceVerifyResult> {
  if (!file || !publicKeyFile) throw new BadArgsError('evidence verify <file> <public-key.pem> [signature-file] — file and public key are required');
  const publicKey = parseEd25519PublicKey((await readArgumentFile(publicKeyFile)).toString('utf8'));
  const [data, signature] = await Promise.all([readArgumentFile(file), readArgumentFile(signatureFile)]);
  return { file, signatureFile, valid: verifyDetachedSignature(data, signature.toString('utf8'), publicKey) };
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

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT, PROMPTSHEON_CLI_VERSION } from '../src/version.js';
import { evidenceListCommand, evidenceTraceCommand, knowledgeExportCommand, knowledgeImportCommand, specificationCreateCommand, specificationListCommand } from '../src/commands.js';

describe('CLI version + exit codes', () => {
  it('PROMPTSHEON_CLI_VERSION is a semver string', () => {
    expect(PROMPTSHEON_CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
  it('exit codes are stable and locked', () => {
    expect(EXIT.OK).toBe(0);
    expect(EXIT.UNKNOWN).toBe(1);
    expect(EXIT.BAD_ARGS).toBe(2);
    expect(EXIT.API_ERROR).toBe(3);
    expect(EXIT.NETWORK_ERROR).toBe(4);
    expect(EXIT.AUTH_ERROR).toBe(5);
    expect(EXIT.NOT_FOUND).toBe(6);
    expect(EXIT.CONFLICT).toBe(7);
    expect(EXIT.PRECONDITION_FAILED).toBe(8);
    expect(EXIT.GATE_FAILED).toBe(9);
  });
});

describe('agent specification CLI commands', () => {
  it('lists revisions within the configured workspace', async () => {
    const previous = process.env['PROMPTSHEON_WORKSPACE_ID'];
    process.env['PROMPTSHEON_WORKSPACE_ID'] = 'ws-specs';
    const client: ApiClient = {
      get: async (path) => {
        expect(path).toBe('/workspaces/ws-specs/agent-specifications');
        return { items: [], total: 0 };
      },
      post: async () => undefined,
    };
    try {
      await expect(specificationListCommand(client)).resolves.toEqual({ items: [], total: 0 });
    } finally {
      if (previous === undefined) delete process.env['PROMPTSHEON_WORKSPACE_ID'];
      else process.env['PROMPTSHEON_WORKSPACE_ID'] = previous;
    }
  });

  it('passes pagination and status filters when configured', async () => {
    const previousWorkspace = process.env['PROMPTSHEON_WORKSPACE_ID'];
    const previousPage = process.env['PROMPTSHEON_PAGE'];
    const previousPageSize = process.env['PROMPTSHEON_PAGE_SIZE'];
    const previousStatus = process.env['PROMPTSHEON_SPEC_STATUS'];
    process.env['PROMPTSHEON_WORKSPACE_ID'] = 'ws-specs';
    process.env['PROMPTSHEON_PAGE'] = '2';
    process.env['PROMPTSHEON_PAGE_SIZE'] = '10';
    process.env['PROMPTSHEON_SPEC_STATUS'] = 'published';
    const client: ApiClient = {
      get: async (path) => {
        expect(path).toBe('/workspaces/ws-specs/agent-specifications?page=2&pageSize=10&status=published');
        return { items: [], total: 0 };
      },
      post: async () => undefined,
    };
    try {
      await expect(specificationListCommand(client)).resolves.toEqual({ items: [], total: 0 });
    } finally {
      if (previousWorkspace === undefined) delete process.env['PROMPTSHEON_WORKSPACE_ID']; else process.env['PROMPTSHEON_WORKSPACE_ID'] = previousWorkspace;
      if (previousPage === undefined) delete process.env['PROMPTSHEON_PAGE']; else process.env['PROMPTSHEON_PAGE'] = previousPage;
      if (previousPageSize === undefined) delete process.env['PROMPTSHEON_PAGE_SIZE']; else process.env['PROMPTSHEON_PAGE_SIZE'] = previousPageSize;
      if (previousStatus === undefined) delete process.env['PROMPTSHEON_SPEC_STATUS']; else process.env['PROMPTSHEON_SPEC_STATUS'] = previousStatus;
    }
  });
});

describe('evidence CLI commands', () => {
  it('encodes evidence filters', async () => {
    const client: ApiClient = {
      get: async (path) => {
        expect(path).toBe('/evidence?eventType=model.called&traceId=trace%2F1');
        return { items: [], total: 0 };
      },
      post: async () => undefined,
    };
    await expect(evidenceListCommand(client, { eventType: 'model.called', traceId: 'trace/1' })).resolves.toEqual({ items: [], total: 0 });
  });

  it('requires a trace id', async () => {
    const client: ApiClient = { get: async () => undefined, post: async () => undefined };
    await expect(evidenceTraceCommand(client, '')).rejects.toThrow(/traceId/);
  });
});

describe('agent specification lineage CLI commands', () => {
  it('passes a validated parent hash when creating a revision', async () => {
    const previousWorkspace = process.env['PROMPTSHEON_WORKSPACE_ID'];
    const previousParent = process.env['PROMPTSHEON_PARENT_HASH'];
    const previousReason = process.env['PROMPTSHEON_CHANGE_REASON'];
    process.env['PROMPTSHEON_WORKSPACE_ID'] = 'ws-specs';
    process.env['PROMPTSHEON_PARENT_HASH'] = 'a'.repeat(64);
    process.env['PROMPTSHEON_CHANGE_REASON'] = 'refine prompt';
    const client: ApiClient = {
      get: async () => undefined,
      post: async (path, body) => {
        expect(path).toBe('/workspaces/ws-specs/agent-specifications');
        expect(body).toEqual(expect.objectContaining({ parentHash: 'a'.repeat(64), changeReason: 'refine prompt' }));
        return { hash: 'b'.repeat(64) };
      },
    };
    const file = await import('node:fs/promises');
    const tempPath = `${process.cwd()}/.tmp-agent-spec-${Date.now()}.json`;
    await file.writeFile(tempPath, '{}', 'utf8');
    try {
      await expect(specificationCreateCommand(client, tempPath, { dryRun: false })).resolves.toEqual({ hash: 'b'.repeat(64) });
    } finally {
      await file.rm(tempPath, { force: true });
      if (previousWorkspace === undefined) delete process.env['PROMPTSHEON_WORKSPACE_ID']; else process.env['PROMPTSHEON_WORKSPACE_ID'] = previousWorkspace;
      if (previousParent === undefined) delete process.env['PROMPTSHEON_PARENT_HASH']; else process.env['PROMPTSHEON_PARENT_HASH'] = previousParent;
      if (previousReason === undefined) delete process.env['PROMPTSHEON_CHANGE_REASON']; else process.env['PROMPTSHEON_CHANGE_REASON'] = previousReason;
    }
  });

  it('rejects malformed parent hashes before reading the specification file', async () => {
    const previousWorkspace = process.env['PROMPTSHEON_WORKSPACE_ID'];
    const previousParent = process.env['PROMPTSHEON_PARENT_HASH'];
    process.env['PROMPTSHEON_WORKSPACE_ID'] = 'ws-specs';
    process.env['PROMPTSHEON_PARENT_HASH'] = 'not-a-hash';
    try {
      await expect(specificationCreateCommand({ get: async () => undefined, post: async () => undefined }, 'missing.json', { dryRun: false })).rejects.toThrow(/PARENT_HASH/);
    } finally {
      if (previousWorkspace === undefined) delete process.env['PROMPTSHEON_WORKSPACE_ID']; else process.env['PROMPTSHEON_WORKSPACE_ID'] = previousWorkspace;
      if (previousParent === undefined) delete process.env['PROMPTSHEON_PARENT_HASH']; else process.env['PROMPTSHEON_PARENT_HASH'] = previousParent;
    }
  });
});

import { makeClient, parseFlags, handleError, type ApiClient } from '../src/output.js';
import { BadArgsError, NetworkError, NotFoundError, AuthError } from '../src/errors.js';

describe('parseFlags', () => {
  it('returns text format by default', () => {
    const { positional, flags } = parseFlags(['login']);
    expect(positional).toEqual(['login']);
    expect(flags.format).toBe('text');
    expect(flags.dryRun).toBe(false);
  });
  it('parses --json', () => {
    const { flags } = parseFlags(['--json', 'login']);
    expect(flags.format).toBe('json');
  });
  it('parses --dry-run', () => {
    const { flags } = parseFlags(['--dry-run', 'release', 'approve', 'rel-1']);
    expect(flags.dryRun).toBe(true);
    expect(flags.format).toBe('text');
  });
  it('ignores flags interleaved with positional args', () => {
    const { positional, flags } = parseFlags(['release', '--json', 'approve', 'rel-1', '--dry-run']);
    expect(positional).toEqual(['release', 'approve', 'rel-1']);
    expect(flags.format).toBe('json');
    expect(flags.dryRun).toBe(true);
  });
});

describe('handleError exit-code mapping', () => {
  it('maps BadArgsError to BAD_ARGS', () => {
    expect(handleError(new BadArgsError('test'), 'text')).toBe(EXIT.BAD_ARGS);
  });
  it('maps NetworkError to NETWORK_ERROR', () => {
    expect(handleError(new NetworkError('boom'), 'text')).toBe(EXIT.NETWORK_ERROR);
  });
  it('maps NotFoundError to NOT_FOUND', () => {
    expect(handleError(new NotFoundError('release', 'rel-1'), 'text')).toBe(EXIT.NOT_FOUND);
  });
  it('maps AuthError to AUTH_ERROR', () => {
    expect(handleError(new AuthError(), 'text')).toBe(EXIT.AUTH_ERROR);
  });
  it('maps a generic Error to UNKNOWN', () => {
    expect(handleError(new Error('boom'), 'text')).toBe(EXIT.UNKNOWN);
  });
  it('emits JSON when format is json', () => {
    const out: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => out.push(args.join(' '));
    try {
      const code = handleError(new BadArgsError('x'), 'json');
      expect(code).toBe(EXIT.BAD_ARGS);
      expect(out.join(' ')).toContain('"code": 2');
      expect(out.join(' ')).toContain('"message": "x"');
    } finally {
      console.log = original;
    }
  });
});

import {
  loginCommand,
  reposListCommand,
  evalGateCommand,
  releaseGetCommand,
  releaseApproveCommand,
  manifestScanCommand,
} from '../src/commands.js';

function fakeClient(handler: (method: string, path: string, body: unknown) => unknown): ApiClient {
  return {
    get: async (path) => handler('GET', path, undefined) as never,
    post: async (path, body) => handler('POST', path, body) as never,
  };
}

describe('commands: argument validation', () => {
  it('evalGateCommand throws BadArgsError when repoId missing', async () => {
    await expect(evalGateCommand(fakeClient(() => null), '', '')).rejects.toThrow(/repoId/);
  });
  it('releaseGetCommand throws BadArgsError when id missing', async () => {
    await expect(releaseGetCommand(fakeClient(() => null), '')).rejects.toThrow(/id/);
  });
  it('releaseApproveCommand throws BadArgsError when id missing', async () => {
    await expect(
      releaseApproveCommand(fakeClient(() => null), '', { dryRun: false }),
    ).rejects.toThrow(/id/);
  });
  it('manifestScanCommand throws BadArgsError when hash missing', async () => {
    await expect(
      manifestScanCommand(fakeClient(() => null), '', { dryRun: false }),
    ).rejects.toThrow(/hash/);
  });
});

describe('commands: requests the server answers', () => {
  it('releaseApproveCommand casts an approve vote on the release approvals route', async () => {
    const sent: Array<[string, string, unknown]> = [];
    const client = fakeClient((method, path, body) => {
      sent.push([method, path, body]);
      return { releaseId: 'rel 1', decision: 'approve', distinctApprovers: 1, approvals: [] };
    });
    const r = await releaseApproveCommand(client, 'rel 1', { dryRun: false });
    expect(sent).toEqual([['POST', '/releases/rel%201/approvals', { decision: 'approve' }]]);
    expect(r).toEqual({ releaseId: 'rel 1', decision: 'approve', distinctApprovers: 1 });
  });
  it('manifestScanCommand reads the manifest and scans it through validation, storing nothing', async () => {
    const manifest = { version: '1', nodes: [] };
    const sent: Array<[string, string, unknown]> = [];
    const client = fakeClient((method, path, body) => {
      sent.push([method, path, body]);
      return method === 'GET' ? manifest : { valid: true, issues: [], security: { verdict: 'warn', findings: [{}, {}] } };
    });
    const r = await manifestScanCommand(client, 'h1', { dryRun: false });
    expect(sent).toEqual([['GET', '/manifests/h1', undefined], ['POST', '/manifests/validate', manifest]]);
    expect(r).toEqual({ verdict: 'warn', findingsCount: 2 });
  });
  it('manifestScanCommand fails when the stored manifest no longer validates', async () => {
    const client = fakeClient((method) => (method === 'GET' ? {} : { valid: false, issues: [{ message: 'x' }] }));
    await expect(manifestScanCommand(client, 'h1', { dryRun: false })).rejects.toThrow(/no longer passes validation/);
  });
});

describe('commands: dry-run paths', () => {
  it('releaseApproveCommand dry-run does not call post', async () => {
    let called = false;
    const client = fakeClient(() => {
      called = true;
      return null;
    });
    const r = await releaseApproveCommand(client, 'rel-1', { dryRun: true });
    expect(called).toBe(false);
    expect((r as { dryRun: true }).dryRun).toBe(true);
  });
  it('manifestScanCommand dry-run does not call post', async () => {
    let called = false;
    const client = fakeClient(() => {
      called = true;
      return null;
    });
    const r = await manifestScanCommand(client, 'h1', { dryRun: true });
    expect(called).toBe(false);
    expect((r as { dryRun: true }).dryRun).toBe(true);
  });
});

describe('commands: real paths', () => {
  it('loginCommand returns the parsed user', async () => {
    const client = fakeClient(() => ({
      user: { id: 'u-1', email: 'a@b', role: 'admin' },
    }));
    const r = await loginCommand(client);
    expect(r.user.id).toBe('u-1');
  });
  it('reposListCommand requires PROMPTSHEON_WORKSPACE_ID', async () => {
    const prev = process.env['PROMPTSHEON_WORKSPACE_ID'];
    delete process.env['PROMPTSHEON_WORKSPACE_ID'];
    try {
      await expect(reposListCommand(fakeClient(() => []))).rejects.toThrow(/WORKSPACE_ID/);
    } finally {
      if (prev !== undefined) process.env['PROMPTSHEON_WORKSPACE_ID'] = prev;
    }
  });
  it('reposListCommand passes workspaceId through', async () => {
    process.env['PROMPTSHEON_WORKSPACE_ID'] = 'ws-x';
    const client = fakeClient((method, path) => {
      expect(method).toBe('GET');
      expect(path).toBe('/repos?workspaceId=ws-x');
      return [{ id: 'r1', name: 'repo', slug: 'r' }];
    });
    const r = await reposListCommand(client);
    expect(r).toHaveLength(1);
  });
  it('evalGateCommand gates on the trials in the file, never on invented ones', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gate-'));
    try {
      const trials = [{ caseId: 'refund-1', output: 'Refunded.', toolCalls: [{ tool: 'issue_refund', args: { order_id: 'A1' } }] }];
      await writeFile(join(root, 'trials.json'), JSON.stringify(trials));
      const posted: unknown[] = [];
      const client = fakeClient((_method, path, body) => { posted.push({ path, body }); return { ok: false, score: 0.4 }; });
      await expect(evalGateCommand(client, 'repo-1', join(root, 'trials.json'))).resolves.toEqual({ ok: false, score: 0.4 });
      expect(posted).toEqual([{ path: '/repos/repo-1/eval-gate', body: { trials } }]);

      await writeFile(join(root, 'empty.json'), '[]');
      await expect(evalGateCommand(client, 'repo-1', join(root, 'empty.json'))).rejects.toThrow(/non-empty JSON array/);
      await expect(evalGateCommand(client, 'repo-1', join(root, 'missing.json'))).rejects.toThrow(BadArgsError);
      await expect(evalGateCommand(client, 'repo-1', '')).rejects.toThrow(/trials file/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('makeClient dry run', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('shows that a key will be sent without printing the key', async () => {
    vi.stubEnv('PROMPTSHEON_API_KEY', 'psk_live_should_never_print');
    const preview = await makeClient().post('/specifications/abc/publish', {}, { dryRun: true });
    expect(JSON.stringify(preview)).not.toContain('psk_live_should_never_print');
    expect(preview).toMatchObject({ dryRun: true, headers: { authorization: 'Bearer [redacted]' } });
  });
});

describe('knowledge bundle commands', () => {
  const roots: string[] = [];
  const tempDir = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), 'okf-'));
    roots.push(root);
    return root;
  };
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });
  const BUNDLE = {
    files: [
      { path: 'index.md', content: '---\nokf_version: "0.2"\n---\n# Knowledge\n' },
      { path: 'policies/refunds.md', content: '---\ntype: Policy\n---\nRefunds within 17 days.\n' },
    ],
  };

  it('exports into a new directory and imports the same files back', async () => {
    const directory = join(await tempDir(), 'kb');
    await expect(knowledgeExportCommand(fakeClient(() => BUNDLE), directory)).resolves.toEqual({ directory, files: 2 });
    expect(await readFile(join(directory, 'policies', 'refunds.md'), 'utf8')).toBe(BUNDLE.files[1]?.content);

    const posted: unknown[] = [];
    await knowledgeImportCommand(fakeClient((_method, _path, body) => { posted.push(body); return { imported: 1, issues: [] }; }), directory, { dryRun: false });
    expect(posted).toEqual([BUNDLE]);
  });

  it('refuses to export over existing files, which could resurrect removed concepts', async () => {
    const directory = await tempDir();
    await writeFile(join(directory, 'stale.md'), 'old');
    await expect(knowledgeExportCommand(fakeClient(() => BUNDLE), directory)).rejects.toThrow(BadArgsError);
  });

  it('refuses a server path that would escape the export directory', async () => {
    const directory = join(await tempDir(), 'kb');
    for (const path of ['../escape.md', '/etc/escape.md', 'a//b.md', 'a\\b.md', 'notes.txt']) {
      await expect(knowledgeExportCommand(fakeClient(() => ({ files: [{ path, content: 'x' }] })), directory), path).rejects.toThrow(/malformed/);
    }
  });

  it('lists the files a dry-run import would send without sending them', async () => {
    const directory = join(await tempDir(), 'kb');
    await knowledgeExportCommand(fakeClient(() => BUNDLE), directory);
    const client = fakeClient(() => { throw new Error('sent'); });
    await expect(knowledgeImportCommand(client, directory, { dryRun: true }))
      .resolves.toEqual({ dryRun: true, wouldPost: { method: 'POST', path: '/knowledge/bundle', files: ['index.md', 'policies/refunds.md'] } });
  });

  it('rejects an import from a missing or empty directory', async () => {
    const root = await tempDir();
    await expect(knowledgeImportCommand(fakeClient(() => null), join(root, 'missing'), { dryRun: false })).rejects.toThrow(/not a directory/);
    await expect(knowledgeImportCommand(fakeClient(() => null), root, { dryRun: false })).rejects.toThrow(/no Markdown/);
  });
});

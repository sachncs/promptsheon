import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { codeOf, sourceFiles } from './helpers/source-scan.js';

/**
 * Where the server may cause a side effect outside its database. Every site
 * is listed with the choke point that governs it; a new site fails this test
 * until it is added here deliberately, and a listed site that no longer
 * exists fails it too, so the list stays exact.
 */
const SIDE_EFFECT_KINDS = {
  /** Outbound network: global fetch, undici, Node's network modules and SDKs that open connections. */
  network: {
    pattern: /(?<![.\w])fetch\((?!\))|(?<![.\w])=\s*fetch\b|from '(?:undici|node:(?:http|https|net|tls|dgram|dns|dns\/promises)|@aws-sdk\/[^']+|@strands-agents\/sdk\/(?:models\/[^']+|telemetry)|openai|@anthropic-ai\/[^']+)'/,
    allowed: {
      'security/outbound-url.ts': 'the egress choke point: URL policy, resolved-address checks and the pinned dispatcher',
      'llm/provider-http.ts': 'provider HTTP for the LLM router; caller-supplied base URLs pass the egress policy first',
      'llm/router.ts': 'Bedrock SDK and the pinned dispatcher for caller-supplied base URLs',
      'agents/model.ts': 'Strands provider models; the only place a provider model is built',
      'llm/anthropic-cost-report.ts': 'the Anthropic Admin cost report, a fixed first-party endpoint',
      'firewall/forwarder.ts': 'the firewall sidecar forwarding to its configured upstream, checked at startup by validateEndpointUrl',
      'replication/targets.ts': 'audit-chain replication to its configured target, checked by validateEndpointUrl before use',
      'observability/setup.ts': 'OpenTelemetry export to the configured collector, checked at boot by validateEndpointUrl',
    },
  },
  /** Filesystem access outside the database. */
  filesystem: {
    pattern: /from 'node:fs(?:\/promises)?'/,
    allowed: {
      'config/env.ts': 'reads the environment file at boot',
      'audit/export-signer.ts': 'reads the export signing key file once at boot',
      'policy/authorizer.ts': 'reads Cedar policy files',
      'policy/regression.ts': 'reads Cedar policy regression fixtures',
      'db/backup.ts': 'writes database backups',
      'db/restore-drill-cli.ts': 'the restore-drill command line tool',
      'security/benchmark-cli.ts': 'the security benchmark command line tool',
      'sessions/legacy-import.ts': 'moves the legacy session file aside after importing it',
      'snapshots/store.ts': 'agent snapshot files',
      'repos/vault-extras.ts': 'writes organization export files, mode 0600, to the configured export directory',
      'preconditions/command-runner.ts': 'a fresh empty working directory per precondition check, removed when the check ends',
      'preconditions/run-as.ts': 'at startup only: a throwaway working directory, owned by the configured precondition account, for the probe that proves processes can run as it',
    },
  },
  /** Child processes, threads and code evaluation: allowed only where nothing caller-supplied is evaluated. */
  process: {
    pattern: /from 'node:(?:child_process|worker_threads|cluster|vm)'|\beval\(|new Function\(/,
    allowed: {
      'security/bounded-regex.ts': 'node:vm only for its watchdog timeout around one fixed script, regex.test(input); caller-supplied patterns are data, never evaluated as code',
      'preconditions/command-runner.ts': 'runs an admin-written precondition argv: no shell, an environment built from nothing, a temp working directory, no stdin, timeout and output cap; only operator-allowed programs reach it (PreconditionGate)',
      'preconditions/run-as.ts': 'at startup only: runs the fixed /usr/bin/id to read the configured precondition account and to prove a process can start as it; nothing admin-written',
    },
  },
  /** Provider model construction: models are built in one place and billed through the spend gate or the executor. */
  model: {
    pattern: /\bcreateModel\(|new (?:OpenAIModel|AnthropicModel|BedrockModel|CancellableAnthropicModel)\(/,
    allowed: {
      'agents/model.ts': 'defines createModel',
      'agents/spend-gated-model.ts': 'meteredModelFactory: every non-execution agent model, spend-gated',
      'agents/executor/node-builder.ts': 'execution nodes, gated by the executor\'s reservation and per-call spend guard',
    },
  },
} satisfies Record<string, { pattern: RegExp; allowed: Record<string, string> }>;

type Kind = keyof typeof SIDE_EFFECT_KINDS;

/** Files under `root` that match each kind's pattern, as paths relative to `root`. */
function sideEffectSites(root: string): Record<Kind, string[]> {
  const files = sourceFiles(root).map((path) => ({ file: relative(root, path), code: codeOf(path) }));
  const sites = {} as Record<Kind, string[]>;
  for (const kind of Object.keys(SIDE_EFFECT_KINDS) as Kind[]) {
    sites[kind] = files.filter(({ code }) => SIDE_EFFECT_KINDS[kind].pattern.test(code)).map(({ file }) => file).sort();
  }
  return sites;
}

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

describe('side-effect boundary', () => {
  const sites = sideEffectSites(SRC);

  it.each(Object.keys(SIDE_EFFECT_KINDS) as Kind[])('allows %s side effects only at the listed choke points', (kind) => {
    const allowed = Object.keys(SIDE_EFFECT_KINDS[kind].allowed).sort();
    expect(sites[kind].filter((file) => !allowed.includes(file)), `unlisted ${kind} side effect: route it through a choke point or list it with a reason`).toEqual([]);
    expect(allowed.filter((file) => !sites[kind].includes(file)), `listed ${kind} site no longer exists: remove it`).toEqual([]);
  });

  it('reports a planted side effect of every kind', () => {
    const root = mkdtempSync(join(tmpdir(), 'side-effects-'));
    try {
      writeFileSync(join(root, 'leak.ts'), [
        "import { writeFile } from 'node:fs/promises';",
        "import { exec } from 'node:child_process';",
        "export const send = () => fetch('https://example.com');",
        "export const model = () => createModel(config);",
      ].join('\n'));
      writeFileSync(join(root, 'documented.ts'), "// fetch('https://example.com') is only mentioned here\nexport const x = 1;\n");
      expect(sideEffectSites(root)).toEqual({ network: ['leak.ts'], filesystem: ['leak.ts'], process: ['leak.ts'], model: ['leak.ts'] });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

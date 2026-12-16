#!/usr/bin/env node
/**
 * Promptsheon CLI — subcommand harness for the Fastify API.
 *
 * Stable exit codes (see ./version.ts):
 *   0 OK, 1 UNKNOWN, 2 BAD_ARGS, 3 API_ERROR, 4 NETWORK_ERROR,
 *   5 AUTH_ERROR, 6 NOT_FOUND, 7 CONFLICT, 8 PRECONDITION_FAILED, 9 GATE_FAILED,
 *   10 SIGNATURE_INVALID
 *
 * Flags (apply to every subcommand):
 *   --json   output the raw response as JSON
 *   --dry-run  print the would-be request, do not fire it
 *
 * Auth via env:
 *   PROMPTSHEON_API_URL=http://127.0.0.1:8080
 *   PROMPTSHEON_API_KEY=<org-scoped bearer>
 *   PROMPTSHEON_WORKSPACE_ID=<uuid>     — required by `repos list`
 */
import { PROMPTSHEON_CLI_VERSION, EXIT } from './version.js';
import { makeClient, parseFlags, print, handleError } from './output.js';
import {
  describeEvidenceExport,
  describeEvidenceVerify,
  evalGateCommand,
  evidenceExportCommand,
  evidenceListCommand,
  evidenceSigningKeyCommand,
  evidenceSigningKeysCommand,
  evidenceTraceCommand,
  evidenceVerifyCommand,
  formatKeyring,
  executionCancelCommand,
  executionGetCommand,
  executionMetricsCommand,
  executionSubmitCommand,
  knowledgeExportCommand,
  knowledgeImportCommand,
  loginCommand,
  manifestScanCommand,
  releaseApproveCommand,
  releaseGetCommand,
  reposListCommand,
  specificationCreateCommand,
  specificationDiffCommand,
  specificationGetCommand,
  specificationLineageCommand,
  specificationListCommand,
  specificationPublishCommand,
  specificationValidateCommand,
} from './commands.js';

function usage(): void {
  console.log(`promptsheon v${PROMPTSHEON_CLI_VERSION}

Usage:
  promptsheon [--json] [--dry-run] <command> [args]

Commands:
  version                            print the CLI version + exit 0
  login                              verify the API key works
  repos list                         list repositories in the workspace
  eval gate <repoId> <trials.json>   gate a repo on graded trials; exits 9 if it fails
  release get <id>                   show a release's current state
  release approve <id>               vote to approve a release (maker-checker)
  manifest scan <hash>               scan a manifest through the T2-3 scanner
  spec validate <file>               validate an agent specification JSON file
  spec list                          list agent specification revisions
  spec create <file>                 create a draft agent specification
  spec get <hash>                    inspect an agent specification
  spec diff <left> <right>           diff two specification hashes
  spec lineage <hash>                show specification lineage
  spec publish <hash>                publish a specification revision
  execution submit <hash> <file> <key> submit a durable execution job
  execution get <id>                 inspect a durable execution job
  execution cancel <id>              cancel a durable execution job
  execution metrics                  show execution queue metrics
  evidence list                      list execution evidence
  evidence trace <id>                show evidence for one trace
  evidence export <file>             save every page of the evidence export (<file>, then
                                     <name>.page-2<ext>, ...), each with <page>.sig when signed
  evidence signing-key               show the public key that signs new exports
  evidence signing-keys              show every signing public key, retired ones included
  evidence verify <file> <keys.pem> [sig]
                                     verify a signed export offline with the key its
                                     signature names; exits 10 if invalid
  knowledge export <dir>             write organization knowledge as an OKF bundle
  knowledge import <dir>             import an OKF bundle (admin; all or nothing)

Env:
  PROMPTSHEON_API_URL                default http://127.0.0.1:8080
  PROMPTSHEON_API_KEY                org-scoped bearer token
  PROMPTSHEON_WORKSPACE_ID           required by 'repos list'
`);
}

async function main(argv: string[]): Promise<number> {
  // argv[0] = node, argv[1] = entrypoint, argv[2..] = user args
  const userArgs = argv.slice(2);
  if (userArgs.length === 0 || userArgs.includes('--help') === true || userArgs.includes('-h') === true) {
    usage();
    return EXIT.OK;
  }
  const { positional, flags } = parseFlags(userArgs);
  const cmd = positional[0];

  if (cmd === 'version') {
    print(flags.format, { version: PROMPTSHEON_CLI_VERSION });
    return EXIT.OK;
  }

  const client = makeClient();

  try {
    switch (cmd) {
        case 'login': {
          const me = await loginCommand(client);
          print(flags.format, me);
          return EXIT.OK;
        }
        case 'repos': {
          if (positional[1] !== 'list') {
            usage();
            return EXIT.BAD_ARGS;
          }
          const list = await reposListCommand(client);
          print(flags.format, list);
          return EXIT.OK;
        }
        case 'eval': {
          if (positional[1] !== 'gate') {
            usage();
            return EXIT.BAD_ARGS;
          }
          const result = await evalGateCommand(client, positional[2] ?? '', positional[3] ?? '');
          print(flags.format, result);
          return result.ok ? EXIT.OK : EXIT.GATE_FAILED;
        }
        case 'release': {
          const sub = positional[1];
          if (sub === 'get') {
            const r = await releaseGetCommand(client, positional[2] ?? '');
            print(flags.format, r);
            return EXIT.OK;
          }
          if (sub === 'approve') {
            const r = await releaseApproveCommand(client, positional[2] ?? '', {
              dryRun: flags.dryRun,
            });
            print(flags.format, r);
            // Dry-run of a mutating command is a safe no-op; treat as OK.
            return EXIT.OK;
          }
          usage();
          return EXIT.BAD_ARGS;
        }
        case 'manifest': {
          if (positional[1] !== 'scan') {
            usage();
            return EXIT.BAD_ARGS;
          }
          const r = await manifestScanCommand(client, positional[2] ?? '', {
            dryRun: flags.dryRun,
          });
          print(flags.format, r);
          return EXIT.OK;
        }
        case 'knowledge': {
          const sub = positional[1];
          if (sub === 'export') {
            print(flags.format, await knowledgeExportCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'import') {
            print(flags.format, await knowledgeImportCommand(client, positional[2] ?? '', { dryRun: flags.dryRun }));
            return EXIT.OK;
          }
          usage();
          return EXIT.BAD_ARGS;
        }
        case 'spec': {
          const sub = positional[1];
          if (sub === 'validate') {
            print(flags.format, await specificationValidateCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'list') {
            print(flags.format, await specificationListCommand(client));
            return EXIT.OK;
          }
          if (sub === 'create') {
            print(flags.format, await specificationCreateCommand(client, positional[2] ?? '', { dryRun: flags.dryRun }));
            return EXIT.OK;
          }
          if (sub === 'get') {
            print(flags.format, await specificationGetCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'diff') {
            print(flags.format, await specificationDiffCommand(client, positional[2] ?? '', positional[3] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'lineage') {
            print(flags.format, await specificationLineageCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'publish') {
            print(flags.format, await specificationPublishCommand(client, positional[2] ?? '', { dryRun: flags.dryRun }));
            return EXIT.OK;
          }
          usage();
          return EXIT.BAD_ARGS;
        }
        case 'execution': {
          const sub = positional[1];
          if (sub === 'submit') {
            print(flags.format, await executionSubmitCommand(client, positional[2] ?? '', positional[3] ?? '', positional[4] ?? '', { dryRun: flags.dryRun }));
            return EXIT.OK;
          }
          if (sub === 'get') {
            print(flags.format, await executionGetCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'cancel') {
            print(flags.format, await executionCancelCommand(client, positional[2] ?? '', { dryRun: flags.dryRun }));
            return EXIT.OK;
          }
          if (sub === 'metrics') {
            print(flags.format, await executionMetricsCommand(client));
            return EXIT.OK;
          }
          usage();
          return EXIT.BAD_ARGS;
        }
        case 'evidence': {
          const sub = positional[1];
          if (sub === 'list') {
            const options = {
              ...(positional[2] === undefined ? {} : { agentHash: positional[2] }),
              ...(positional[3] === undefined ? {} : { eventType: positional[3] }),
              ...(positional[4] === undefined ? {} : { traceId: positional[4] }),
            };
            print(flags.format, await evidenceListCommand(client, options));
            return EXIT.OK;
          }
          if (sub === 'trace') {
            print(flags.format, await evidenceTraceCommand(client, positional[2] ?? ''));
            return EXIT.OK;
          }
          if (sub === 'export') {
            const result = await evidenceExportCommand(client, positional[2] ?? '');
            print(flags.format, flags.format === 'text' ? describeEvidenceExport(result) : result);
            return EXIT.OK;
          }
          if (sub === 'signing-key') {
            const key = await evidenceSigningKeyCommand(client);
            const pem = (key as { publicKeyPem?: unknown }).publicKeyPem;
            // In text mode print only the PEM so it can be redirected straight into a key file.
            print(flags.format, flags.format === 'text' && typeof pem === 'string' ? pem.trimEnd() : key);
            return EXIT.OK;
          }
          if (sub === 'signing-keys') {
            const keys = await evidenceSigningKeysCommand(client);
            // In text mode print a keyring that `evidence verify` reads: each PEM after a comment naming its key id.
            print(flags.format, flags.format === 'text' ? formatKeyring(keys) : keys);
            return EXIT.OK;
          }
          if (sub === 'verify') {
            const result = await evidenceVerifyCommand(positional[2] ?? '', positional[3] ?? '', ...(positional[4] === undefined ? [] : [positional[4]]));
            print(flags.format, flags.format === 'text' ? describeEvidenceVerify(result) : result);
            return result.valid ? EXIT.OK : EXIT.SIGNATURE_INVALID;
          }
          usage();
          return EXIT.BAD_ARGS;
        }
        default:
          usage();
          return EXIT.BAD_ARGS;
      }
  } catch (err) {
    return handleError(err, flags.format);
  }
}

main(process.argv).then(
  (code) => {
    process.exit(code);
  },
  (err) => {
    console.error(err);
    process.exit(EXIT.UNKNOWN);
  },
);

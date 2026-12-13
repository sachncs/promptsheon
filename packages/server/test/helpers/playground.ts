import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import type { Gateway } from '../../src/llm/gateway.js';
import { playgroundCompleteTask, playgroundSweepTask } from '../../src/application/playground-tasks.js';
import { LocalKms, VaultRepo } from '../../src/repos/vault.js';
import { registerModelTaskRoutes } from '../../src/routes/model-tasks.js';
import { registerPlaygroundRoutes } from '../../src/routes/playground.js';
import type { OutboundUrlPolicy } from '../../src/security/outbound-url.js';
import { buildTestDb } from './db.js';
import { startModelTasks, type ModelTaskHarness } from './model-tasks.js';

/** The playground as the server composes it over a test database: its tasks, and the vault that seals callers' keys. */
export interface PlaygroundHarness {
  db: Database.Database;
  tasks: ModelTaskHarness;
  vault: VaultRepo;
  /** Stop the task worker and close the database; close the app first. */
  stop(): Promise<void>;
}

/**
 * Register the playground and model-task routes on `app`, running each
 * playground call as a durable task through `gateway` on a fresh test
 * database. The organizations `orgIds` are seeded, as jobs belong to one.
 */
export function registerTestPlayground(
  app: FastifyInstance,
  gateway: Pick<Gateway, 'complete'>,
  outboundPolicy: OutboundUrlPolicy = {},
  orgIds: readonly string[] = ['org-1'],
): PlaygroundHarness {
  const db = buildTestDb();
  for (const id of orgIds) {
    db.prepare("INSERT OR IGNORE INTO orgs (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')").run(id, id, id);
  }
  const vault = new VaultRepo(db, new LocalKms(db));
  // As the server does at startup: the keyring has an active wrapped key before any call seals with it.
  vault.secureKeyring();
  const tasks = startModelTasks(db, {
    'playground-complete': playgroundCompleteTask({ gateway, sealer: vault }),
    'playground-sweep': playgroundSweepTask({ gateway, sealer: vault }),
  });
  registerPlaygroundRoutes(app, { tasks: tasks.service, sealer: vault, outboundPolicy });
  registerModelTaskRoutes(app, tasks.service);
  return {
    db,
    tasks,
    vault,
    stop: async () => {
      await tasks.stop();
      db.close();
    },
  };
}

/**
 * Knowledge tools for eval cases: the production knowledge.* adapters over
 * an in-memory database seeded by importing the OKF bundle in
 * `knowledge-bundle/`. Seeding goes through the real import path, so the
 * bundle must stay conformant and ontology-clean for any case to run.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OkfFile } from '@promptsheon/shared';
import type { ToolAdapter } from '../src/application/execution-ports.js';
import { KnowledgeService } from '../src/application/knowledge-service.js';
import { KnowledgeRepo } from '../src/repos/knowledge.js';
import { createKnowledgeToolAdapters } from '../src/tools/knowledge.js';
import { buildTestDb } from '../test/helpers/db.js';
import type { RunRecorder } from './recorder.js';
import { recordingTool } from './tools.js';

const BUNDLE_DIR = fileURLToPath(new URL('./knowledge-bundle/', import.meta.url));
/** Fixed clock so staleness is the same in live runs and replays. */
const EVAL_NOW = new Date('2026-12-10T00:00:00Z');

function readBundleFiles(directory: string): OkfFile[] {
  return readdirSync(directory, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return { path: relative(directory, path).split('\\').join('/'), content: readFileSync(path, 'utf8') };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Recorded knowledge tools reading `organizationId`'s copy of the eval
 * bundle. Call `close` when the run ends.
 */
export function buildKnowledgeEvalTools(recorder: RunRecorder, organizationId: string): { tools: ToolAdapter[]; close: () => void } {
  const db = buildTestDb();
  const knowledge = new KnowledgeService({ repo: new KnowledgeRepo(db), now: () => EVAL_NOW });
  knowledge.importBundle(organizationId, readBundleFiles(BUNDLE_DIR), 'process:eval-seed');
  return {
    tools: createKnowledgeToolAdapters(knowledge).map((tool) => recordingTool(recorder, tool)),
    close: () => db.close(),
  };
}

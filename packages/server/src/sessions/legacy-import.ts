import { readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { ConversationSessionRepo } from '../repos/conversation-session.js';

/** Suffix given to a session file once its session is in the database. */
export const IMPORTED_SESSION_SUFFIX = '.imported';

/**
 * A session file written by the earlier file store. `organizationId` is
 * absent from files written before sessions were organization-scoped.
 */
const LegacySessionFileSchema = z.object({
  sessionId: z.string().uuid(),
  organizationId: z.string().min(1).optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.array(z.object({ text: z.string() })),
  })),
  appState: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Outcome of {@link importLegacySessionFiles}. */
export interface LegacySessionImport {
  imported: number;
  /** Files left in place, named so an operator can inspect them. */
  skipped: Array<{ file: string; reason: string }>;
}

/**
 * Moves sessions saved as JSON files by the earlier file store into the
 * database, once. A file is renamed with {@link IMPORTED_SESSION_SUFFIX}
 * after its session is stored, so a restart does not import it again. A
 * file that names no organization goes to `legacyOrganizationId` when there
 * is one; a file that cannot be read, parsed or owned is left in place and
 * reported rather than dropped.
 */
export async function importLegacySessionFiles(
  directory: string,
  sessions: ConversationSessionRepo,
  legacyOrganizationId: string | null,
): Promise<LegacySessionImport> {
  const result: LegacySessionImport = { imported: 0, skipped: [] };
  let files: string[];
  try {
    files = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }
  for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
    const path = join(directory, file);
    try {
      const stored = LegacySessionFileSchema.parse(JSON.parse(await readFile(path, 'utf8')));
      const organizationId = stored.organizationId ?? legacyOrganizationId;
      if (organizationId === null) {
        result.skipped.push({ file, reason: 'names no organization and more than one organization exists' });
        continue;
      }
      if (sessions.importSession({ ...stored, organizationId })) result.imported++;
      await rename(path, `${path}${IMPORTED_SESSION_SUFFIX}`);
    } catch (error) {
      result.skipped.push({ file, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

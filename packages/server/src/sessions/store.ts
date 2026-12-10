import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Message, type Message as MessageType } from '@strands-agents/sdk';

/** A message to append to a session: role and content. */
export interface SessionMessageInput {
  role: 'user' | 'assistant';
  content: Array<{ text: string }>;
}

/** Stored session: its owning organization, messages and application state with timestamps. */
export interface SessionState {
  sessionId: string;
  organizationId: string;
  messages: MessageType[];
  appState: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** Options of {@link SessionStore}. */
export interface SessionStoreOptions {
  /** Directory holding one `<sessionId>.json` file per session. */
  storageDir?: string;
  /** Whether sessions are written to and restored from `storageDir`. */
  persist?: boolean;
  /**
   * Organization that adopts stored sessions written before sessions named
   * their organization. Set it only when exactly one organization exists, so
   * no session can be handed to the wrong tenant; when unset such sessions
   * stay invisible.
   */
  legacyOrganizationId?: string;
}

/**
 * Shape of a session file. Messages are the role and text blocks the routes
 * accept; `organizationId` is absent from files written before sessions were
 * organization-scoped.
 */
const StoredSessionSchema = z.object({
  sessionId: z.string().min(1),
  organizationId: z.string().min(1).optional(),
  messages: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.array(z.object({ text: z.string() })),
  })),
  appState: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/**
 * In-memory + optional disk-backed conversation sessions.
 *
 * - keeps sessions in memory, keyed by id
 * - persists each change to disk when enabled
 * - restores sessions from disk on startup
 *
 * Every session belongs to one organization and every lookup is scoped by it:
 * another organization's session behaves exactly like a missing one. A stored
 * session that names no organization is adopted by `legacyOrganizationId`
 * (and saved with it) when that is set, and otherwise never loaded.
 */
export class SessionStore {
  private sessions = new Map<string, SessionState>();
  private storageDir: string;
  private persistEnabled: boolean;
  private readonly legacyOrganizationId: string | undefined;

  constructor(opts: SessionStoreOptions) {
    this.storageDir = opts.storageDir ?? '';
    this.persistEnabled = opts.persist ?? false;
    this.legacyOrganizationId = opts.legacyOrganizationId;
  }

  async init(): Promise<void> {
    if (!this.persistEnabled || !this.storageDir) return;
    await mkdir(this.storageDir, { recursive: true });
    // Load existing sessions
    const fs = await import('node:fs/promises');
    const files = await fs.readdir(this.storageDir);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const content = await fs.readFile(join(this.storageDir, f), 'utf-8');
      let stored: z.infer<typeof StoredSessionSchema>;
      try {
        stored = StoredSessionSchema.parse(JSON.parse(content));
      } catch {
        continue; // skip malformed
      }
      const organizationId = stored.organizationId ?? this.legacyOrganizationId;
      if (organizationId === undefined) continue;
      const state: SessionState = {
        sessionId: stored.sessionId,
        organizationId,
        messages: stored.messages.map((message) => Message.fromJSON(message)),
        appState: stored.appState,
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
      };
      this.sessions.set(state.sessionId, state);
      if (stored.organizationId === undefined) await this.persist(state);
    }
  }

  /** Creates an empty session owned by `organizationId`. */
  async create(organizationId: string): Promise<SessionState> {
    const sessionId = randomUUID();
    const now = new Date().toISOString();
    const state: SessionState = {
      sessionId,
      organizationId,
      messages: [],
      appState: {},
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(sessionId, state);
    await this.persist(state);
    return state;
  }

  /** The organization's session, or null when it does not exist in that organization. */
  get(sessionId: string, organizationId: string): SessionState | null {
    const state = this.sessions.get(sessionId);
    return state?.organizationId === organizationId ? state : null;
  }

  /** Appends to the organization's session; null when it does not exist in that organization. */
  async appendMessages(sessionId: string, organizationId: string, messages: SessionMessageInput[]): Promise<SessionState | null> {
    const state = this.get(sessionId, organizationId);
    if (!state) return null;
    state.messages.push(...messages.map((message) => Message.fromMessageData(message)));
    state.updatedAt = new Date().toISOString();
    await this.persist(state);
    return state;
  }

  /** Deletes the organization's session; false when it does not exist in that organization. */
  async delete(sessionId: string, organizationId: string): Promise<boolean> {
    const existed = this.get(sessionId, organizationId) !== null && this.sessions.delete(sessionId);
    if (existed && this.persistEnabled && this.storageDir) {
      const fs = await import('node:fs/promises');
      try {
        await fs.unlink(join(this.storageDir, `${sessionId}.json`));
      } catch {
        // ignore
      }
    }
    return existed;
  }

  /** The organization's sessions. */
  list(organizationId: string): SessionState[] {
    return Array.from(this.sessions.values()).filter((state) => state.organizationId === organizationId);
  }

  private async persist(state: SessionState): Promise<void> {
    if (!this.persistEnabled || !this.storageDir) return;
    const fs = await import('node:fs/promises');
    const path = join(this.storageDir, `${state.sessionId}.json`);
    await fs.writeFile(path, JSON.stringify(state, null, 2), 'utf-8');
  }
}

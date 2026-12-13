import type { Org, User } from './api';
import type { Session } from './session';

/**
 * The authenticated reads that say who the browser's credential belongs to.
 * Every answer comes from the credential itself, never from install-wide
 * metadata such as the first administrator.
 */
export interface CallerIdentitySource {
  /** The user the credential authenticates (`GET /api/users/me`). */
  currentUser(): Promise<User>;
  /** The organizations that user belongs to (`GET /api/orgs`). */
  organizations(): Promise<Org[]>;
  /** The organization, or null unless it is the one the credential is scoped to (`GET /api/orgs/:id`). */
  organization(id: string): Promise<Org | null>;
}

/** Thrown when the credential's user belongs to no organization the server will scope it to. */
export class NoActiveOrganizationError extends Error {
  constructor() {
    super('This API key is not scoped to an organization you belong to.');
    this.name = 'NoActiveOrganizationError';
  }
}

/**
 * Builds the browser session for whoever the current credential (the session
 * cookie) authenticates.
 *
 * A user may belong to several organizations while a credential is scoped to
 * exactly one, and only that one answers `GET /api/orgs/:id`; the active
 * organization is the member organization that answers. Rejects with the
 * underlying error when the credential is refused, and with
 * {@link NoActiveOrganizationError} when no member organization answers.
 */
export async function resolveCallerSession(source: CallerIdentitySource, provider: string | null): Promise<Session> {
  const [user, organizations] = await Promise.all([source.currentUser(), source.organizations()]);
  const answers = await Promise.all(organizations.map((org) => source.organization(org.id)));
  const active = answers.find((org): org is Org => org !== null);
  if (!active) throw new NoActiveOrganizationError();
  return {
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    orgId: active.id,
    orgName: active.name,
    provider,
    completedAt: new Date().toISOString(),
  };
}

import type { UserRole } from './user.js';

/** Stored API key. Only the hash and a display prefix are kept; the token is shown once at creation. */
export interface ApiKey {
  id: string;
  userId: string;
  organizationId: string | null;
  name: string;
  keyHash: string;
  keyPrefix: string;
  role: UserRole;
  expiresAt: string | null;
  lastUsed: string | null;
  createdAt: string;
  revoked: boolean;
}

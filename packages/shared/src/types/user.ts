/** A user's role in the product. */
export type UserRole = 'admin' | 'editor' | 'reader' | 'system';

/** A user account. */
export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  createdAt: string;
  updatedAt: string;
}

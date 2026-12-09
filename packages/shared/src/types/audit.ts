/**
 * One entry of the hash-linked audit log: who did what to which resource, and the hashes that chain
 * it to its predecessor.
 */
export interface AuditEntry {
  id: string;
  userId: string;
  action: string;
  resource: string;
  details: string;
  timestamp: string;
  previousHash: string;
  entryHash: string;
  timestampStr: string;
  resourceKind: string;
  resourceId: string;
}

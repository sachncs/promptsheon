/** A stored response replayed when a request repeats its idempotency key. */
export interface IdempotencyRecord {
  key: string;
  statusCode: number;
  headers: string;
  body: Buffer;
  expiresAt: string;
}

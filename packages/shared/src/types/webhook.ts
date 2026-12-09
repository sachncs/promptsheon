/** A registered webhook with its subscribed events and encrypted signing secret. */
export interface WebhookEndpoint {
  id: string;
  url: string;
  events: string;
  active: boolean;
  secretCiphertext: Buffer | null;
  createdAt: string;
}

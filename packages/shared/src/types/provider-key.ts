/** A stored provider API key. The key is kept encrypted and is never returned in plaintext. */
export interface ProviderKey {
  id: string;
  providerName: string;
  keyName: string;
  encryptedKey: Buffer;
  createdAt: string;
  updatedAt: string;
  rotatedAt: string | null;
  lastUsedAt: string | null;
}

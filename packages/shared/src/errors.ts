/** Raised when a resource does not exist; the message names the resource and id. */
export class NotFoundError extends Error {
  constructor(resource: string, id: string) {
    super(`${resource} ${id} not found`);
    this.name = 'NotFoundError';
  }
}
/**
 * Error code of a refusal to anyone but a platform operator: a request whose
 * effect spans every organization, such as rotating the platform-wide vault
 * key, made by one organization's member.
 */
export const OPERATOR_ONLY_ERROR_CODE = 'OPERATOR_ONLY';

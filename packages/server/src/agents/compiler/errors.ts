/**
 * The compiler model answered, but the answer is unusable: not valid JSON,
 * wrong shape, empty, or it dropped a `{{placeholder}}` of the source prompt.
 * Mapped to HTTP 422 because retrying the same input may succeed but the
 * request itself was well formed.
 */
export class CompilerOutputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CompilerOutputError';
  }
}

/** The compiler model could not be reached or failed at the provider level (HTTP 503). */
export class CompilerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CompilerUnavailableError';
  }
}

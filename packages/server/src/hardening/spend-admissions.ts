import { AsyncLocalStorage } from 'node:async_hooks';

/** How many paid model calls the spend gate admitted within one scope. */
interface AdmissionScope {
  admitted: number;
}

/**
 * Counts the model calls the spend gate admits on behalf of each HTTP
 * request, so the server can tell whether a request it refuses has already
 * spent money. A scope follows the request's asynchronous work, including
 * work it starts and does not await; an admission outside every scope, such
 * as a background job's, counts towards none.
 *
 * Pass {@link noteAdmission} to the spend gate (its `onAdmitted` option) and
 * open a scope per request with {@link track}.
 */
export class SpendAdmissionScopes {
  private readonly storage = new AsyncLocalStorage<AdmissionScope>();

  /**
   * Runs `work` in a new scope, and everything it starts asynchronously, and
   * returns a reader of how many calls have been admitted in that scope so
   * far.
   */
  track(work: () => void): () => number {
    const scope: AdmissionScope = { admitted: 0 };
    this.storage.run(scope, work);
    return () => scope.admitted;
  }

  /** Counts one admitted call towards the scope the caller runs in, if any. */
  readonly noteAdmission = (): void => {
    const scope = this.storage.getStore();
    if (scope) scope.admitted += 1;
  };
}

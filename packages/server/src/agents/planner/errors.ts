/**
 * A stage's output cannot be turned into a valid plan (no structured output,
 * schema violation, broken graph). Internal to a planning run; callers see
 * {@link PlanFailedError}.
 */
export class PlanValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlanValidationError';
  }
}

/**
 * The model could not be reached or failed at the provider level. There is
 * nothing to degrade to, so callers should report the service as
 * unavailable.
 */
export class PlannerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlannerUnavailableError';
  }
}

/**
 * The model could not produce a usable plan; the message says why. No plan
 * is made up in its place.
 */
export class PlanFailedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PlanFailedError';
  }
}

/**
 * The model answered but its output cannot be turned into a valid plan
 * (no structured output, schema violation, broken graph). The planner
 * degrades to a single-node plan for this class of failure.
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

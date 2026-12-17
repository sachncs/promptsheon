/**
 * The share of a person's daily limit, in percent, one job holds when it
 * declares no ceiling of its own: a quarter, so a person may run about four
 * such jobs at once before the allowance is held in full.
 */
export const DEFAULT_RUN_CAP_PERCENT = 25;

/** A durable per-user execution quota policy. Null limits are unlimited. */
export interface UserQuota {
  id: string;
  organizationId: string;
  userId: string;
  label: string;
  dailyRuns: number | null;
  dailyTokens: number | null;
  dailyCostMicros: number | null;
  /**
   * The most, in percent of each daily limit, one job that declares no
   * ceiling of its own holds while it is queued or running (1-100); see
   * {@link DEFAULT_RUN_CAP_PERCENT}.
   */
  runCapPercent: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

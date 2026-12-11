/** Infrastructure probe required by liveness and readiness checks. */
export interface HealthProbe {
  ping(): boolean;
  quickCheck(): boolean;
  /** The highest migration version applied to the database. */
  schemaVersion(): number;
  /** The schema version this process was started on and serves. */
  servedSchemaVersion(): number;
}

/** Schema versions an operator compares after a deploy or a restore. */
export interface SchemaStatus {
  /** Version the database is at now. */
  schemaVersion: number;
  /** Version this process serves; a difference means the database changed under it. */
  servedSchemaVersion: number;
  current: boolean;
}

/** Application boundary for database health and readiness decisions. */
export class HealthService {
  constructor(
    private readonly probe: HealthProbe,
    private readonly isAcceptingTraffic: () => boolean = () => true,
  ) {}

  isHealthy(): boolean {
    return this.probe.ping();
  }

  isReady(): boolean {
    return this.isAcceptingTraffic() && this.probe.quickCheck();
  }

  schema(): SchemaStatus {
    const schemaVersion = this.probe.schemaVersion();
    const servedSchemaVersion = this.probe.servedSchemaVersion();
    return { schemaVersion, servedSchemaVersion, current: schemaVersion === servedSchemaVersion };
  }
}

import { isAbsolute, normalize } from 'node:path';

/** Environment variable that lists the programs preconditions may run. */
export const PRECONDITION_EXECUTABLES_VARIABLE = 'PROMPTSHEON_PRECONDITION_EXECUTABLES';

/**
 * The programs a precondition may run, as the operator listed them in
 * {@link PRECONDITION_EXECUTABLES_VARIABLE}: absolute paths, matched exactly.
 * An empty list, the default, means this server runs no precondition at all,
 * so a capability with an enabled precondition is refused until the operator
 * opts in. Matching the exact path, never a name looked up on `PATH`, keeps
 * an admin from reaching a program the operator did not choose.
 */
export class ExecutableAllowList {
  private constructor(private readonly paths: ReadonlySet<string>) {}

  /**
   * The allow-list of the given paths.
   *
   * @throws Error naming the variable when a path is not absolute or not in normal form
   */
  static of(paths: readonly string[]): ExecutableAllowList {
    for (const path of paths) {
      if (!isAbsolute(path) || normalize(path) !== path) {
        throw new Error(`${PRECONDITION_EXECUTABLES_VARIABLE} must list absolute, normalized paths; got ${JSON.stringify(path)}`);
      }
    }
    return new ExecutableAllowList(new Set(paths));
  }

  /** Whether the operator allowed any program, that is whether preconditions run on this server at all. */
  get enabled(): boolean {
    return this.paths.size > 0;
  }

  /** Why `program` may not run, or null when it may. */
  refusalOf(program: string): string | null {
    if (!this.enabled) {
      return `this server runs no precondition commands: the operator has not listed any program in ${PRECONDITION_EXECUTABLES_VARIABLE}`;
    }
    if (!this.paths.has(program)) {
      return `${JSON.stringify(program)} is not a program the operator allowed in ${PRECONDITION_EXECUTABLES_VARIABLE}; name one of its absolute paths`;
    }
    return null;
  }
}

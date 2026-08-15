/**
 * Stable, machine readable failure codes. The prose attached to a code is not stable
 * and callers must never match on it.
 *
 * WHY the messages are long: the person reading them is trying to decide whether to
 * ship a prompt change, and "invalid input" gives that person nothing. Every message
 * below names the value that was rejected, says why a verdict computed on it would be
 * wrong rather than merely imprecise, and states the concrete change that makes the
 * call valid.
 */
export type VerdictErrorCode =
  | 'invalid_options'
  | 'invalid_row'
  | 'invalid_timeline'
  | 'duplicate_run'
  | 'subject_conflict'
  | 'ambiguous_attribution'
  | 'dropout_policy_contradicted'
  | 'insufficient_panel'
  | 'internal_invariant';

export class PairedRolloutError extends Error {
  readonly code: VerdictErrorCode;

  constructor(code: VerdictErrorCode, message: string) {
    super(message);
    this.name = 'PairedRolloutError';
    this.code = code;
    // Restores the prototype chain for consumers whose build targets ES5, where
    // extending a builtin otherwise breaks `instanceof` silently.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function invalidOptions(message: string): PairedRolloutError {
  return new PairedRolloutError('invalid_options', message);
}

export function invalidRow(message: string): PairedRolloutError {
  return new PairedRolloutError('invalid_row', message);
}

export function invalidTimeline(message: string): PairedRolloutError {
  return new PairedRolloutError('invalid_timeline', message);
}

export function insufficientPanel(message: string): PairedRolloutError {
  return new PairedRolloutError('insufficient_panel', message);
}

/**
 * Raised only when this module has computed something it knows cannot be true. It is
 * always a bug here, never bad input, and it is thrown rather than returned because a
 * verdict derived from a broken invariant is worse than no verdict at all.
 */
export function internalInvariant(message: string): PairedRolloutError {
  return new PairedRolloutError(
    'internal_invariant',
    `${message} This is a bug in paired-rollout-verdict, not a problem with your data. ` +
      'Please report it with the option values you passed and the row count.',
  );
}

/** Renders an arbitrary value for an error message without ever throwing itself. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return String(value);
  }
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  if (typeof value === 'object') return 'an object';
  return typeof value;
}

export function requireFiniteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidOptions(
      `${label} must be a finite number but received ${describe(value)}. ` +
        'A non finite value silently poisons every comparison downstream, because every ' +
        'inequality against NaN is false and a verdict would come back as a tie that never ' +
        'happened. Pass a real measurement or fix the caller that produced this value.',
    );
  }
  return value;
}

export function requirePositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalidOptions(
      `${label} must be an integer of at least 1 but received ${describe(value)}. ` +
        'Counts below one describe an analysis with nothing in it, and this module refuses ' +
        'to report a verdict over an empty comparison. Choose the smallest count you would ' +
        'actually act on.',
    );
  }
  return value;
}

export function requireFraction(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw invalidOptions(
      `${label} must be a number between 0 and 1 inclusive but received ${describe(value)}. ` +
        'This value is a proportion of rows, not a percentage and not a count, so 0.05 means ' +
        'five percent. Rescale the value you passed.',
    );
  }
  return value;
}

export function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidOptions(
      `${label} must be a non empty string but received ${describe(value)}. ` +
        'Version and identifier labels are compared exactly, so an empty label would match ' +
        'nothing and quietly empty out one side of the comparison.',
    );
  }
  return value;
}

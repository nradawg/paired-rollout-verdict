import { describe, invalidOptions, invalidRow, requireFiniteNumber } from './errors.js';

/**
 * A run either produced a usable score or it did not, and the reasons it did not are
 * kept apart on purpose.
 *
 * WHY these are not collapsed into a single "failed" kind: a refusal and a gateway
 * timeout have opposite standing in the comparison. A refusal is a property of the
 * version under test, so removing it from the arm's average removes exactly the cases
 * that version handled worst. A gateway timeout is a property of the infrastructure
 * both arms ran on, so keeping it as a zero would charge the version for a fault it did
 * not cause. Only the caller knows which of their failure modes is which, so this
 * module makes them say so instead of picking.
 */
export type OutcomeKind = 'scored' | 'refused' | 'unparseable' | 'infrastructure_error';

export type RunOutcome =
  | { readonly kind: 'scored'; readonly score: number }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unparseable' }
  | { readonly kind: 'infrastructure_error' };

export interface RunRow {
  /** Unique per logged run. Duplicates are rejected rather than deduplicated. */
  readonly runId: string;
  /** The task being attempted. Two runs share an itemId when they attempt the same task. */
  readonly itemId: string;
  /** The account, tenant, or user the run belongs to. This is the sampling unit. */
  readonly subjectId: string;
  /**
   * The version stamped on the row by the logger. On most pipelines this is resolved
   * when the run completes, which is why it is not trusted on its own.
   */
  readonly recordedVersion: string;
  /**
   * The version resolved at request time, if the logger captured it. Authoritative when
   * present. Copying `recordedVersion` into this field defeats the entire attribution
   * check, so populate it from the request path or leave it out.
   */
  readonly requestVersion?: string;
  readonly requestedAt: number;
  readonly completedAt: number;
  readonly outcome: RunOutcome;
}

export interface ScoreScale {
  readonly min: number;
  readonly max: number;
  /**
   * Direction of goodness. Required because the imputation bounds need to know which
   * end of the scale is the worst possible result, and a quality rubric and a latency
   * budget point in opposite directions.
   */
  readonly higherIsBetter: boolean;
}

/**
 * `attributable` means the failure is treated as an outcome of the version and stays in
 * that version's cell, counted at whichever end of the scale the bound being computed
 * calls for. `independent` means the caller asserts the failure had nothing to do with
 * the version, and the row is dropped.
 *
 * WHY `independent` is not the default for anything: dropping a row is the assumption
 * that the run would have scored like its neighbours, and for a prompt change that
 * assumption is exactly backwards on the cases that matter.
 */
export type DropoutHandling = 'attributable' | 'independent';

export interface DropoutPolicy {
  readonly refused: DropoutHandling;
  readonly unparseable: DropoutHandling;
  readonly infrastructureError: DropoutHandling;
}

export interface NormalizedRow extends RunRow {
  readonly requestVersion?: string;
}

const OUTCOME_KINDS: readonly OutcomeKind[] = [
  'scored',
  'refused',
  'unparseable',
  'infrastructure_error',
];

export function worstScore(scale: ScoreScale): number {
  return scale.higherIsBetter ? scale.min : scale.max;
}

export function bestScore(scale: ScoreScale): number {
  return scale.higherIsBetter ? scale.max : scale.min;
}

export function handlingFor(policy: DropoutPolicy, kind: OutcomeKind): DropoutHandling {
  switch (kind) {
    case 'refused':
      return policy.refused;
    case 'unparseable':
      return policy.unparseable;
    case 'infrastructure_error':
      return policy.infrastructureError;
    case 'scored':
      return 'attributable';
  }
}

export function validateScoreScale(value: unknown): ScoreScale {
  if (typeof value !== 'object' || value === null) {
    throw invalidOptions(
      `scoreScale must be an object with min, max, and higherIsBetter but received ${describe(value)}. ` +
        'Without the admissible range there is no defensible value to charge a refusal at, and ' +
        'without a direction there is no way to know which end of that range is the bad end.',
    );
  }
  const raw = value as { min?: unknown; max?: unknown; higherIsBetter?: unknown };
  const min = requireFiniteNumber(raw.min, 'scoreScale.min');
  const max = requireFiniteNumber(raw.max, 'scoreScale.max');
  if (typeof raw.higherIsBetter !== 'boolean') {
    throw invalidOptions(
      `scoreScale.higherIsBetter must be a boolean but received ${describe(raw.higherIsBetter)}. ` +
        'This module reports the effect as an improvement of the treatment over the control, ' +
        'and it cannot flip the sign correctly without knowing which direction is better.',
    );
  }
  if (!(min < max)) {
    throw invalidOptions(
      `scoreScale.min (${min}) must be strictly less than scoreScale.max (${max}). ` +
        'A degenerate scale collapses the best and worst imputations onto the same number, ' +
        'which would report a zero width dropout bound and hide the very uncertainty this ' +
        'module exists to expose. Use the real range of your metric.',
    );
  }
  return { min, max, higherIsBetter: raw.higherIsBetter };
}

export function validateDropoutPolicy(value: unknown): DropoutPolicy {
  if (typeof value !== 'object' || value === null) {
    throw invalidOptions(
      `dropout must be an object naming a handling for refused, unparseable, and infrastructureError ` +
        `but received ${describe(value)}. There is no default, because the choice between counting a ` +
        'failed run and discarding it is the single decision that determines whether a version that ' +
        'refuses the hardest cases looks better or worse than one that attempts them.',
    );
  }
  const raw = value as Record<string, unknown>;
  const read = (key: keyof DropoutPolicy): DropoutHandling => {
    const handling = raw[key];
    if (handling !== 'attributable' && handling !== 'independent') {
      throw invalidOptions(
        `dropout.${key} must be either "attributable" or "independent" but received ${describe(handling)}. ` +
          'Use "attributable" when the failure is something the version did, which is the safe reading ' +
          'for a refusal or an unparseable reply, and "independent" only when the failure is a property ' +
          'of the infrastructure that both versions ran on.',
      );
    }
    return handling;
  };
  return {
    refused: read('refused'),
    unparseable: read('unparseable'),
    infrastructureError: read('infrastructureError'),
  };
}

function validateOutcome(value: unknown, runId: string, scale: ScoreScale): RunOutcome {
  if (typeof value !== 'object' || value === null) {
    throw invalidRow(
      `Run ${JSON.stringify(runId)} has an outcome that is ${describe(value)} rather than an object. ` +
        'Rows usually arrive from parsed JSON, which is not type checked, so a malformed row would ' +
        'otherwise be counted as an ordinary result. Give the run an outcome with a kind field.',
    );
  }
  const kind = (value as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !OUTCOME_KINDS.includes(kind as OutcomeKind)) {
    throw invalidRow(
      `Run ${JSON.stringify(runId)} has outcome.kind ${describe(kind)}, which is not one of ` +
        `${OUTCOME_KINDS.join(', ')}. An unrecognised kind cannot be classified as attributable or ` +
        'independent, and guessing would decide the comparison. Map your logger status onto one of ' +
        'the four kinds before calling.',
    );
  }
  if (kind !== 'scored') {
    return { kind: kind as Exclude<OutcomeKind, 'scored'> };
  }
  const score = (value as { score?: unknown }).score;
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw invalidRow(
      `Run ${JSON.stringify(runId)} is marked scored but its score is ${describe(score)}. ` +
        'A scored run with no usable number is really an unparseable run, and calling it scored ' +
        'hides a failure inside the numerator. Either supply the score or set the kind to ' +
        '"unparseable".',
    );
  }
  if (score < scale.min || score > scale.max) {
    throw invalidRow(
      `Run ${JSON.stringify(runId)} has score ${score}, which is outside the declared scale ` +
        `[${scale.min}, ${scale.max}]. Scores beyond the scale make the imputation bounds narrower ` +
        'than the observed data, so the module would report a range that does not contain its own ' +
        'inputs. Widen scoreScale or fix the scorer.',
    );
  }
  return { kind: 'scored', score };
}

function requireRowString(value: unknown, field: string, index: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidRow(
      `Row at index ${index} has ${field} of ${describe(value)}, but a non empty string is required. ` +
        'Identifiers are compared exactly and are what pair a treatment run to its control run, so ' +
        'a missing one would silently place the run in a group of its own.',
    );
  }
  return value;
}

function requireRowTime(value: unknown, field: string, runId: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidRow(
      `Run ${JSON.stringify(runId)} has ${field} of ${describe(value)}, but a finite timestamp is ` +
        'required. Timestamps decide which version actually served the request, and a missing one ' +
        'cannot be replaced by the other timestamp without reintroducing the misattribution this ' +
        'module is built to catch.',
    );
  }
  return value;
}

/**
 * Validates and copies the input rows. Nothing here is a convenience coercion: every
 * check below is a case where accepting the row would produce a number that looks like
 * a measurement and is not one.
 */
export function normalizeRows(rows: readonly RunRow[], scale: ScoreScale): NormalizedRow[] {
  if (!Array.isArray(rows)) {
    throw invalidRow(
      `The first argument must be an array of logged runs but received ${describe(rows)}. ` +
        'Pass the rows you want compared, even if that array is empty.',
    );
  }
  const seen = new Map<string, number>();
  const out: NormalizedRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const raw = rows[index];
    if (typeof raw !== 'object' || raw === null) {
      throw invalidRow(
        `Row at index ${index} is ${describe(raw)} rather than an object. Every element of the ` +
          'input must be a logged run.',
      );
    }
    const runId = requireRowString(raw.runId, 'runId', index);
    const previous = seen.get(runId);
    if (previous !== undefined) {
      throw invalidRow(
        `Run id ${JSON.stringify(runId)} appears at index ${previous} and again at index ${index}. ` +
          'Duplicate runs are rejected rather than deduplicated, because a duplicate is usually a ' +
          'join that fanned out, and the same run counted twice is the same distortion as one ' +
          'account being counted twice. Deduplicate upstream so you can see how many rows you lost.',
      );
    }
    seen.set(runId, index);

    const requestedAt = requireRowTime(raw.requestedAt, 'requestedAt', runId);
    const completedAt = requireRowTime(raw.completedAt, 'completedAt', runId);
    if (completedAt < requestedAt) {
      throw invalidRow(
        `Run ${JSON.stringify(runId)} completed at ${completedAt}, before it was requested at ` +
          `${requestedAt}. Attribution reads the request time and cross checks it against the ` +
          'completion time, and a run that finishes before it starts makes that check meaningless. ' +
          'Check that both timestamps use the same clock and the same unit.',
      );
    }

    let requestVersion: string | undefined;
    if (raw.requestVersion !== undefined) {
      requestVersion = requireRowString(raw.requestVersion, 'requestVersion', index);
    }

    out.push({
      runId,
      itemId: requireRowString(raw.itemId, 'itemId', index),
      subjectId: requireRowString(raw.subjectId, 'subjectId', index),
      recordedVersion: requireRowString(raw.recordedVersion, 'recordedVersion', index),
      ...(requestVersion === undefined ? {} : { requestVersion }),
      requestedAt,
      completedAt,
      outcome: validateOutcome(raw.outcome, runId, scale),
    });
  }
  return out;
}

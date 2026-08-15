import { expect } from 'vitest';
import { PairedRolloutError, type VerdictErrorCode } from '../src/errors.js';
import type { OutcomeKind, RunRow } from '../src/rows.js';
import type { VerdictOptions } from '../src/index.js';

let counter = 0;

export interface RunSpec {
  item: string;
  subject: string;
  version: string;
  score?: number;
  kind?: Exclude<OutcomeKind, 'scored'>;
  id?: string;
  requestedAt?: number;
  completedAt?: number;
  recordedVersion?: string;
  /** Omit requestVersion so the row has to be attributed from the timeline. */
  useTimeline?: boolean;
}

export function makeRun(spec: RunSpec): RunRow {
  counter += 1;
  const requestedAt = spec.requestedAt ?? 1;
  return {
    runId: spec.id ?? `run-${counter}`,
    itemId: spec.item,
    subjectId: spec.subject,
    recordedVersion: spec.recordedVersion ?? spec.version,
    ...(spec.useTimeline === true ? {} : { requestVersion: spec.version }),
    requestedAt,
    completedAt: spec.completedAt ?? requestedAt + 1,
    outcome:
      spec.score === undefined
        ? { kind: spec.kind ?? 'refused' }
        : { kind: 'scored', score: spec.score },
  };
}

export function options(overrides: Partial<VerdictOptions> = {}): VerdictOptions {
  return {
    control: 'v1',
    treatment: 'v2',
    scoreScale: { min: 0, max: 1, higherIsBetter: true },
    dropout: {
      refused: 'attributable',
      unparseable: 'attributable',
      infrastructureError: 'independent',
    },
    timeline: { epochs: [], overlaps: [] },
    maxAmbiguousFraction: 0,
    independentDropoutTolerance: 1,
    weighting: 'per-subject',
    bootstrap: { resamples: 500, seed: 'fixed-seed', confidence: 0.95 },
    minPairedItems: 1,
    minSubjects: 2,
    ...overrides,
  };
}

/**
 * The obvious verdict this library exists to replace: average the score over every
 * logged row of each arm, using the version stamped on the row, and let the rows that
 * carry no score fall out.
 */
export function naiveImprovement(rows: readonly RunRow[], control: string, treatment: string): number {
  const mean = (version: string): number => {
    const scores: number[] = [];
    for (const row of rows) {
      if (row.recordedVersion === version && row.outcome.kind === 'scored') {
        scores.push(row.outcome.score);
      }
    }
    if (scores.length === 0) return Number.NaN;
    return scores.reduce((a, b) => a + b, 0) / scores.length;
  };
  return mean(treatment) - mean(control);
}

export function expectCode(fn: () => unknown, code: VerdictErrorCode): PairedRolloutError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected a PairedRolloutError with code ${code}`).toBeInstanceOf(
    PairedRolloutError,
  );
  const error = caught as PairedRolloutError;
  expect(error.code).toBe(code);
  return error;
}

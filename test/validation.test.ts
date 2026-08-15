import { describe, expect, it } from 'vitest';
import { PairedRolloutError, decideVerdict, type RunRow, type VerdictOptions } from '../src/index.js';
import { expectCode, makeRun, options } from './helpers.js';

function twoAccounts(): RunRow[] {
  const rows: RunRow[] = [];
  for (let s = 0; s < 3; s += 1) {
    const subject = `acct-${s}`;
    rows.push(
      makeRun({ item: `${subject}-i`, subject, version: 'v1', score: 0.4 }),
      makeRun({ item: `${subject}-i`, subject, version: 'v2', score: 0.6 }),
    );
  }
  return rows;
}

function run(rows: readonly RunRow[], overrides: Partial<VerdictOptions> = {}): () => unknown {
  return () => decideVerdict(rows, options(overrides));
}

describe('row validation', () => {
  it('rejects a repeated run id instead of quietly deduplicating', () => {
    const rows = [
      ...twoAccounts(),
      makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 0.5, id: 'clash' }),
      makeRun({ item: 'x', subject: 'acct-0', version: 'v2', score: 0.5, id: 'clash' }),
    ];
    const error = expectCode(run(rows), 'invalid_row');
    expect(error.message).toContain('Deduplicate upstream');
  });

  it('rejects a run that completed before it was requested', () => {
    const rows = [
      ...twoAccounts(),
      makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 0.5, requestedAt: 500, completedAt: 100 }),
    ];
    expectCode(run(rows), 'invalid_row');
  });

  it('rejects a score outside the declared scale', () => {
    const rows = [...twoAccounts(), makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 4 })];
    const error = expectCode(run(rows), 'invalid_row');
    expect(error.message).toContain('outside the declared scale');
  });

  it('rejects a scored outcome with no usable number', () => {
    const rows = [
      ...twoAccounts(),
      { ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }), outcome: { kind: 'scored' } },
    ] as RunRow[];
    const error = expectCode(run(rows), 'invalid_row');
    expect(error.message).toContain('unparseable');
  });

  it('rejects a NaN score rather than letting it poison every comparison', () => {
    const rows = [
      ...twoAccounts(),
      {
        ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }),
        outcome: { kind: 'scored', score: Number.NaN },
      },
    ] as RunRow[];
    expectCode(run(rows), 'invalid_row');
  });

  it('rejects an outcome kind it does not recognise', () => {
    const rows = [
      ...twoAccounts(),
      { ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }), outcome: { kind: 'timeout' } },
    ] as unknown as RunRow[];
    const error = expectCode(run(rows), 'invalid_row');
    expect(error.message).toContain('attributable or');
  });

  it('rejects an outcome that is not an object at all', () => {
    const rows = [
      ...twoAccounts(),
      { ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }), outcome: 0.5 },
    ] as unknown as RunRow[];
    expectCode(run(rows), 'invalid_row');
  });

  it('rejects a row that is not an object', () => {
    expectCode(run([...twoAccounts(), null] as unknown as RunRow[]), 'invalid_row');
  });

  it('rejects a row with no item id', () => {
    const rows = [
      ...twoAccounts(),
      { ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }), itemId: '' },
    ] as RunRow[];
    expectCode(run(rows), 'invalid_row');
  });

  it('rejects a non finite timestamp', () => {
    const rows = [
      ...twoAccounts(),
      {
        ...makeRun({ item: 'x', subject: 'acct-0', version: 'v1', score: 1 }),
        requestedAt: Number.POSITIVE_INFINITY,
      },
    ] as RunRow[];
    expectCode(run(rows), 'invalid_row');
  });

  it('rejects anything that is not an array of rows', () => {
    expectCode(() => decideVerdict('rows' as unknown as RunRow[], options()), 'invalid_row');
  });
});

describe('option validation', () => {
  it('rejects an options argument that is not an object', () => {
    expectCode(
      () => decideVerdict(twoAccounts(), null as unknown as VerdictOptions),
      'invalid_options',
    );
  });

  it('rejects comparing a version against itself', () => {
    expectCode(run(twoAccounts(), { treatment: 'v1' }), 'invalid_options');
  });

  it('rejects a single account panel outright', () => {
    const error = expectCode(run(twoAccounts(), { minSubjects: 1 }), 'invalid_options');
    expect(error.message).toContain('case study');
  });

  it('rejects a score scale with no width', () => {
    expectCode(
      run(twoAccounts(), { scoreScale: { min: 1, max: 1, higherIsBetter: true } }),
      'invalid_options',
    );
  });

  it('rejects a score scale with no declared direction', () => {
    expectCode(
      run(twoAccounts(), { scoreScale: { min: 0, max: 1 } as never }),
      'invalid_options',
    );
  });

  it('rejects a dropout policy that leaves a failure kind unspecified', () => {
    const error = expectCode(
      run(twoAccounts(), {
        dropout: { refused: 'attributable', unparseable: 'attributable' } as never,
      }),
      'invalid_options',
    );
    expect(error.message).toContain('dropout.infrastructureError');
  });

  it('rejects a dropout handling it does not recognise', () => {
    expectCode(
      run(twoAccounts(), {
        dropout: {
          refused: 'ignore',
          unparseable: 'attributable',
          infrastructureError: 'independent',
        } as never,
      }),
      'invalid_options',
    );
  });

  it('rejects a missing weighting rather than picking one', () => {
    const error = expectCode(run(twoAccounts(), { weighting: undefined as never }), 'invalid_options');
    expect(error.message).toContain('per-subject');
  });

  it('rejects a bootstrap with too few resamples to read a percentile from', () => {
    expectCode(
      run(twoAccounts(), { bootstrap: { resamples: 10, seed: 's', confidence: 0.95 } }),
      'invalid_options',
    );
  });

  it('rejects a bootstrap with no seed', () => {
    const error = expectCode(
      run(twoAccounts(), { bootstrap: { resamples: 500, seed: '', confidence: 0.95 } }),
      'invalid_options',
    );
    expect(error.message).toContain('reproducible');
  });

  it('rejects a confidence level that is not evidence', () => {
    expectCode(
      run(twoAccounts(), { bootstrap: { resamples: 500, seed: 's', confidence: 0.4 } }),
      'invalid_options',
    );
    expectCode(
      run(twoAccounts(), { bootstrap: { resamples: 500, seed: 's', confidence: 1 } }),
      'invalid_options',
    );
  });

  it('rejects a fraction expressed as a percentage', () => {
    expectCode(run(twoAccounts(), { maxAmbiguousFraction: 5 }), 'invalid_options');
  });

  it('rejects a non integer minimum item count', () => {
    expectCode(run(twoAccounts(), { minPairedItems: 2.5 }), 'invalid_options');
  });
});

describe('panel sufficiency', () => {
  it('refuses when too few items were attempted by both versions', () => {
    const rows = [
      makeRun({ item: 'a', subject: 's1', version: 'v1', score: 0.5 }),
      makeRun({ item: 'a', subject: 's1', version: 'v2', score: 0.5 }),
      makeRun({ item: 'b', subject: 's2', version: 'v1', score: 0.5 }),
      makeRun({ item: 'c', subject: 's2', version: 'v2', score: 0.5 }),
    ];
    const error = expectCode(run(rows, { minPairedItems: 3 }), 'insufficient_panel');
    expect(error.message).toContain('Only 1 items');
  });

  it('refuses when the paired items come from too few accounts', () => {
    const rows = [
      makeRun({ item: 'a', subject: 'only', version: 'v1', score: 0.5 }),
      makeRun({ item: 'a', subject: 'only', version: 'v2', score: 0.5 }),
      makeRun({ item: 'b', subject: 'only', version: 'v1', score: 0.5 }),
      makeRun({ item: 'b', subject: 'only', version: 'v2', score: 0.5 }),
    ];
    const error = expectCode(run(rows, { minSubjects: 2 }), 'insufficient_panel');
    expect(error.message).toContain('sampling unit');
  });

  it('refuses when no version overlap exists at all', () => {
    const rows = [
      makeRun({ item: 'a', subject: 's1', version: 'v1', score: 0.5 }),
      makeRun({ item: 'b', subject: 's2', version: 'v2', score: 0.5 }),
    ];
    expectCode(run(rows), 'insufficient_panel');
  });
});

describe('dropout policy consistency', () => {
  it('refuses a policy the data contradicts', () => {
    const rows: RunRow[] = [];
    for (let s = 0; s < 4; s += 1) {
      const subject = `acct-${s}`;
      for (let i = 0; i < 10; i += 1) {
        rows.push(makeRun({ item: `${subject}-i${i}`, subject, version: 'v1', score: 0.5 }));
        rows.push(
          i < 5
            ? makeRun({ item: `${subject}-i${i}`, subject, version: 'v2', kind: 'infrastructure_error' })
            : makeRun({ item: `${subject}-i${i}`, subject, version: 'v2', score: 0.5 }),
        );
      }
    }
    const error = expectCode(
      run(rows, { independentDropoutTolerance: 0.1 }),
      'dropout_policy_contradicted',
    );
    expect(error.message).toContain('Reclassify that outcome kind as attributable');
  });

  it('accepts a policy whose failure rates match across the arms', () => {
    const rows: RunRow[] = [];
    for (let s = 0; s < 4; s += 1) {
      const subject = `acct-${s}`;
      for (let i = 0; i < 10; i += 1) {
        const item = `${subject}-i${i}`;
        rows.push(
          i === 0
            ? makeRun({ item, subject, version: 'v1', kind: 'infrastructure_error' })
            : makeRun({ item, subject, version: 'v1', score: 0.5 }),
        );
        rows.push(
          i === 1
            ? makeRun({ item, subject, version: 'v2', kind: 'infrastructure_error' })
            : makeRun({ item, subject, version: 'v2', score: 0.5 }),
        );
      }
    }
    const report = decideVerdict(rows, options({ independentDropoutTolerance: 0.01 }));
    expect(report.panel.control.independentDropped).toBe(4);
    expect(report.panel.treatment.independentDropped).toBe(4);
  });
});

describe('error surface', () => {
  it('carries a stable code and the library error name', () => {
    const error = expectCode(run(twoAccounts(), { treatment: 'v1' }), 'invalid_options');
    expect(error).toBeInstanceOf(PairedRolloutError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PairedRolloutError');
  });

  it('writes messages that say what to change, not just what failed', () => {
    const error = expectCode(run(twoAccounts(), { minSubjects: 1 }), 'invalid_options');
    expect(error.message.length).toBeGreaterThan(120);
    // Assembled from code points so the literal characters stay out of the source.
    const longDashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    expect(error.message).not.toMatch(longDashes);
  });
});

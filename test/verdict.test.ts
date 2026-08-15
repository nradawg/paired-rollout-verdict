import { describe, expect, it } from 'vitest';
import { createRng, quantile } from '../src/verdict.js';
import { cellValue, decideVerdict, itemBounds } from '../src/index.js';
import type { RunRow } from '../src/rows.js';
import { makeRun, naiveImprovement, options } from './helpers.js';

/**
 * Twenty accounts, ten items each. Both versions handle nine of the ten identically.
 * On the tenth the control returns a poor but real answer and the treatment refuses.
 * Averaging the scored rows rewards the treatment for the cases it walked away from.
 */
function refusesTheHardTenPercent(): RunRow[] {
  const rows: RunRow[] = [];
  for (let s = 0; s < 20; s += 1) {
    const subject = `acct-${s}`;
    for (let i = 0; i < 10; i += 1) {
      const item = `${subject}-i${i}`;
      const hard = i === 9;
      rows.push(makeRun({ item, subject, version: 'v1', score: hard ? 0.2 : 0.8 }));
      rows.push(
        hard
          ? makeRun({ item, subject, version: 'v2', kind: 'refused' })
          : makeRun({ item, subject, version: 'v2', score: 0.8 }),
      );
    }
  }
  return rows;
}

function uniform(improvementPerItem: [number, number], subjects = 20, items = 3): RunRow[] {
  const rows: RunRow[] = [];
  for (let s = 0; s < subjects; s += 1) {
    const subject = `acct-${s}`;
    for (let i = 0; i < items; i += 1) {
      const item = `${subject}-i${i}`;
      rows.push(makeRun({ item, subject, version: 'v1', score: improvementPerItem[0] }));
      rows.push(makeRun({ item, subject, version: 'v2', score: improvementPerItem[1] }));
    }
  }
  return rows;
}

describe('dropout caused by the treatment', () => {
  it('does not hand the win to a version that refused the hardest cases', () => {
    const rows = refusesTheHardTenPercent();

    // The naive implementation, run on the same rows, calls it for the treatment.
    expect(naiveImprovement(rows, 'v1', 'v2')).toBeCloseTo(0.06, 10);

    const report = decideVerdict(rows, options());
    expect(report.verdict).toBe('inconclusive');
    expect(report.reasons).toContain('dropout_bounds_span_zero');
    expect(report.effect.lower).toBeLessThan(0);
    expect(report.effect.upper).toBeGreaterThan(0);
  });

  it('reports the naive number alongside the verdict so the gap is visible', () => {
    const report = decideVerdict(refusesTheHardTenPercent(), options());
    expect(report.completeCase.improvement).toBeCloseTo(0.06, 10);
    expect(report.completeCase.control.coverage).toBe(1);
    expect(report.completeCase.treatment.coverage).toBeCloseTo(0.9, 12);
  });

  it('flags that the naive average points at an arm the verdict did not pick', () => {
    const report = decideVerdict(refusesTheHardTenPercent(), options());
    expect(report.flags).toContain('complete_case_favours_a_loser');
  });

  it('flags that the better looking arm is the one that answered fewer items', () => {
    const report = decideVerdict(refusesTheHardTenPercent(), options());
    expect(report.flags).toContain('better_looking_arm_answered_fewer');
  });

  it('widens the bounds as more runs go missing', () => {
    const build = (refusalsPerAccount: number): RunRow[] => {
      const rows: RunRow[] = [];
      for (let s = 0; s < 10; s += 1) {
        const subject = `acct-${s}`;
        for (let i = 0; i < 10; i += 1) {
          const item = `${subject}-i${i}`;
          rows.push(makeRun({ item, subject, version: 'v1', score: 0.5 }));
          rows.push(
            i < refusalsPerAccount
              ? makeRun({ item, subject, version: 'v2', kind: 'refused' })
              : makeRun({ item, subject, version: 'v2', score: 0.5 }),
          );
        }
      }
      return rows;
    };
    const few = decideVerdict(build(1), options());
    const many = decideVerdict(build(5), options());
    expect(many.effect.upper - many.effect.lower).toBeGreaterThan(
      few.effect.upper - few.effect.lower,
    );
  });

  it('collapses the bounds onto a point when nothing went missing', () => {
    const report = decideVerdict(uniform([0.5, 0.9]), options());
    expect(report.effect.lower).toBeCloseTo(report.effect.upper, 12);
  });

  it('still declares a winner when the improvement survives the worst imputation', () => {
    // The treatment refuses one item in ten but is far ahead on the rest, so even
    // charging every refusal at zero and crediting the control at one it stays ahead.
    const rows: RunRow[] = [];
    for (let s = 0; s < 20; s += 1) {
      const subject = `acct-${s}`;
      for (let i = 0; i < 10; i += 1) {
        const item = `${subject}-i${i}`;
        rows.push(makeRun({ item, subject, version: 'v1', score: 0.05 }));
        rows.push(
          i === 9
            ? makeRun({ item, subject, version: 'v2', kind: 'refused' })
            : makeRun({ item, subject, version: 'v2', score: 1 }),
        );
      }
    }
    const report = decideVerdict(rows, options());
    expect(report.effect.lower).toBeGreaterThan(0);
    expect(report.verdict).toBe('treatment');
  });

  it('treats an unparseable reply the same way as a refusal when told to', () => {
    const withRefusals = refusesTheHardTenPercent();
    const withGarbage = withRefusals.map((row) =>
      row.outcome.kind === 'refused' ? { ...row, outcome: { kind: 'unparseable' as const } } : row,
    );
    const a = decideVerdict(withRefusals, options());
    const b = decideVerdict(withGarbage, options());
    expect(b.effect.lower).toBeCloseTo(a.effect.lower, 12);
    expect(b.effect.upper).toBeCloseTo(a.effect.upper, 12);
  });

  it('still refuses the naive answer when refusals are declared independent', () => {
    // Declaring a refusal unrelated to the version is the closest a caller can get to
    // the naive reading. It does not get them there: discarding the refusal empties the
    // treatment cell for that item, pairing then drops the item from both arms, and the
    // hard cases stop counting for either side instead of counting for one.
    const report = decideVerdict(
      refusesTheHardTenPercent(),
      options({
        dropout: {
          refused: 'independent',
          unparseable: 'attributable',
          infrastructureError: 'independent',
        },
      }),
    );
    expect(report.panel.pairedItems).toBe(180);
    expect(report.panel.controlOnlyItems).toBe(20);
    expect(report.effect.lower).toBeCloseTo(0, 12);
    expect(report.verdict).toBe('inconclusive');
    expect(report.completeCase.improvement).toBeCloseTo(0.06, 10);
    expect(report.flags).toContain('complete_case_favours_a_loser');
  });
});

describe('direction of the scale', () => {
  it('reads a lower is better metric as an improvement when the treatment drops', () => {
    const rows = uniform([900, 400]);
    const report = decideVerdict(
      rows,
      options({ scoreScale: { min: 0, max: 2000, higherIsBetter: false } }),
    );
    expect(report.effect.lower).toBeCloseTo(500, 9);
    expect(report.verdict).toBe('treatment');
  });

  it('charges a refusal at the slow end when lower is better', () => {
    const pair = {
      itemId: 'a',
      subjectId: 's',
      control: { scored: [900], attributableMissing: 0, independentDropped: 0 },
      treatment: { scored: [], attributableMissing: 1, independentDropped: 0 },
    };
    const bounds = itemBounds(pair, { min: 0, max: 2000, higherIsBetter: false });
    expect(bounds.low).toBeCloseTo(900 - 2000, 9);
    expect(bounds.high).toBeCloseTo(900 - 0, 9);
  });

  it('declares the control the winner when it is genuinely ahead', () => {
    const report = decideVerdict(uniform([0.9, 0.4]), options());
    expect(report.verdict).toBe('control');
    expect(report.reasons).toContain('control_better_under_every_imputation');
  });
});

describe('accounts are the sampling unit', () => {
  function whaleDominatedLog(): RunRow[] {
    const rows: RunRow[] = [];
    for (let i = 0; i < 500; i += 1) {
      rows.push(
        makeRun({ item: `whale-i${i}`, subject: 'whale', version: 'v1', score: 0.3 }),
        makeRun({ item: `whale-i${i}`, subject: 'whale', version: 'v2', score: 0.7 }),
      );
    }
    for (let s = 0; s < 9; s += 1) {
      const subject = `small-${s}`;
      for (let i = 0; i < 2; i += 1) {
        rows.push(
          makeRun({ item: `${subject}-i${i}`, subject, version: 'v1', score: 0.8 }),
          makeRun({ item: `${subject}-i${i}`, subject, version: 'v2', score: 0.5 }),
        );
      }
    }
    return rows;
  }

  it('lets one account win the row count without winning the verdict', () => {
    const rows = whaleDominatedLog();
    expect(naiveImprovement(rows, 'v1', 'v2')).toBeGreaterThan(0);
    const report = decideVerdict(rows, options({ weighting: 'per-subject' }));
    expect(report.verdict).toBe('control');
  });

  it('refuses to certify a per item win that rests on a single account', () => {
    // Under per item weighting the point estimate is strongly positive, but resampling
    // accounts drops the one account carrying it often enough that the interval crosses
    // zero. Resampling rows instead would have called this a win.
    const report = decideVerdict(whaleDominatedLog(), options({ weighting: 'per-item' }));
    expect(report.effect.lower).toBeGreaterThan(0);
    expect(report.effect.interval.lower).toBeLessThan(0);
    expect(report.verdict).toBe('inconclusive');
    expect(report.reasons).toContain('sampling_interval_spans_zero');
  });

  it('flags a panel that one account dominates', () => {
    const report = decideVerdict(whaleDominatedLog(), options({ weighting: 'per-item' }));
    expect(report.flags).toContain('one_account_holds_most_items');
    expect(report.panel.largestSubjectShare).toBeGreaterThan(0.9);
  });

  it('reports the two weightings as different estimands, not different precisions', () => {
    const rows = whaleDominatedLog();
    const bySubject = decideVerdict(rows, options({ weighting: 'per-subject' }));
    const byItem = decideVerdict(rows, options({ weighting: 'per-item' }));
    expect(bySubject.effect.lower).toBeLessThan(0);
    expect(byItem.effect.lower).toBeGreaterThan(0);
  });

  it('calls a small but consistent effect inconclusive when accounts disagree', () => {
    const rows: RunRow[] = [];
    const perSubject: Array<[number, number]> = [
      [0.4, 0.8],
      [0.4, 0.8],
      [0.4, 0.8],
      [0.9, 0.4],
      [0.9, 0.4],
    ];
    perSubject.forEach(([control, treatment], index) => {
      const subject = `acct-${index}`;
      rows.push(
        makeRun({ item: `${subject}-i`, subject, version: 'v1', score: control }),
        makeRun({ item: `${subject}-i`, subject, version: 'v2', score: treatment }),
      );
    });
    const report = decideVerdict(rows, options());
    expect(report.effect.lower).toBeCloseTo(0.04, 10);
    expect(report.effect.interval.lower).toBeLessThan(0);
    expect(report.verdict).toBe('inconclusive');
    expect(report.reasons).toContain('sampling_interval_spans_zero');
  });
});

describe('reproducibility', () => {
  it('returns the identical interval for the identical input', () => {
    const rows = refusesTheHardTenPercent();
    expect(decideVerdict(rows, options()).effect).toEqual(decideVerdict(rows, options()).effect);
  });

  it('leaves the point estimate untouched by the seed', () => {
    const rows = whaleRows();
    const a = decideVerdict(rows, options({ bootstrap: { resamples: 500, seed: 'one', confidence: 0.95 } }));
    const b = decideVerdict(rows, options({ bootstrap: { resamples: 500, seed: 'two', confidence: 0.95 } }));
    expect(b.effect.lower).toBe(a.effect.lower);
    expect(b.effect.upper).toBe(a.effect.upper);
    expect(b.verdict).toBe(a.verdict);
    expect(a.effect.interval.lower).toBeLessThanOrEqual(a.effect.interval.upper);
  });

  it('widens the interval as the requested confidence rises', () => {
    const rows = whaleRows();
    const narrow = decideVerdict(
      rows,
      options({ bootstrap: { resamples: 2000, seed: 'x', confidence: 0.8 } }),
    );
    const wide = decideVerdict(
      rows,
      options({ bootstrap: { resamples: 2000, seed: 'x', confidence: 0.99 } }),
    );
    expect(wide.effect.interval.upper - wide.effect.interval.lower).toBeGreaterThanOrEqual(
      narrow.effect.interval.upper - narrow.effect.interval.lower,
    );
  });
});

function whaleRows(): RunRow[] {
  const rows: RunRow[] = [];
  for (let s = 0; s < 12; s += 1) {
    const subject = `acct-${s}`;
    for (let i = 0; i < 4; i += 1) {
      const item = `${subject}-i${i}`;
      rows.push(makeRun({ item, subject, version: 'v1', score: 0.4 + (s % 3) * 0.1 }));
      rows.push(makeRun({ item, subject, version: 'v2', score: 0.5 + (s % 4) * 0.1 }));
    }
  }
  return rows;
}

describe('numeric building blocks', () => {
  it('keeps missing runs in the denominator when valuing a cell', () => {
    const cell = { scored: [1, 1, 1], attributableMissing: 1, independentDropped: 0 };
    expect(cellValue(cell, 0)).toBeCloseTo(0.75, 12);
    expect(cellValue(cell, 1)).toBeCloseTo(1, 12);
  });

  it('ignores dropped runs when valuing a cell', () => {
    const cell = { scored: [1, 1], attributableMissing: 0, independentDropped: 5 };
    expect(cellValue(cell, 0)).toBe(1);
  });

  it('interpolates quantiles the way R and NumPy do', () => {
    const sample = [1, 2, 3, 4];
    expect(quantile(sample, 0)).toBe(1);
    expect(quantile(sample, 1)).toBe(4);
    expect(quantile(sample, 0.5)).toBeCloseTo(2.5, 12);
    expect(quantile(sample, 0.25)).toBeCloseTo(1.75, 12);
  });

  it('returns the single value when the sample has one element', () => {
    expect(quantile([7], 0.3)).toBe(7);
  });

  it('draws reproducible indices inside the requested range', () => {
    const first = createRng('seed');
    const second = createRng('seed');
    const other = createRng('different');
    const a: number[] = [];
    const b: number[] = [];
    const c: number[] = [];
    for (let i = 0; i < 500; i += 1) {
      a.push(first.nextBelow(7));
      b.push(second.nextBelow(7));
      c.push(other.nextBelow(7));
    }
    expect(b).toEqual(a);
    expect(c).not.toEqual(a);
    expect(Math.min(...a)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...a)).toBeLessThan(7);
  });

  it('covers every index of a small range rather than favouring the first', () => {
    const rng = createRng('coverage');
    const counts = new Array<number>(5).fill(0);
    for (let i = 0; i < 20000; i += 1) {
      const index = rng.nextBelow(5);
      counts[index] = (counts[index] ?? 0) + 1;
    }
    for (const count of counts) {
      expect(count).toBeGreaterThan(3400);
      expect(count).toBeLessThan(4600);
    }
  });
});

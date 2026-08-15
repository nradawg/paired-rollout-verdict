import { describe, expect, it } from 'vitest';
import { attributeRows, validateTimeline } from '../src/attribution.js';
import { buildPanel } from '../src/panel.js';
import { normalizeRows, type DropoutPolicy, type RunRow } from '../src/rows.js';
import { decideVerdict } from '../src/index.js';
import { expectCode, makeRun, options } from './helpers.js';

const SCALE = { min: 0, max: 1, higherIsBetter: true };
const EMPTY_TIMELINE = { epochs: [], overlaps: [] };
const POLICY: DropoutPolicy = {
  refused: 'attributable',
  unparseable: 'attributable',
  infrastructureError: 'independent',
};

function panelOf(rows: readonly RunRow[], policy: DropoutPolicy = POLICY) {
  const attributed = attributeRows(
    normalizeRows(rows, SCALE),
    validateTimeline(EMPTY_TIMELINE),
    'v1',
    'v2',
  );
  return buildPanel(attributed.attributed, 'v1', 'v2', policy);
}

describe('panel construction', () => {
  it('collapses repeated runs of the same item into one cell per version', () => {
    const rows = [
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 0.2 }),
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 0.4 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 0.6 }),
    ];
    const panel = panelOf(rows);
    expect(panel.pairs).toHaveLength(1);
    expect(panel.pairs[0]?.control.scored).toEqual([0.2, 0.4]);
    expect(panel.pairs[0]?.treatment.scored).toEqual([0.6]);
  });

  it('gives a heavily retried item no more weight than an item seen once', () => {
    const single: RunRow[] = [];
    const repeated: RunRow[] = [];
    for (let s = 0; s < 6; s += 1) {
      const subject = `acct-${s}`;
      const control = s === 0 ? 0.9 : 0.4;
      const treatment = s === 0 ? 0.1 : 0.6;
      single.push(
        makeRun({ item: `${subject}-i`, subject, version: 'v1', score: control }),
        makeRun({ item: `${subject}-i`, subject, version: 'v2', score: treatment }),
      );
      repeated.push(
        makeRun({ item: `${subject}-i`, subject, version: 'v1', score: control }),
        makeRun({ item: `${subject}-i`, subject, version: 'v2', score: treatment }),
      );
      if (s === 0) {
        // The loud account replays its one bad item forty more times.
        for (let k = 0; k < 40; k += 1) {
          repeated.push(
            makeRun({ item: `${subject}-i`, subject, version: 'v1', score: control }),
            makeRun({ item: `${subject}-i`, subject, version: 'v2', score: treatment }),
          );
        }
      }
    }
    const a = decideVerdict(single, options({ weighting: 'per-item' }));
    const b = decideVerdict(repeated, options({ weighting: 'per-item' }));
    expect(b.effect.lower).toBeCloseTo(a.effect.lower, 12);
    expect(b.panel.pairedItems).toBe(a.panel.pairedItems);
  });

  it('keeps only items both versions attempted and counts the rest by arm', () => {
    const panel = panelOf([
      makeRun({ item: 'both', subject: 's', version: 'v1', score: 0.5 }),
      makeRun({ item: 'both', subject: 's', version: 'v2', score: 0.5 }),
      makeRun({ item: 'control-only', subject: 's', version: 'v1', score: 0.5 }),
      makeRun({ item: 'treatment-only', subject: 's', version: 'v2', score: 0.5 }),
    ]);
    expect(panel.summary.pairedItems).toBe(1);
    expect(panel.summary.controlOnlyItems).toBe(1);
    expect(panel.summary.treatmentOnlyItems).toBe(1);
    expect(panel.summary.items).toBe(3);
  });

  it('refuses an item that belongs to two accounts', () => {
    const error = expectCode(
      () =>
        panelOf([
          makeRun({ item: 'a', subject: 's1', version: 'v1', score: 0.5, id: 'first' }),
          makeRun({ item: 'a', subject: 's2', version: 'v2', score: 0.5, id: 'second' }),
        ]),
      'subject_conflict',
    );
    expect(error.message).toContain('"first"');
    expect(error.message).toContain('"second"');
  });

  it('keeps an attributable failure in the denominator', () => {
    const panel = panelOf([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', kind: 'refused' }),
    ]);
    expect(panel.pairs[0]?.treatment.attributableMissing).toBe(1);
    expect(panel.summary.treatment.coverage).toBeCloseTo(0.5, 12);
  });

  it('drops an independent failure out of the denominator entirely', () => {
    const panel = panelOf([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', kind: 'infrastructure_error' }),
    ]);
    expect(panel.pairs[0]?.treatment.attributableMissing).toBe(0);
    expect(panel.pairs[0]?.treatment.independentDropped).toBe(1);
    expect(panel.summary.treatment.coverage).toBe(1);
    expect(panel.summary.treatment.runs).toBe(2);
  });

  it('honours a policy that calls refusals independent', () => {
    const panel = panelOf(
      [
        makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
        makeRun({ item: 'a', subject: 's', version: 'v2', kind: 'refused' }),
        makeRun({ item: 'a', subject: 's', version: 'v2', score: 0.5 }),
      ],
      { refused: 'independent', unparseable: 'attributable', infrastructureError: 'independent' },
    );
    expect(panel.pairs[0]?.treatment.attributableMissing).toBe(0);
    expect(panel.pairs[0]?.treatment.independentDropped).toBe(1);
  });

  it('unpairs an item whose only runs in one arm were dropped as independent', () => {
    const panel = panelOf([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', kind: 'infrastructure_error' }),
    ]);
    expect(panel.summary.pairedItems).toBe(0);
    expect(panel.summary.controlOnlyItems).toBe(1);
  });

  it('reports a null complete case mean for an arm that never produced a score', () => {
    const panel = panelOf([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', kind: 'refused' }),
    ]);
    expect(panel.summary.treatment.completeCaseMean).toBeNull();
    expect(panel.summary.control.completeCaseMean).toBe(1);
  });

  it('measures how much of the panel one account holds', () => {
    const rows: RunRow[] = [];
    for (let i = 0; i < 7; i += 1) {
      rows.push(
        makeRun({ item: `whale-${i}`, subject: 'whale', version: 'v1', score: 0.5 }),
        makeRun({ item: `whale-${i}`, subject: 'whale', version: 'v2', score: 0.5 }),
      );
    }
    rows.push(
      makeRun({ item: 'small-1', subject: 'small', version: 'v1', score: 0.5 }),
      makeRun({ item: 'small-1', subject: 'small', version: 'v2', score: 0.5 }),
    );
    const panel = panelOf(rows);
    expect(panel.summary.maxItemsPerSubject).toBe(7);
    expect(panel.summary.largestSubjectShare).toBeCloseTo(7 / 8, 12);
  });

  it('orders items and accounts by id rather than by arrival', () => {
    const forward = panelOf([
      makeRun({ item: 'b', subject: 'z', version: 'v1', score: 0.5 }),
      makeRun({ item: 'b', subject: 'z', version: 'v2', score: 0.5 }),
      makeRun({ item: 'a', subject: 'y', version: 'v1', score: 0.5 }),
      makeRun({ item: 'a', subject: 'y', version: 'v2', score: 0.5 }),
    ]);
    expect(forward.pairs.map((p) => p.itemId)).toEqual(['a', 'b']);
    expect(forward.subjects.map((s) => s.subjectId)).toEqual(['y', 'z']);
  });

  it('produces the same verdict whatever order the log rows arrive in', () => {
    const rows: RunRow[] = [];
    for (let s = 0; s < 8; s += 1) {
      for (let i = 0; i < 3; i += 1) {
        rows.push(
          makeRun({ item: `s${s}-i${i}`, subject: `acct-${s}`, version: 'v1', score: (s % 4) / 4 }),
          makeRun({ item: `s${s}-i${i}`, subject: `acct-${s}`, version: 'v2', score: ((s + 1) % 4) / 4 }),
        );
      }
    }
    const shuffled = [...rows].reverse();
    const a = decideVerdict(rows, options());
    const b = decideVerdict(shuffled, options());
    expect(b.effect).toEqual(a.effect);
    expect(b.verdict).toBe(a.verdict);
  });

  it('counts every attributed run in the arm totals, paired or not', () => {
    const panel = panelOf([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 0.5 }),
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 0.5 }),
      makeRun({ item: 'lonely', subject: 's', version: 'v1', score: 0.1 }),
    ]);
    expect(panel.summary.control.runs).toBe(2);
    expect(panel.summary.control.completeCaseMean).toBeCloseTo(0.3, 12);
    expect(panel.summary.pairedItems).toBe(1);
  });
});

import { describe, expect, it } from 'vitest';
import { attributeRows, validateTimeline } from '../src/attribution.js';
import { normalizeRows } from '../src/rows.js';
import { decideVerdict } from '../src/index.js';
import { expectCode, makeRun, naiveImprovement, options } from './helpers.js';

const SCALE = { min: 0, max: 1, higherIsBetter: true };

const TIMELINE = {
  epochs: [
    { version: 'v1', from: 0, until: 1000 },
    { version: 'v2', from: 1000, until: 2000 },
  ],
  overlaps: [],
};

function attribute(rows: ReturnType<typeof makeRun>[], timeline: unknown = TIMELINE) {
  return attributeRows(normalizeRows(rows, SCALE), validateTimeline(timeline), 'v1', 'v2');
}

describe('timeline validation', () => {
  it('rejects two epochs covering the same instant', () => {
    const error = expectCode(
      () =>
        validateTimeline({
          epochs: [
            { version: 'v1', from: 0, until: 1200 },
            { version: 'v2', from: 1000, until: 2000 },
          ],
          overlaps: [],
        }),
      'invalid_timeline',
    );
    expect(error.message).toContain('overlap window instead');
  });

  it('rejects an epoch that intersects an overlap window', () => {
    expectCode(
      () =>
        validateTimeline({
          epochs: [{ version: 'v1', from: 0, until: 1200 }],
          overlaps: [{ from: 1000, until: 1400 }],
        }),
      'invalid_timeline',
    );
  });

  it('rejects intersecting overlap windows rather than merging them', () => {
    const error = expectCode(
      () =>
        validateTimeline({
          epochs: [],
          overlaps: [
            { from: 0, until: 100 },
            { from: 50, until: 200 },
          ],
        }),
      'invalid_timeline',
    );
    expect(error.message).toContain('Merging them here would be a guess');
  });

  it('rejects a window whose end is not after its start', () => {
    expectCode(
      () => validateTimeline({ epochs: [{ version: 'v1', from: 500, until: 500 }], overlaps: [] }),
      'invalid_timeline',
    );
  });

  it('rejects a timeline missing its overlaps array', () => {
    expectCode(() => validateTimeline({ epochs: [] }), 'invalid_timeline');
  });

  it('accepts touching epochs because windows are half open', () => {
    const timeline = validateTimeline(TIMELINE);
    expect(timeline.epochs).toHaveLength(2);
  });

  it('sorts epochs so lookup does not depend on declaration order', () => {
    const timeline = validateTimeline({
      epochs: [
        { version: 'v2', from: 1000, until: 2000 },
        { version: 'v1', from: 0, until: 1000 },
      ],
      overlaps: [],
    });
    expect(timeline.epochs.map((e) => e.version)).toEqual(['v1', 'v2']);
  });
});

describe('attribution', () => {
  it('prefers the request time version over the stamp on the row', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 1, recordedVersion: 'v1' }),
    ]);
    expect(result.attributed).toHaveLength(1);
    expect(result.attributed[0]?.version).toBe('v2');
    expect(result.attributed[0]?.source).toBe('request_log');
    expect(result.summary.reattributedRows).toBe(1);
  });

  it('resolves the version from the epoch containing the request', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v2', score: 1, useTimeline: true, requestedAt: 1500 }),
    ]);
    expect(result.attributed[0]?.source).toBe('timeline_epoch');
    expect(result.attributed[0]?.version).toBe('v2');
  });

  it('reattributes a run whose stamp disagrees with its request epoch', () => {
    // Requested well inside the v2 epoch, stamped v1 because the version was resolved
    // when the run finished. This is the misfiling the module exists to undo.
    const result = attribute([
      makeRun({
        item: 'a',
        subject: 's',
        version: 'v2',
        kind: 'refused',
        useTimeline: true,
        recordedVersion: 'v1',
        requestedAt: 1200,
        completedAt: 1900,
      }),
    ]);
    expect(result.attributed[0]?.version).toBe('v2');
    expect(result.attributed[0]?.reattributed).toBe(true);
    expect(result.summary.reattributedRows).toBe(1);
  });

  it('reads the request timestamp, not the completion timestamp', () => {
    const result = attribute([
      makeRun({
        item: 'a',
        subject: 's',
        version: 'v1',
        score: 0.5,
        useTimeline: true,
        requestedAt: 990,
        completedAt: 1900,
        recordedVersion: 'v2',
      }),
    ]);
    expect(result.attributed[0]?.version).toBe('v1');
    expect(result.attributed[0]?.reattributed).toBe(true);
  });

  it('treats the epoch start as inclusive and the end as exclusive', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'x', score: 1, useTimeline: true, requestedAt: 1000 }),
      makeRun({ item: 'b', subject: 's', version: 'x', score: 1, useTimeline: true, requestedAt: 999 }),
    ]);
    expect(result.attributed.map((entry) => entry.version)).toEqual(['v2', 'v1']);
  });

  it('quarantines runs requested while both versions were live', () => {
    const result = attribute(
      [
        makeRun({
          item: 'a',
          subject: 's',
          version: 'v2',
          score: 1,
          useTimeline: true,
          requestedAt: 1050,
        }),
      ],
      {
        epochs: [
          { version: 'v1', from: 0, until: 1000 },
          { version: 'v2', from: 1100, until: 2000 },
        ],
        overlaps: [{ from: 1000, until: 1100 }],
      },
    );
    expect(result.attributed).toHaveLength(0);
    expect(result.summary.byAmbiguityReason.served_during_overlap).toBe(1);
    expect(result.ambiguous[0]?.reason).toBe('served_during_overlap');
  });

  it('quarantines runs requested outside every declared epoch', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1, useTimeline: true, requestedAt: 9000 }),
    ]);
    expect(result.summary.byAmbiguityReason.outside_declared_timeline).toBe(1);
    expect(result.summary.ambiguousFraction).toBe(1);
  });

  it('excludes a third version as out of scope rather than as ambiguous', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v0', score: 1 }),
      makeRun({ item: 'b', subject: 's', version: 'v1', score: 1 }),
    ]);
    expect(result.summary.outOfScopeRows).toBe(1);
    expect(result.summary.ambiguousRows).toBe(0);
    expect(result.summary.ambiguousFraction).toBe(0);
  });

  it('counts the two attribution sources separately', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1 }),
      makeRun({ item: 'b', subject: 's', version: 'v2', score: 1, useTimeline: true, requestedAt: 1500 }),
    ]);
    expect(result.summary.fromRequestLog).toBe(1);
    expect(result.summary.fromTimelineEpoch).toBe(1);
  });

  it('reports an ambiguous fraction over in scope rows only', () => {
    const result = attribute([
      makeRun({ item: 'a', subject: 's', version: 'v1', score: 1, useTimeline: true, requestedAt: 500 }),
      makeRun({ item: 'b', subject: 's', version: 'v1', score: 1, useTimeline: true, requestedAt: 9000 }),
      makeRun({ item: 'c', subject: 's', version: 'v0', score: 1 }),
    ]);
    expect(result.summary.ambiguousFraction).toBeCloseTo(0.5, 10);
  });
});

describe('decideVerdict refuses unattributable logs', () => {
  it('throws when too many runs cannot be placed', () => {
    const rows = [
      makeRun({ item: 'a', subject: 's1', version: 'v1', score: 1, useTimeline: true, requestedAt: 500 }),
      makeRun({ item: 'a', subject: 's1', version: 'v2', score: 1, useTimeline: true, requestedAt: 1050 }),
      makeRun({ item: 'b', subject: 's2', version: 'v1', score: 1, useTimeline: true, requestedAt: 500 }),
      makeRun({ item: 'b', subject: 's2', version: 'v2', score: 1, useTimeline: true, requestedAt: 1060 }),
    ];
    const error = expectCode(
      () =>
        decideVerdict(
          rows,
          options({
            maxAmbiguousFraction: 0.1,
            timeline: {
              epochs: [
                { version: 'v1', from: 0, until: 1000 },
                { version: 'v2', from: 1100, until: 2000 },
              ],
              overlaps: [{ from: 1000, until: 1100 }],
            },
          }),
        ),
      'ambiguous_attribution',
    );
    expect(error.message).toContain('requested while both versions were live');
  });

  it('allows quarantined runs when the caller has budgeted for them', () => {
    const rows = [];
    for (let s = 0; s < 4; s += 1) {
      rows.push(
        makeRun({ item: `i${s}`, subject: `s${s}`, version: 'v1', score: 0.4, useTimeline: true, requestedAt: 500 }),
        makeRun({ item: `i${s}`, subject: `s${s}`, version: 'v2', score: 0.6, useTimeline: true, requestedAt: 1500 }),
      );
    }
    rows.push(
      makeRun({ item: 'stray', subject: 's0', version: 'v2', score: 0.9, useTimeline: true, requestedAt: 1050 }),
    );
    const report = decideVerdict(
      rows,
      options({
        maxAmbiguousFraction: 0.2,
        timeline: {
          epochs: [
            { version: 'v1', from: 0, until: 1000 },
            { version: 'v2', from: 1100, until: 2000 },
          ],
          overlaps: [{ from: 1000, until: 1100 }],
        },
      }),
    );
    expect(report.attribution.ambiguousRows).toBe(1);
    expect(report.flags).toContain('ambiguous_rows_excluded');
  });

  it('undoes a rollout misfiling that would otherwise hand the win to the treatment', () => {
    // Every account sends five items. Both versions handle four of them identically.
    // On the fifth the control scrapes a low score and the treatment refuses, but the
    // refusal was stamped with the control's label because the version was resolved at
    // completion. The naive average never sees the refusal at all.
    const rows = [];
    for (let s = 0; s < 20; s += 1) {
      const subject = `acct-${s}`;
      for (let i = 0; i < 4; i += 1) {
        rows.push(
          makeRun({ item: `${subject}-i${i}`, subject, version: 'v1', score: 0.7, useTimeline: true, requestedAt: 500 }),
          makeRun({ item: `${subject}-i${i}`, subject, version: 'v2', score: 0.7, useTimeline: true, requestedAt: 1500 }),
        );
      }
      rows.push(
        makeRun({ item: `${subject}-hard`, subject, version: 'v1', score: 0.3, useTimeline: true, requestedAt: 500 }),
        makeRun({
          item: `${subject}-hard`,
          subject,
          version: 'v2',
          kind: 'refused',
          useTimeline: true,
          requestedAt: 1200,
          completedAt: 1900,
          recordedVersion: 'v1',
        }),
      );
    }

    expect(naiveImprovement(rows, 'v1', 'v2')).toBeGreaterThan(0);

    const report = decideVerdict(rows, options({ timeline: TIMELINE }));
    expect(report.attribution.reattributedRows).toBe(20);
    expect(report.flags).toContain('rows_reattributed_by_request_time');
    expect(report.verdict).not.toBe('treatment');
    expect(report.panel.treatment.attributableMissing).toBe(20);
  });
});

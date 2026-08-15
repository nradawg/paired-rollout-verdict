import { describe, invalidTimeline, requireFiniteNumber, requireNonEmptyString } from './errors.js';
import type { NormalizedRow } from './rows.js';

/**
 * A window during which exactly one version could have served a request. Half open:
 * `from` is included, `until` is excluded, so touching epochs do not overlap.
 */
export interface VersionEpoch {
  readonly version: string;
  readonly from: number;
  readonly until: number;
}

/** A window during which more than one version was live. Also half open. */
export interface OverlapWindow {
  readonly from: number;
  readonly until: number;
}

/**
 * The rollout as it actually happened, in the same clock as the row timestamps.
 *
 * WHY this is required rather than inferred from the rows: the version stamped on a row
 * is normally resolved when the run completes. During a cutover a request that arrived
 * under one version and finished under the next gets filed under the version that was
 * live at the end, which moves the new version's slowest and most failure prone runs
 * into the old version's column. Nothing in the rows themselves reveals that, because
 * the misfiled rows look exactly like ordinary rows. Only an external record of when
 * each version was serving can catch it.
 */
export interface RolloutTimeline {
  readonly epochs: readonly VersionEpoch[];
  readonly overlaps: readonly OverlapWindow[];
}

export type AttributionSource = 'request_log' | 'timeline_epoch';

export type AmbiguityReason =
  /** Requested while more than one version was live, and the logger did not record which. */
  | 'served_during_overlap'
  /** Requested at a time the timeline says nothing about. */
  | 'outside_declared_timeline';

export interface AttributedRow {
  readonly row: NormalizedRow;
  /** Always either the control or the treatment label. */
  readonly version: string;
  readonly source: AttributionSource;
  /** True when the version resolved here disagrees with the version stamped on the row. */
  readonly reattributed: boolean;
}

export interface AmbiguousRow {
  readonly runId: string;
  readonly requestedAt: number;
  readonly reason: AmbiguityReason;
}

export interface OutOfScopeRow {
  readonly runId: string;
  readonly version: string;
}

export interface AttributionSummary {
  readonly totalRows: number;
  readonly attributedRows: number;
  readonly ambiguousRows: number;
  /** Ambiguous rows as a share of the rows that were in scope at all. */
  readonly ambiguousFraction: number;
  readonly outOfScopeRows: number;
  /** Rows whose resolved version disagreed with the version the logger stamped on them. */
  readonly reattributedRows: number;
  readonly fromRequestLog: number;
  readonly fromTimelineEpoch: number;
  readonly byAmbiguityReason: Readonly<Record<AmbiguityReason, number>>;
}

export interface AttributionResult {
  readonly attributed: readonly AttributedRow[];
  readonly ambiguous: readonly AmbiguousRow[];
  readonly outOfScope: readonly OutOfScopeRow[];
  readonly summary: AttributionSummary;
}

interface Interval {
  readonly from: number;
  readonly until: number;
}

function validateWindow(raw: unknown, label: string): Interval {
  if (typeof raw !== 'object' || raw === null) {
    throw invalidTimeline(
      `${label} must be an object with numeric from and until fields but received ${describe(raw)}. ` +
        'The timeline is what lets this module tell a genuine version boundary from a logging ' +
        'artefact, so it cannot be partially specified.',
    );
  }
  const window = raw as { from?: unknown; until?: unknown };
  const from = requireFiniteNumber(window.from, `${label}.from`);
  const until = requireFiniteNumber(window.until, `${label}.until`);
  if (!(from < until)) {
    throw invalidTimeline(
      `${label} has from ${from} and until ${until}, but from must be strictly earlier. ` +
        'An empty or reversed window silently covers no requests, so every row it was meant to ' +
        'describe would fall through to the ambiguous pile without any explanation.',
    );
  }
  return { from, until };
}

function overlapsInterval(a: Interval, b: Interval): boolean {
  return a.from < b.until && b.from < a.until;
}

/**
 * Checks the timeline for the contradictions that would make attribution arbitrary, and
 * returns epochs and overlap windows sorted so lookups can binary search them.
 */
export function validateTimeline(value: unknown): {
  epochs: VersionEpoch[];
  overlaps: OverlapWindow[];
} {
  if (typeof value !== 'object' || value === null) {
    throw invalidTimeline(
      `timeline must be an object with epochs and overlaps arrays but received ${describe(value)}. ` +
        'If you genuinely have no overlap windows, pass an empty array so the claim is on the ' +
        'record rather than assumed.',
    );
  }
  const raw = value as { epochs?: unknown; overlaps?: unknown };
  if (!Array.isArray(raw.epochs) || !Array.isArray(raw.overlaps)) {
    throw invalidTimeline(
      `timeline.epochs and timeline.overlaps must both be arrays but received ` +
        `${describe(raw.epochs)} and ${describe(raw.overlaps)}. Both are required even when one ` +
        'of them is empty.',
    );
  }

  const epochs: VersionEpoch[] = raw.epochs.map((entry, index) => {
    const window = validateWindow(entry, `timeline.epochs[${index}]`);
    const version = requireNonEmptyString(
      (entry as { version?: unknown }).version,
      `timeline.epochs[${index}].version`,
    );
    return { version, from: window.from, until: window.until };
  });
  const overlaps: OverlapWindow[] = raw.overlaps.map((entry, index) =>
    validateWindow(entry, `timeline.overlaps[${index}]`),
  );

  epochs.sort((a, b) => a.from - b.from);
  overlaps.sort((a, b) => a.from - b.from);

  for (let i = 1; i < epochs.length; i += 1) {
    const previous = epochs[i - 1]!;
    const current = epochs[i]!;
    if (overlapsInterval(previous, current)) {
      throw invalidTimeline(
        `timeline epochs for ${JSON.stringify(previous.version)} and ` +
          `${JSON.stringify(current.version)} both cover the instant ${current.from}. ` +
          'An epoch is a claim that exactly one version was serving, so two of them cannot cover ' +
          'the same moment. If both versions really were live then, declare that stretch as an ' +
          'overlap window instead.',
      );
    }
  }

  for (let i = 1; i < overlaps.length; i += 1) {
    const previous = overlaps[i - 1]!;
    const current = overlaps[i]!;
    if (overlapsInterval(previous, current)) {
      throw invalidTimeline(
        `timeline overlap windows [${previous.from}, ${previous.until}) and ` +
          `[${current.from}, ${current.until}) intersect. Merging them here would be a guess about ` +
          'what happened between them, so they are rejected. Combine them into one window yourself ' +
          'if that is what the rollout did.',
      );
    }
  }

  for (const epoch of epochs) {
    for (const overlap of overlaps) {
      if (overlapsInterval(epoch, overlap)) {
        throw invalidTimeline(
          `The epoch for ${JSON.stringify(epoch.version)} spanning [${epoch.from}, ${epoch.until}) ` +
            `intersects the overlap window [${overlap.from}, ${overlap.until}). ` +
            'An epoch says one version was serving and an overlap says several were, so the same ' +
            'instant cannot be both. Trim the epoch to end where the overlap begins.',
        );
      }
    }
  }

  return { epochs, overlaps };
}

/** Half open containment lookup over an array already sorted by `from`. */
function findCovering<T extends Interval>(sorted: readonly T[], at: number): T | undefined {
  let low = 0;
  let high = sorted.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = sorted[mid]!;
    if (at < candidate.from) {
      high = mid - 1;
    } else if (at >= candidate.until) {
      low = mid + 1;
    } else {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Resolves which version served each run, at request time rather than at completion.
 *
 * The order of preference is deliberate. A version captured on the request path is a
 * direct observation and always wins. Failing that, an epoch containing the request
 * timestamp is an external record and beats the stamp on the row, because the stamp is
 * the thing suspected of being late. When neither is available the run is quarantined:
 * the alternative is to fall back on the very field whose reliability is in question,
 * which would reintroduce the bias in exactly the rows most likely to carry it.
 */
export function attributeRows(
  rows: readonly NormalizedRow[],
  timeline: { epochs: readonly VersionEpoch[]; overlaps: readonly OverlapWindow[] },
  control: string,
  treatment: string,
): AttributionResult {
  const attributed: AttributedRow[] = [];
  const ambiguous: AmbiguousRow[] = [];
  const outOfScope: OutOfScopeRow[] = [];
  const byAmbiguityReason: Record<AmbiguityReason, number> = {
    served_during_overlap: 0,
    outside_declared_timeline: 0,
  };
  let fromRequestLog = 0;
  let fromTimelineEpoch = 0;
  let reattributedRows = 0;

  for (const row of rows) {
    let version: string | undefined;
    let source: AttributionSource = 'request_log';

    if (row.requestVersion !== undefined) {
      version = row.requestVersion;
    } else {
      const overlap = findCovering(timeline.overlaps, row.requestedAt);
      if (overlap !== undefined) {
        ambiguous.push({
          runId: row.runId,
          requestedAt: row.requestedAt,
          reason: 'served_during_overlap',
        });
        byAmbiguityReason.served_during_overlap += 1;
        continue;
      }
      const epoch = findCovering(timeline.epochs, row.requestedAt);
      if (epoch === undefined) {
        ambiguous.push({
          runId: row.runId,
          requestedAt: row.requestedAt,
          reason: 'outside_declared_timeline',
        });
        byAmbiguityReason.outside_declared_timeline += 1;
        continue;
      }
      version = epoch.version;
      source = 'timeline_epoch';
    }

    // A run served by some third version is not part of this comparison. It is excluded
    // separately from the ambiguous rows because there is nothing uncertain about it,
    // and folding it into the ambiguity rate would make a clean log look suspect.
    if (version !== control && version !== treatment) {
      outOfScope.push({ runId: row.runId, version });
      continue;
    }

    const reattributed = version !== row.recordedVersion;
    if (reattributed) reattributedRows += 1;
    if (source === 'request_log') fromRequestLog += 1;
    else fromTimelineEpoch += 1;

    attributed.push({ row, version, source, reattributed });
  }

  const inScope = attributed.length + ambiguous.length;
  return {
    attributed,
    ambiguous,
    outOfScope,
    summary: {
      totalRows: rows.length,
      attributedRows: attributed.length,
      ambiguousRows: ambiguous.length,
      ambiguousFraction: inScope === 0 ? 0 : ambiguous.length / inScope,
      outOfScopeRows: outOfScope.length,
      reattributedRows,
      fromRequestLog,
      fromTimelineEpoch,
      byAmbiguityReason,
    },
  };
}

import { internalInvariant, invalidOptions, describe, requireFraction } from './errors.js';
import type { Panel, PairedItem, Cell } from './panel.js';
import { bestScore, worstScore, type ScoreScale } from './rows.js';

/**
 * Which estimand the verdict answers.
 *
 * `per-subject` gives every account one vote, so the answer is the improvement the
 * average account sees. `per-item` gives every item one vote, so the answer is the
 * improvement across the workload as a whole and an account that sends a thousand items
 * counts a thousand times.
 *
 * WHY there is no default: both are defensible and they routinely disagree. A change
 * that helps one enormous integration and hurts everyone else wins under `per-item` and
 * loses under `per-subject`, and which of those is the right call is a product decision,
 * not a statistical one. Note that this choice is about weighting only. The uncertainty
 * is clustered by account under both settings, because two items from the same account
 * are not two independent observations either way.
 */
export type Weighting = 'per-subject' | 'per-item';

export interface BootstrapOptions {
  readonly resamples: number;
  /** Any string. The same seed and the same rows always produce the same interval. */
  readonly seed: string;
  /** Two sided coverage, for example 0.95. */
  readonly confidence: number;
}

export interface EffectEstimate {
  /**
   * Worst case improvement of the treatment over the control, obtained by charging every
   * attributable treatment failure at the worst admissible score and every attributable
   * control failure at the best. Positive means the treatment wins even then.
   */
  readonly lower: number;
  /** Best case improvement, from the opposite imputation. */
  readonly upper: number;
  /** Cluster bootstrap interval around the pair of bounds above. */
  readonly interval: { readonly lower: number; readonly upper: number; readonly confidence: number };
  readonly resamples: number;
  readonly weighting: Weighting;
}

export const MIN_RESAMPLES = 50;

export function validateWeighting(value: unknown): Weighting {
  if (value !== 'per-subject' && value !== 'per-item') {
    throw invalidOptions(
      `weighting must be either "per-subject" or "per-item" but received ${describe(value)}. ` +
        'Pick "per-subject" when the decision is about what a typical account experiences, and ' +
        '"per-item" when it is about total volume handled. Leaving it implicit would let whichever ' +
        'account happens to send the most traffic decide the rollout on its own.',
    );
  }
  return value;
}

export function validateBootstrap(value: unknown): BootstrapOptions {
  if (typeof value !== 'object' || value === null) {
    throw invalidOptions(
      `bootstrap must be an object with resamples, seed, and confidence but received ${describe(value)}. ` +
        'The interval is the difference between a real verdict and a coin flip dressed up as one, so ' +
        'it is not optional.',
    );
  }
  const raw = value as { resamples?: unknown; seed?: unknown; confidence?: unknown };
  if (typeof raw.resamples !== 'number' || !Number.isInteger(raw.resamples) || raw.resamples < MIN_RESAMPLES) {
    throw invalidOptions(
      `bootstrap.resamples must be an integer of at least ${MIN_RESAMPLES} but received ` +
        `${describe(raw.resamples)}. A percentile interval read off a handful of resamples is mostly ` +
        'the resampling noise, and it will happily declare a winner that a rerun contradicts. Use a ' +
        'few thousand for anything you plan to act on.',
    );
  }
  if (typeof raw.seed !== 'string' || raw.seed.length === 0) {
    throw invalidOptions(
      `bootstrap.seed must be a non empty string but received ${describe(raw.seed)}. ` +
        'The seed is what makes the verdict reproducible. Without a fixed one, rerunning the same ' +
        'analysis on the same rows can flip the call, and nobody can tell whether a disagreement ' +
        'came from the data or from the draw.',
    );
  }
  const confidence = requireFraction(raw.confidence, 'bootstrap.confidence');
  if (confidence <= 0.5 || confidence >= 1) {
    throw invalidOptions(
      `bootstrap.confidence must be greater than 0.5 and less than 1 but received ${confidence}. ` +
        'A coverage at or below one half is not evidence, and a coverage of exactly 1 asks for an ' +
        'interval that no finite resampling can produce. Use something like 0.95.',
    );
  }
  return { resamples: raw.resamples, seed: raw.seed, confidence };
}

/**
 * Deterministic xorshift128 seeded from the caller's string. Node's own randomness is
 * deliberately not used: a verdict that changes between runs of the same data is not a
 * verdict, and an operator comparing two reports needs to know that any difference came
 * from the rows.
 */
export function createRng(seed: string): { nextUint32(): number; nextBelow(n: number): number } {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const mix = (): number => {
    h ^= h << 13;
    h >>>= 0;
    h ^= h >>> 17;
    h ^= h << 5;
    h >>>= 0;
    return h;
  };
  let x = mix() || 0x9e3779b9;
  let y = mix() || 0x243f6a88;
  let z = mix() || 0xb7e15162;
  let w = mix() || 0x85ebca6b;

  const nextUint32 = (): number => {
    const t = (x ^ (x << 11)) >>> 0;
    x = y;
    y = z;
    z = w;
    w = ((w ^ (w >>> 19)) ^ (t ^ (t >>> 8))) >>> 0;
    return w;
  };

  return {
    nextUint32,
    // Rejection sampling rather than a modulo. With a small number of accounts the
    // leftover range of a modulo favours the first few indices, which for a cluster
    // bootstrap means systematically oversampling whichever accounts sort earliest and
    // quietly narrowing the interval around them.
    nextBelow(n: number): number {
      if (n <= 0) throw internalInvariant(`Cannot draw an index below ${n}.`);
      const limit = Math.floor(0x100000000 / n) * n;
      let value = nextUint32();
      while (value >= limit) value = nextUint32();
      return value % n;
    },
  };
}

/** Type 7 quantile, matching the default in R and NumPy, on an ascending array. */
export function quantile(sorted: readonly number[], p: number): number {
  const n = sorted.length;
  if (n === 0) throw internalInvariant('Cannot take a quantile of an empty sample.');
  if (n === 1) return sorted[0]!;
  const position = (n - 1) * p;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  const lowValue = sorted[low]!;
  if (low === high) return lowValue;
  const highValue = sorted[high]!;
  const weight = position - low;
  return lowValue * (1 - weight) + highValue * weight;
}

/**
 * The mean this cell would report if every attributable failure were charged at
 * `impute`. The failures stay in the denominator, which is the whole point: a version
 * that answered three of ten items perfectly is not a version that scored perfectly.
 */
export function cellValue(cell: Cell, impute: number): number {
  const denominator = cell.scored.length + cell.attributableMissing;
  if (denominator === 0) {
    throw internalInvariant('A paired cell reached scoring with no runs in it.');
  }
  let total = impute * cell.attributableMissing;
  for (const score of cell.scored) total += score;
  return total / denominator;
}

function improvement(treatmentValue: number, controlValue: number, scale: ScoreScale): number {
  return scale.higherIsBetter ? treatmentValue - controlValue : controlValue - treatmentValue;
}

/**
 * The pair of improvements this item is consistent with, given that its failed runs
 * could have gone any way.
 *
 * The lower bound charges the treatment's failures at the worst score and credits the
 * control's at the best, which is the least flattering reading of the treatment that the
 * data cannot rule out. The upper bound does the reverse. No assumption is made about
 * why a run failed, which is exactly why the two bounds are far apart when a version
 * refuses a lot: that distance is the part of the answer the log does not contain.
 */
export function itemBounds(pair: PairedItem, scale: ScoreScale): { low: number; high: number } {
  const best = bestScore(scale);
  const worst = worstScore(scale);
  const low = improvement(cellValue(pair.treatment, worst), cellValue(pair.control, best), scale);
  const high = improvement(cellValue(pair.treatment, best), cellValue(pair.control, worst), scale);
  if (high < low) {
    throw internalInvariant(
      `Item ${JSON.stringify(pair.itemId)} produced an upper bound of ${high} below its lower ` +
        `bound of ${low}.`,
    );
  }
  return { low, high };
}

interface SubjectTotals {
  readonly count: number;
  readonly sumLow: number;
  readonly sumHigh: number;
}

function summariseSubjects(panel: Panel, scale: ScoreScale): SubjectTotals[] {
  return panel.subjects.map((group) => {
    let sumLow = 0;
    let sumHigh = 0;
    for (const item of group.items) {
      const bounds = itemBounds(item, scale);
      sumLow += bounds.low;
      sumHigh += bounds.high;
    }
    return { count: group.items.length, sumLow, sumHigh };
  });
}

/**
 * Combines per account totals into a single number under the chosen weighting. The
 * indices argument is what the bootstrap varies: on the observed sample it is every
 * account once, and on a resample it is accounts drawn with replacement.
 */
function combine(
  totals: readonly SubjectTotals[],
  indices: readonly number[],
  weighting: Weighting,
  pick: (t: SubjectTotals) => number,
): number {
  if (indices.length === 0) {
    throw internalInvariant('Tried to combine an empty set of accounts.');
  }
  if (weighting === 'per-subject') {
    let total = 0;
    for (const index of indices) {
      const subject = totals[index]!;
      total += pick(subject) / subject.count;
    }
    return total / indices.length;
  }
  let total = 0;
  let items = 0;
  for (const index of indices) {
    const subject = totals[index]!;
    total += pick(subject);
    items += subject.count;
  }
  if (items === 0) throw internalInvariant('Tried to combine accounts holding no items.');
  return total / items;
}

const takeLow = (t: SubjectTotals): number => t.sumLow;
const takeHigh = (t: SubjectTotals): number => t.sumHigh;

/**
 * Point bounds plus a cluster bootstrap interval around them.
 *
 * The resampling unit is the account, not the row. Rows from one account are correlated
 * by construction, since the same integration sends the same shaped work and hits the
 * same failure modes, and resampling rows would treat those repeats as independent
 * confirmations. That is what produces an interval narrow enough to declare a winner on
 * the strength of one heavy user.
 *
 * The reported interval takes the lower percentile of the lower bound and the upper
 * percentile of the upper bound. That is a union of the two, so it is conservative: it
 * refuses to call a winner unless the treatment is ahead across both the sampling
 * uncertainty and every way the failed runs could have gone.
 */
export function estimateEffect(
  panel: Panel,
  scale: ScoreScale,
  weighting: Weighting,
  bootstrap: BootstrapOptions,
): EffectEstimate {
  const totals = summariseSubjects(panel, scale);
  if (totals.length === 0) {
    throw internalInvariant('Effect estimation reached an empty panel.');
  }
  const observed = totals.map((_, index) => index);
  const lower = combine(totals, observed, weighting, takeLow);
  const upper = combine(totals, observed, weighting, takeHigh);
  if (upper < lower) {
    throw internalInvariant(`Upper bound ${upper} came out below lower bound ${lower}.`);
  }

  const rng = createRng(bootstrap.seed);
  const lowDraws: number[] = [];
  const highDraws: number[] = [];
  const indices = new Array<number>(totals.length);
  for (let draw = 0; draw < bootstrap.resamples; draw += 1) {
    // A resample can contain only accounts that contributed no items, which cannot
    // happen here because every account in the panel holds at least one paired item.
    for (let i = 0; i < indices.length; i += 1) {
      indices[i] = rng.nextBelow(totals.length);
    }
    lowDraws.push(combine(totals, indices, weighting, takeLow));
    highDraws.push(combine(totals, indices, weighting, takeHigh));
  }
  lowDraws.sort((a, b) => a - b);
  highDraws.sort((a, b) => a - b);

  const alpha = 1 - bootstrap.confidence;
  return {
    lower,
    upper,
    interval: {
      lower: quantile(lowDraws, alpha / 2),
      upper: quantile(highDraws, 1 - alpha / 2),
      confidence: bootstrap.confidence,
    },
    resamples: bootstrap.resamples,
    weighting,
  };
}

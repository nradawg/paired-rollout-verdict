import {
  PairedRolloutError,
  describe,
  insufficientPanel,
  invalidOptions,
  requireFraction,
  requireNonEmptyString,
  requirePositiveInteger,
} from './errors.js';
import {
  attributeRows,
  validateTimeline,
  type AttributionSummary,
  type RolloutTimeline,
} from './attribution.js';
import { buildPanel, type ArmCoverage, type PanelSummary } from './panel.js';
import {
  normalizeRows,
  validateDropoutPolicy,
  validateScoreScale,
  type DropoutPolicy,
  type RunRow,
  type ScoreScale,
} from './rows.js';
import {
  estimateEffect,
  validateBootstrap,
  validateWeighting,
  type BootstrapOptions,
  type EffectEstimate,
  type Weighting,
} from './verdict.js';

export { PairedRolloutError } from './errors.js';
export type { VerdictErrorCode } from './errors.js';
export type {
  RunRow,
  RunOutcome,
  OutcomeKind,
  ScoreScale,
  DropoutPolicy,
  DropoutHandling,
} from './rows.js';
export type {
  RolloutTimeline,
  VersionEpoch,
  OverlapWindow,
  AttributionSummary,
  AmbiguityReason,
} from './attribution.js';
export type { Cell, PairedItem, ArmCoverage, PanelSummary, Panel } from './panel.js';
export type { Weighting, BootstrapOptions, EffectEstimate } from './verdict.js';
export { attributeRows, validateTimeline } from './attribution.js';
export { buildPanel } from './panel.js';
export { estimateEffect, quantile, createRng, itemBounds, cellValue } from './verdict.js';

export interface VerdictOptions {
  /** Version label of the incumbent. */
  readonly control: string;
  /** Version label of the change being judged. */
  readonly treatment: string;
  readonly scoreScale: ScoreScale;
  readonly dropout: DropoutPolicy;
  readonly timeline: RolloutTimeline;
  /**
   * Largest share of in scope rows that may be unattributable before the analysis is
   * refused outright.
   */
  readonly maxAmbiguousFraction: number;
  /**
   * Largest gap allowed between the two arms in the rate of failures the caller declared
   * independent of the version. Exceeding it means the declaration is contradicted by
   * the data.
   */
  readonly independentDropoutTolerance: number;
  readonly weighting: Weighting;
  readonly bootstrap: BootstrapOptions;
  readonly minPairedItems: number;
  /** At least 2. A cluster bootstrap over one account estimates nothing. */
  readonly minSubjects: number;
}

export type VerdictOutcome = 'treatment' | 'control' | 'inconclusive';

export type VerdictReason =
  | 'treatment_better_under_every_imputation'
  | 'control_better_under_every_imputation'
  /** The sign of the effect depends on how the failed runs are counted. */
  | 'dropout_bounds_span_zero'
  /** The bounds agree on a sign, but resampling accounts does not reproduce it. */
  | 'sampling_interval_spans_zero';

export type VerdictFlag =
  /** The naive average over scored rows points at an arm this module did not pick. */
  | 'complete_case_favours_a_loser'
  /** The arm with the better naive average is the arm that produced fewer usable answers. */
  | 'better_looking_arm_answered_fewer'
  | 'rows_reattributed_by_request_time'
  | 'ambiguous_rows_excluded'
  | 'one_account_holds_most_items';

export interface CompleteCaseReport {
  /**
   * What the obvious implementation would report: the difference of the per arm averages
   * over scored rows only, unweighted, with every failed run discarded. Present for
   * comparison, never used to decide anything.
   */
  readonly improvement: number | null;
  readonly control: ArmCoverage;
  readonly treatment: ArmCoverage;
}

export interface VerdictReport {
  readonly verdict: VerdictOutcome;
  readonly reasons: readonly VerdictReason[];
  readonly flags: readonly VerdictFlag[];
  readonly effect: EffectEstimate;
  readonly completeCase: CompleteCaseReport;
  readonly attribution: AttributionSummary;
  readonly panel: PanelSummary;
}

interface ResolvedOptions {
  control: string;
  treatment: string;
  scoreScale: ScoreScale;
  dropout: DropoutPolicy;
  timeline: ReturnType<typeof validateTimeline>;
  maxAmbiguousFraction: number;
  independentDropoutTolerance: number;
  weighting: Weighting;
  bootstrap: BootstrapOptions;
  minPairedItems: number;
  minSubjects: number;
}

function resolveOptions(value: unknown): ResolvedOptions {
  if (typeof value !== 'object' || value === null) {
    throw invalidOptions(
      `The second argument must be an options object but received ${describe(value)}. ` +
        'Every field of it encodes a judgement that would otherwise be made silently on your ' +
        'behalf, so none of them have defaults.',
    );
  }
  const raw = value as Record<string, unknown>;
  const control = requireNonEmptyString(raw.control, 'control');
  const treatment = requireNonEmptyString(raw.treatment, 'treatment');
  if (control === treatment) {
    throw invalidOptions(
      `control and treatment are both ${JSON.stringify(control)}. Comparing a version against ` +
        'itself puts every run in the same arm and leaves the other one empty, which reports as a ' +
        'panel with no pairs rather than as the tie you might expect. Name the two versions you ' +
        'actually want compared.',
    );
  }
  const minSubjects = requirePositiveInteger(raw.minSubjects, 'minSubjects');
  if (minSubjects < 2) {
    throw invalidOptions(
      `minSubjects is ${minSubjects}, but at least 2 is required. The interval here comes from ` +
        'resampling accounts, and resampling a single account returns that same account every ' +
        'time, so the interval collapses to a point and the verdict reads as certain when it is ' +
        'built on one customer. If you only have one account, you have a case study, not a test.',
    );
  }
  return {
    control,
    treatment,
    scoreScale: validateScoreScale(raw.scoreScale),
    dropout: validateDropoutPolicy(raw.dropout),
    timeline: validateTimeline(raw.timeline),
    maxAmbiguousFraction: requireFraction(raw.maxAmbiguousFraction, 'maxAmbiguousFraction'),
    independentDropoutTolerance: requireFraction(
      raw.independentDropoutTolerance,
      'independentDropoutTolerance',
    ),
    weighting: validateWeighting(raw.weighting),
    bootstrap: validateBootstrap(raw.bootstrap),
    minPairedItems: requirePositiveInteger(raw.minPairedItems, 'minPairedItems'),
    minSubjects,
  };
}

function independentRate(arm: ArmCoverage): number {
  return arm.runs === 0 ? 0 : arm.independentDropped / arm.runs;
}

/**
 * Decides which of two prompt versions did better, from production logs where the two
 * versions did not see the same work, did not fail at the same rate, and were not always
 * recorded against the request that produced them.
 *
 * Throws rather than returning a verdict whenever the input cannot support one. An
 * inconclusive verdict means the data is fine and the answer is genuinely undetermined,
 * which is a different situation and is reported as a result.
 */
export function decideVerdict(rows: readonly RunRow[], options: VerdictOptions): VerdictReport {
  const resolved = resolveOptions(options);
  const normalized = normalizeRows(rows, resolved.scoreScale);
  const attribution = attributeRows(
    normalized,
    resolved.timeline,
    resolved.control,
    resolved.treatment,
  );

  if (attribution.summary.ambiguousFraction > resolved.maxAmbiguousFraction) {
    const { ambiguousRows, ambiguousFraction, byAmbiguityReason } = attribution.summary;
    throw new PairedRolloutError(
      'ambiguous_attribution',
      `${ambiguousRows} of ${attribution.summary.attributedRows + ambiguousRows} in scope runs ` +
        `cannot be assigned to a version from their request time, a share of ` +
        `${ambiguousFraction.toFixed(4)} against a limit of ${resolved.maxAmbiguousFraction}. ` +
        `${byAmbiguityReason.served_during_overlap} were requested while both versions were live ` +
        `and ${byAmbiguityReason.outside_declared_timeline} fall outside every declared epoch. ` +
        'Falling back on the version stamped at completion is not an option here, because that ' +
        'stamp is late by exactly the duration of the run and files the slowest attempts under ' +
        'whichever version came next. Either log the version on the request path, narrow the ' +
        'overlap windows in the timeline, or analyse a period outside the cutover.',
    );
  }

  const panel = buildPanel(
    attribution.attributed,
    resolved.control,
    resolved.treatment,
    resolved.dropout,
  );

  const controlIndependent = independentRate(panel.summary.control);
  const treatmentIndependent = independentRate(panel.summary.treatment);
  const independentGap = Math.abs(controlIndependent - treatmentIndependent);
  if (independentGap > resolved.independentDropoutTolerance) {
    throw new PairedRolloutError(
      'dropout_policy_contradicted',
      `Failures you marked independent of the version occur at a rate of ` +
        `${controlIndependent.toFixed(4)} in ${JSON.stringify(resolved.control)} and ` +
        `${treatmentIndependent.toFixed(4)} in ${JSON.stringify(resolved.treatment)}, a gap of ` +
        `${independentGap.toFixed(4)} against a tolerance of ${resolved.independentDropoutTolerance}. ` +
        'A failure mode that truly has nothing to do with the version should strike both arms at ' +
        'about the same rate, so a gap this size says the classification is wrong and those rows ' +
        'are being discarded from the arm that produced them. Reclassify that outcome kind as ' +
        'attributable, or find out what the versions are doing differently first.',
    );
  }

  if (panel.summary.pairedItems < resolved.minPairedItems) {
    throw insufficientPanel(
      `Only ${panel.summary.pairedItems} items were attempted by both versions, against a required ` +
        `${resolved.minPairedItems}. ${panel.summary.controlOnlyItems} items were seen only by ` +
        `${JSON.stringify(resolved.control)} and ${panel.summary.treatmentOnlyItems} only by ` +
        `${JSON.stringify(resolved.treatment)}. Items only one version saw are not evidence about ` +
        'the other one, because they differ in difficulty and in who sent them, so they are ' +
        'excluded rather than averaged in. Widen the time range, or route the two versions over ' +
        'the same items.',
    );
  }

  if (panel.summary.subjects < resolved.minSubjects) {
    throw insufficientPanel(
      `The paired items come from ${panel.summary.subjects} accounts, against a required ` +
        `${resolved.minSubjects}. Accounts are the sampling unit here, so a verdict from fewer of ` +
        'them describes those particular customers rather than the change, however many rows they ' +
        'sent. Collect runs from more accounts before deciding.',
    );
  }

  const effect = estimateEffect(
    panel,
    resolved.scoreScale,
    resolved.weighting,
    resolved.bootstrap,
  );

  const reasons: VerdictReason[] = [];
  let verdict: VerdictOutcome;
  if (effect.interval.lower > 0) {
    verdict = 'treatment';
    reasons.push('treatment_better_under_every_imputation');
  } else if (effect.interval.upper < 0) {
    verdict = 'control';
    reasons.push('control_better_under_every_imputation');
  } else {
    verdict = 'inconclusive';
    if (effect.lower <= 0 && effect.upper >= 0) {
      reasons.push('dropout_bounds_span_zero');
    } else {
      reasons.push('sampling_interval_spans_zero');
    }
  }

  const controlMean = panel.summary.control.completeCaseMean;
  const treatmentMean = panel.summary.treatment.completeCaseMean;
  const improvement =
    controlMean === null || treatmentMean === null
      ? null
      : resolved.scoreScale.higherIsBetter
        ? treatmentMean - controlMean
        : controlMean - treatmentMean;

  const flags: VerdictFlag[] = [];
  if (improvement !== null) {
    if (
      (improvement > 0 && verdict !== 'treatment') ||
      (improvement < 0 && verdict !== 'control')
    ) {
      flags.push('complete_case_favours_a_loser');
    }
    const betterArm = improvement > 0 ? panel.summary.treatment : panel.summary.control;
    const otherArm = improvement > 0 ? panel.summary.control : panel.summary.treatment;
    if (improvement !== 0 && betterArm.coverage < otherArm.coverage) {
      flags.push('better_looking_arm_answered_fewer');
    }
  }
  if (attribution.summary.reattributedRows > 0) flags.push('rows_reattributed_by_request_time');
  if (attribution.summary.ambiguousRows > 0) flags.push('ambiguous_rows_excluded');
  if (panel.summary.largestSubjectShare > 0.5) flags.push('one_account_holds_most_items');

  return {
    verdict,
    reasons,
    flags,
    effect,
    completeCase: {
      improvement,
      control: panel.summary.control,
      treatment: panel.summary.treatment,
    },
    attribution: attribution.summary,
    panel: panel.summary,
  };
}

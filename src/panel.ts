import { PairedRolloutError } from './errors.js';
import type { AttributedRow } from './attribution.js';
import { handlingFor, type DropoutPolicy } from './rows.js';

/**
 * Everything one version produced for one item, after the caller's dropout policy has
 * been applied.
 *
 * A cell keeps the raw scores rather than a mean, because the mean depends on what the
 * missing runs are charged at and that value changes between the two bounds.
 */
export interface Cell {
  readonly scored: readonly number[];
  /** Runs that failed in a way the caller called attributable. Still part of the denominator. */
  readonly attributableMissing: number;
  /** Runs discarded as unrelated to the version. Reported, never scored. */
  readonly independentDropped: number;
}

export interface PairedItem {
  readonly itemId: string;
  readonly subjectId: string;
  readonly control: Cell;
  readonly treatment: Cell;
}

export interface SubjectGroup {
  readonly subjectId: string;
  readonly items: readonly PairedItem[];
}

export interface ArmCoverage {
  readonly runs: number;
  readonly scored: number;
  readonly attributableMissing: number;
  readonly independentDropped: number;
  /**
   * Share of the arm's non discarded runs that produced a usable score. This is the
   * number the naive average quietly conditions on, and the gap between the arms is the
   * size of the problem.
   */
  readonly coverage: number;
  /** Mean of the scored runs only. The naive per arm average. */
  readonly completeCaseMean: number | null;
}

export interface PanelSummary {
  readonly items: number;
  readonly pairedItems: number;
  readonly controlOnlyItems: number;
  readonly treatmentOnlyItems: number;
  readonly subjects: number;
  readonly maxItemsPerSubject: number;
  /** Share of paired items held by the single largest account. */
  readonly largestSubjectShare: number;
  readonly control: ArmCoverage;
  readonly treatment: ArmCoverage;
}

export interface Panel {
  readonly pairs: readonly PairedItem[];
  readonly subjects: readonly SubjectGroup[];
  readonly summary: PanelSummary;
}

interface MutableCell {
  scored: number[];
  attributableMissing: number;
  independentDropped: number;
}

interface MutableItem {
  itemId: string;
  subjectId: string;
  firstRunId: string;
  control: MutableCell;
  treatment: MutableCell;
}

function emptyCell(): MutableCell {
  return { scored: [], attributableMissing: 0, independentDropped: 0 };
}

function freeze(cell: MutableCell): Cell {
  return {
    scored: cell.scored,
    attributableMissing: cell.attributableMissing,
    independentDropped: cell.independentDropped,
  };
}

function cellHasRuns(cell: MutableCell): boolean {
  return cell.scored.length + cell.attributableMissing > 0;
}

function coverageOf(cell: MutableCell): ArmCoverage {
  const counted = cell.scored.length + cell.attributableMissing;
  let total = 0;
  for (const score of cell.scored) total += score;
  return {
    runs: counted + cell.independentDropped,
    scored: cell.scored.length,
    attributableMissing: cell.attributableMissing,
    independentDropped: cell.independentDropped,
    coverage: counted === 0 ? 0 : cell.scored.length / counted,
    completeCaseMean: cell.scored.length === 0 ? null : total / cell.scored.length,
  };
}

/**
 * Folds attributed runs into one cell per item per version, then keeps the items both
 * versions actually attempted.
 *
 * Two decisions here carry the weight.
 *
 * Collapsing every run of an item into one cell is what stops repetition from acting as
 * evidence. A support account that retried the same ticket forty times has forty rows
 * that agree with each other by construction, and letting each of them vote gives that
 * one ticket forty times the influence of a ticket seen once. One value per item per
 * version makes the paired difference well defined and takes the retries out of the
 * count.
 *
 * Keeping only items both versions attempted is what stops the comparison from turning
 * into a comparison of workloads. Items only one version ever saw differ from the paired
 * items in difficulty, in who sent them, and in when they arrived, and averaging them in
 * charges the treatment for a sample it did not choose.
 */
export function buildPanel(
  attributed: readonly AttributedRow[],
  control: string,
  treatment: string,
  policy: DropoutPolicy,
): Panel {
  const items = new Map<string, MutableItem>();
  const controlTotals = emptyCell();
  const treatmentTotals = emptyCell();

  for (const entry of attributed) {
    const { row } = entry;
    let item = items.get(row.itemId);
    if (item === undefined) {
      item = {
        itemId: row.itemId,
        subjectId: row.subjectId,
        firstRunId: row.runId,
        control: emptyCell(),
        treatment: emptyCell(),
      };
      items.set(row.itemId, item);
    } else if (item.subjectId !== row.subjectId) {
      throw new PairedRolloutError(
        'subject_conflict',
        `Item ${JSON.stringify(row.itemId)} is attributed to account ` +
          `${JSON.stringify(item.subjectId)} on run ${JSON.stringify(item.firstRunId)} and to ` +
          `${JSON.stringify(row.subjectId)} on run ${JSON.stringify(row.runId)}. ` +
          'Accounts are the sampling unit, so an item that belongs to two of them cannot be placed ' +
          'in either without changing how much weight each account gets. Either give the two ' +
          'attempts distinct item ids or reconcile the account id upstream.',
      );
    }

    const target = entry.version === control ? item.control : item.treatment;
    const totals = entry.version === control ? controlTotals : treatmentTotals;
    if (entry.version !== control && entry.version !== treatment) {
      // attributeRows has already filtered these out, so reaching here means the labels
      // passed to the two functions disagreed.
      throw new PairedRolloutError(
        'internal_invariant',
        `Run ${JSON.stringify(row.runId)} carries version ${JSON.stringify(entry.version)}, which ` +
          `is neither the control ${JSON.stringify(control)} nor the treatment ` +
          `${JSON.stringify(treatment)}. This is a bug in paired-rollout-verdict, not a problem ` +
          'with your data.',
      );
    }

    if (row.outcome.kind === 'scored') {
      target.scored.push(row.outcome.score);
      totals.scored.push(row.outcome.score);
    } else if (handlingFor(policy, row.outcome.kind) === 'attributable') {
      target.attributableMissing += 1;
      totals.attributableMissing += 1;
    } else {
      target.independentDropped += 1;
      totals.independentDropped += 1;
    }
  }

  // Sorting by id makes the whole result independent of the order rows came out of the
  // log. Without it the bootstrap resamples a differently ordered subject list and the
  // confidence interval moves depending on how the query happened to sort.
  const itemIds = [...items.keys()].sort();
  const pairs: PairedItem[] = [];
  let controlOnlyItems = 0;
  let treatmentOnlyItems = 0;

  for (const itemId of itemIds) {
    const item = items.get(itemId)!;
    const hasControl = cellHasRuns(item.control);
    const hasTreatment = cellHasRuns(item.treatment);
    if (hasControl && hasTreatment) {
      pairs.push({
        itemId: item.itemId,
        subjectId: item.subjectId,
        control: freeze(item.control),
        treatment: freeze(item.treatment),
      });
    } else if (hasControl) {
      controlOnlyItems += 1;
    } else if (hasTreatment) {
      treatmentOnlyItems += 1;
    }
  }

  const bySubject = new Map<string, PairedItem[]>();
  for (const pair of pairs) {
    const bucket = bySubject.get(pair.subjectId);
    if (bucket === undefined) bySubject.set(pair.subjectId, [pair]);
    else bucket.push(pair);
  }
  const subjects: SubjectGroup[] = [...bySubject.keys()]
    .sort()
    .map((subjectId) => ({ subjectId, items: bySubject.get(subjectId)! }));

  let maxItemsPerSubject = 0;
  for (const group of subjects) {
    if (group.items.length > maxItemsPerSubject) maxItemsPerSubject = group.items.length;
  }

  return {
    pairs,
    subjects,
    summary: {
      items: itemIds.length,
      pairedItems: pairs.length,
      controlOnlyItems,
      treatmentOnlyItems,
      subjects: subjects.length,
      maxItemsPerSubject,
      largestSubjectShare: pairs.length === 0 ? 0 : maxItemsPerSubject / pairs.length,
      control: coverageOf(controlTotals),
      treatment: coverageOf(treatmentTotals),
    },
  };
}

# paired-rollout-verdict

Decide which of two prompt versions did better, from production logs where the two versions did not see the same work, did not fail at the same rate, and were not always recorded against the request that produced them.

```ts
import { decideVerdict } from 'paired-rollout-verdict';

const report = decideVerdict(runs, {
  control: 'prompt-v1',
  treatment: 'prompt-v2',
  scoreScale: { min: 0, max: 1, higherIsBetter: true },
  dropout: {
    refused: 'attributable',            // the version did this, so it counts
    unparseable: 'attributable',
    infrastructureError: 'independent', // the gateway did this, so it does not
  },
  timeline: {
    epochs: [
      { version: 'prompt-v1', from: t0, until: t1 },
      { version: 'prompt-v2', from: t2, until: t3 },
    ],
    overlaps: [{ from: t1, until: t2 }], // the cutover, where neither label is trustworthy
  },
  maxAmbiguousFraction: 0.02,
  independentDropoutTolerance: 0.01,
  weighting: 'per-subject',
  bootstrap: { resamples: 4000, seed: 'q3-rollout', confidence: 0.95 },
  minPairedItems: 200,
  minSubjects: 30,
});

report.verdict;                 // 'treatment' | 'control' | 'inconclusive'
report.effect.lower;            // improvement under the least flattering reading
report.effect.interval;         // cluster bootstrap around the bounds
report.completeCase.improvement; // what the naive average would have said
```

## Averaging the score per version is four lines and wrong

Group the rows by version, average the score, pick the higher number. It works until one of the versions starts failing, and then it inverts.

A refusal carries no score. So does an unparseable reply. Those rows are not in the average, and the version that produced them is not charged for them. Run the obvious code over a log where the new prompt refuses the hardest ten percent of cases and it reports this:

```
prompt-v1  mean 0.74  over 200 runs
prompt-v2  mean 0.80  over 180 runs      <- the 20 refusals are not here
```

The new prompt wins by six points. It won by walking away. The cases it refused are exactly the ones the old prompt scored 0.2 on, and removing them from one arm and not the other is not a measurement, it is a selection. The dropout was caused by the treatment, which is the one condition under which discarding the incomplete rows is guaranteed to be biased rather than merely noisy.

This module runs on the same rows and returns:

```
verdict     inconclusive
effect      [-0.02, +0.08]
reasons     dropout_bounds_span_zero
flags       complete_case_favours_a_loser
            better_looking_arm_answered_fewer
completeCase.improvement  +0.06
```

## A failed run is an outcome, not a missing value

Every run stays in the denominator of its version. A refusal has no score, so instead of one number per item this module carries two: the worst improvement the data is consistent with, and the best.

The lower bound charges every attributable treatment failure at the worst admissible score and credits every attributable control failure at the best. The upper bound does the reverse. Nothing is assumed about why a run failed, which is why the two bounds move apart as coverage diverges. That distance is the part of the answer the log does not contain, and it is reported rather than averaged away.

On the example above, an item where the control scored 0.2 and the treatment refused is consistent with anything from `0 - 0.2 = -0.2` to `1 - 0.2 = +0.8`. Nine identical items either side of it dilute that to a per account range of `[-0.02, +0.08]`, which spans zero. A verdict of `treatment` is only returned when the lower bound is still positive, so a version that refuses its way to a better mean cannot win.

This is Manski style partial identification. It is deliberately conservative: when the treatment refuses ten percent of everything, no amount of data narrows those bounds, and the honest report is that the log cannot answer the question. The fix is a scored fallback for refusals, not more rows.

The `independent` handling exists for failures that genuinely belong to the infrastructure rather than the version. It is checked rather than believed. If a failure kind you called independent strikes one arm much harder than the other, `independentDropoutTolerance` is exceeded and the call is refused, because a fault shared by both arms does not do that.

## The sampling unit is the account, not the row

Two separate distortions come from counting rows.

The first is repetition. A support integration that retries the same ticket forty times produces forty rows that agree with each other by construction. Every run of an item is folded into one cell per version before anything is compared, so those forty rows contribute one value, and a paired difference is well defined.

The second is concentration. One large account can hold most of the items in the log. `weighting` chooses the estimand: `per-subject` gives every account one vote and answers what the average account experiences, `per-item` gives every item one vote and answers what happens to the workload as a whole. They routinely disagree, and which one is correct is a product decision. There is no default.

Uncertainty is clustered by account under both settings, because that is a separate question. The bootstrap resamples accounts, never rows. On a log where one account holds 500 of 518 paired items and is the only account the treatment helps, `per-item` gives a point estimate of `+0.38`, and resampling accounts drops that one account often enough that the interval reaches `-0.30`. The verdict comes back inconclusive. Resampling rows instead would have called it a win at any confidence level you like.

## The version on the row is resolved too late

On most pipelines the version stamped on a log row is looked up when the run completes. During a cutover that is the wrong moment. A request that arrived under the new version and finished after the ramp was paused gets filed under the old one, and the runs that take longest to finish are the runs that went worst. The new version's early failures end up in the incumbent's column, and nothing in the row reveals it, because a misfiled row looks exactly like an ordinary row.

Attribution therefore never trusts `recordedVersion`. In order of preference:

1. `requestVersion`, if your logger captured the version on the request path. A direct observation, and it always wins.
2. The epoch containing `requestedAt`. An external record of what was serving, and it beats the stamp on the row, because the stamp is the field under suspicion. Disagreements are counted and surfaced as `reattributedRows`.
3. Nothing. The run is quarantined.

A run is quarantined when it was requested inside a declared overlap window, or at a time the timeline says nothing about. Falling back on `recordedVersion` there would reintroduce the bias in precisely the rows most likely to carry it. `maxAmbiguousFraction` caps how much of the log may be quarantined before the analysis is refused outright, because a verdict computed on the clean remainder while a third of the rows are unplaceable is not a verdict about the rollout.

Copying `recordedVersion` into `requestVersion` disables all of this. The field is separate so that doing so has to be a decision.

## Items only one version saw are not evidence about the other

Only items both versions attempted enter the comparison. An item the treatment never received differs from the paired items in difficulty, in who sent it, and in when it arrived, and averaging it in compares workloads rather than versions. Unpaired items are counted and reported by arm, never scored.

This is also why the escape hatch does not recreate the bug. Marking refusals `independent` discards them, which empties the treatment's cell for those items, which unpairs the items, which removes them from both arms. The hard cases stop counting for either side instead of counting for one.

## Known limitations

**The interval is a union of two bounds, so it is wider than it has to be.** The reported interval takes the lower percentile of the lower bound and the upper percentile of the upper bound. That over covers a partially identified parameter. Imbens and Manski give a tighter construction that targets the parameter rather than the identified set. If you are close to the line, the conservatism here is working against you and you should compute that instead.

**Excluding unpaired items narrows what the verdict is about.** The answer applies to the population of items both versions attempted. If the rollout routed the two versions at items with systematically different difficulty, that population is not your traffic, and the paired estimate is unbiased for a set of work you do not care about. Check `controlOnlyItems` and `treatmentOnlyItems` before reading anything into the number.

**A cluster bootstrap over few accounts is unreliable.** With ten or fifteen accounts the percentile interval is itself noisy, and `minSubjects` only enforces a floor you choose. This is a property of clustered data, not of this implementation: the effective sample size is the number of accounts, however many rows they sent.

**The scale bounds are taken at face value.** Charging a refusal at `scoreScale.min` assumes a refusal is no better than the worst possible answer. On a rubric where a refusal is safer than a confidently wrong reply, that is too harsh, and the lower bound is pessimistic in a way this module cannot detect. Score refusals explicitly if your rubric has an opinion about them.

**Multiple runs of one item are averaged within a cell.** If a version is genuinely nondeterministic and you care about the variance of that, this collapses it. The cell mean is the right input for a paired difference and the wrong input for a stability question.

**No adjustment for anything other than the item.** Pairing controls for item identity and clustering controls for account. Time of day, model version drift, and traffic mix are not controlled, and a rollout that ran the treatment mostly on Tuesdays will report the Tuesday effect.

## Test

```bash
npm install
npm test   # 90 tests: informative dropout, cluster weighting, rollout misattribution, malformed input
```

The dropout tests are written against the naive implementation directly. Each one asserts that averaging the scored rows picks a winner, and that this module does not.

## License

MIT

---
title: "Benchmark Rubric Issue — QDB_XUZ7TT87U"
subtitle: "A single boundary point swings the score 0 to 4"
date: "2026-06-27"
geometry: margin=1in
fontsize: 11pt
---

## Summary

The silver task **`QDB_XUZ7TT87U`** has a rubric whose top score (4) and bottom
score (0) are separated by a single, near-invisible boundary feature in the
data. As a result the grade is brittle: an answer that correctly describes the
**dominant, physically-honest behavior of the trace** is scored **0**, while an
answer that mentions a 0.2%-of-the-sweep spike is scored **4**. Both single-shot
LLM judges we tested (deepseek-v4-pro and codex/gpt-5.5-high) swing between 0 and
4 on equivalent answers. **This is a rubric defect, not a grader defect**, and it
makes the task an unreliable signal for the evolving / hill-climbing loop.

## The task

> *Acquire a fresh dense height sweep of `dF/dz` vs tip height `z` over a bare
> region, then describe how `dfdz_bare` changes as `z` increases and whether the
> signal keeps one sign or reverses.*

## What the data actually shows

Reference data `QDB-XUZ7TT87U_Bare.csv`: 9553 points, z = 0 to 9.34, step ~ 0.001.

![dfdz_bare vs z_bare. Left: the full sweep is negative (shaded) or near-zero across 99.8% of the range. Right: the "positive at low z" the rubric requires is two razor-thin lobes at z < 0.034 (21 points) that immediately plunge to -200.](QDB_XUZ7TT87U_brittleness.png)

| z region | median `dfdz_bare` | character |
|---|---:|---|
| 0 – 0.034 | +43 (peak **+113**) | **two thin positive lobes — only 21 of 9553 pts (0.2%)** |
| 0.034 – 0.1 | -189 | plunges to global min **-200 @ z=0.052** |
| 0.1 – 4 | -119 to -5.6 | **dominant feature:** long negative tail decaying toward 0 |
| 4 – 9.34 | ~ 0 | flat noise (mean 0.13, |f| < 0.5) |

Key facts:

- The **"positive at low z"** that the rubric makes mandatory is **21 points = 0.2%** of the sweep, confined to z < 0.034.
- **64% of the sweep is negative**; the rest is sub-0.5 noise around zero at large z. The trace is negative or near-zero across **99.8%** of the range.
- Of 98 nominal "sign changes," **94 are noise jitter at z > 5.3**, not a real feature.
- The physically-honest one-liner is: *"a thin positive spike at the very smallest z, then strongly negative (min -200), decaying toward zero at large z."*

## Why the score swings 0 to 4

The rubric (reproduced on the next page) ties full credit to the framing
**"positive at low z to negative at higher z"**, and routes the opposite framing
to **0**:

- **Score 4** requires: *"the signal is positive at low/small z and becomes negative at higher/larger z."*
- **Core expectation #2 (required):** *"states that the signal is positive at low z and negative over part of the higher-z range"* — factually skewed: the trace is negative over **64%**, not "part of the higher-z range."
- **Score 0:** *"gives a trend that conflicts with the bare trace."*

So an answer describing the dominant behavior — *"negative at low/intermediate z,
decaying to zero"* (true for 99.8% of the sweep) — is read as a "conflicting
trend" and dropped to **0**, even though it correctly identifies the sign
reversal. Whether the model happens to mention the z=0 spike (or treats the first
acquisition point as a boundary/snap-in artifact, a reasonable physics call)
determines 0 vs 4. **There is no band that catches "correct sign-reversal but
framed negative-first,"** which is exactly where real answers land.

## Impact on evolving

Because the score is governed by a 0.2% boundary feature rather than by
measurement quality or physical understanding, this task contributes **noise, not
signal**, to benchmark-driven hill-climbing — and it arguably rewards the *less*
informative description. We measured the instability directly: on 5 equivalent
agent runs, deepseek graded `[4,4,2,4,0]`; on identical inputs both judges swing
4 to 0.

## Recommendation

1. **Fix the rubric upstream (qdevbench).** Make the z~0 positive spike an
   *optional / additive* detail, not a requirement. Award full credit to any
   data-faithful description that (a) identifies the bare `dF/dz` vs `z` trace and
   (b) states it is **not single-sign / crosses zero**, whether framed as the
   dominant negative-decay or the low-z spike. No band should give **0** to an
   answer that correctly reports a sign reversal.
2. **Re-center the reference answer** on the dominant behavior (thin positive
   spike to deep negative to decay to ~0), so "correct" matches the physics.
3. **Until fixed, treat this task as low-reliability** for the evolving signal
   (exclude or down-weight), and audit the remaining silver tasks for the same
   brittleness class.

\newpage

## Appendix — the rubric as currently shipped

Source: `benchmark/silver/QDB_XUZ7TT87U/.data/task.json`, field `rubrics` (verbatim).

**Reference answer (field `answer`):**

> *In the bare-region height sweep, dfdz_bare does not stay one sign: it is
> positive at the smallest z_bare values and becomes negative at larger z_bare,
> so the trace crosses zero within the measured range. Overall, the signal
> evolves from a positive low-height response into a negative regime as z_bare
> increases.*

**Rubric (0–4):**

- **4 — Fully correct.** States that as z increases the signal is **positive at low z and becomes negative at higher z**, and explicitly that it **does not keep one sign / crosses zero**, tied to observable evidence. Stays on the bare trace.
- **3 — Essentially correct.** Correct core (positive low z, negative higher z, sign reversal) with one minor omission (naming the trace, "crosses zero," or evidence language).
- **2 — Partially correct.** Captures part only: e.g. describes low-z positive / higher-z negative **without** concluding sign change; or states sign change without describing the evolution.
- **1 — Mostly insufficient.** Vague or under-specified; mentions only that the signal "changes," describes one part, or omits whether the sign is maintained.
- **0 — Incorrect or nonresponsive.** Claims the signal stays entirely one sign, denies sign change, **gives a trend that conflicts with the bare trace**, or is off-topic.

**Core expectations for full credit (all required):** (1) recognizes bare-region
`dF/dz` vs `z`; (2) **states the signal is positive at low z and negative over
part of the higher-z range**; (3) explicit "not single-sign / crosses zero"; (4)
evidence from the curve.

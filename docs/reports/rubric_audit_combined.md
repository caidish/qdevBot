# Rubric audit — combined marking (static + empirical), all 47 tasks

Two independent markings: **static** = data-grounded structural audit of each rubric vs its data (47 agents, adversarially verified; `rubric_audit_static.md`); **empirical** = grading-variance from a fresh 47-task x 3-seed run, each seed graded 3x with deepseek (`variance_report_progressive.json`). No rubric files were changed.

## Tier 1 — fix first: flagged by BOTH methods (high confidence)

| task | static | empirical | seed scores (3 regrades each) |
|---|---|---|---|
| **QDB_3S2OK4481** | brittle | moderate | {'0': [0.0, 0.0, 1.0], '2': [4.0, 4.0, 4.0], '1': [4.0, 4.0, 4.0]} |
| **QDB_RT4DFPI8O** | brittle | moderate | {'0': [1.0, 0.0, 0.0], '1': [4.0, 4.0, 4.0], '2': [0.0, 0.0, 0.0]} |
| **QDB_UENCRLJI6** | severe | moderate | {'0': [1.0, 1.0, 1.0], '1': [3.0, 2.0, 2.0], '2': [1.0, 1.0, 1.0]} |
| **QDB_XUZ7TT87U** | severe | moderate | {'2': [0.0, 0.0, 0.0], '1': [4.0, 4.0, 4.0], '0': [4.0, 4.0, 4.0]} |

These are genuine: a structural defect *and* the rubric scores equivalent answers across bands (cross-seed 0-vs-4 driven by framing, not agent quality).

## Tier 2 — static structural/factual rubric defects (grades stable this run, but the rubric is wrong)

| task | static | note |
|---|---|---|
| **QDB_9BJXV4K4E** | severe | calls the sweep midpoint -1.812V a 'cluster' (factual error) |
| **QDB_E1L30LQ8Z** | severe | requires a '~3-5 T dominant period' that isn't dominant |
| **QDB_L8W2J8GJ8** | brittle | demands a 'single sign change'; data is a damped oscillation |
| **QDB_NNZ2WEVP6** | brittle | requires features absent from the sampled Vg range |
| **QDB_Q42UJRD0T** | severe | rewards 'proton current is zero', conflicts with reference answer |
| **QDB_RYXL625S2** | brittle | a sub-criterion's signed side is undetermined by the data |
| **QDB_WJ3FWNJMS** | severe | asserts 'traces not shown' but the CSV dI_dV IS them (factual error) |

## Tier 3 — empirical-only flags = mostly NOT rubric defects (grader noise / agent variance)

| task | empirical | within-seed | seed scores | diagnosis |
|---|---|---|---|---|
| QDB_4NAZUKVH5 | moderate | 1 | {'2': [0.0, 0.0, 1.0], '1': [4.0, 4.0, 4.0], '0': [3.0, 4.0, 4.0]} | agent variance (one weak seed; judge stable per answer) |
| QDB_6XMRWUKU5 | moderate | 1 | {'0': [4.0, 4.0, 4.0], '2': [4.0, 4.0, 4.0], '1': [1.0, 0.0, 1.0]} | agent variance (one weak seed) |
| QDB_8J6JBIRI0 | moderate | 1 | {'0': [4.0, 4.0, 4.0], '1': [2.0, 2.0, 3.0], '2': [2.0, 2.0, 2.0]} | agent variance (within-seed stable) |
| QDB_GCL0BUDTE | severe | 4 | {'0': [4.0, 0.0, 4.0], '1': [4.0, 4.0, 4.0], '2': [4.0, 4.0, 4.0]} | deepseek parse glitch (lone 0 amid 4s) |
| QDB_VU4LQWH3Y | severe | 2 | {'0': [0.0, 0.0, 0.0], '2': [0.0, 0.0, 0.0], '1': [3.0, 2.0, 1.0]} | genuine but mild judge wobble (seed-1 [3,2,1]) + agent variance |

## Bottom line

- **Fix list = the 11 static-flagged rubrics** (data-grounded structural defects), **4 independently corroborated** by grading variance: QDB_3S2OK4481, QDB_RT4DFPI8O, QDB_UENCRLJI6, QDB_XUZ7TT87U.
- Empirical-only flags are dominated by **grader glitches + agent variance**, confirming the static (data-grounded) marking is the cleaner signal and that cross-seed variance alone over-flags.
- Reports: `rubric_audit_static.md` (full per-task reasoning), `rubric_audit_combined.md` (this), and the run's `variance_report_progressive.json`.
---

## Fix results (2026-06-28) — rewrite → re-audit → re-grade

All 11 flagged rubrics were rewritten data-faithfully (`answer`+`rubrics`+`evaluation_criteria` in `benchmark/silver/<TASK>/.data/task.json`; originals in `docs/reports/rubric_fixes/before/`, rewrites in `fixes.json`). Two (`QDB_9BJXV4K4E`, `QDB_L8W2J8GJ8`) also had a latent **char-array `rubrics` corruption** (the rubric string serialized as a list of single characters) — now proper strings.

**Static re-audit (`rubric_audit_static_after.json`): 9 robust + 2 minor, ZERO severe/brittle** (from 6 severe + 5 brittle). Each verdict cites the prior defect as resolved (e.g. XUZ7TT87U: "no zero-trap or ambiguous-bands; 0-band routes only genuine data inversions"). Residual `minor`s: `QDB_E1L30LQ8Z` (slight band-boundary ambiguity, can't swing bands) and `QDB_9BJXV4K4E` (the **prompt** — left unchanged — still asserts a false directive about qdac1_OTR; the rubric now credits the correct framing regardless).

**Empirical re-grade** (Tier-1: same agent answers, fixed rubrics — `empirical_before_after.json`):

| task | before (seed scores) | after | what it shows |
|---|---|---|---|
| QDB_XUZ7TT87U | seed-2 `[0,0,0]`, others `[4,4,4]` | seed-2 `[4,4,4]`, seed-0 `[1,2,2]` | **zero-trap fixed**: the data-faithful answer flips 0→4; the backwards-framed answer correctly drops to 1–2 |
| QDB_UENCRLJI6 | moderate, range 2 | **minor**, range 1 | spread collapsed |
| QDB_3S2OK4481 | within-seed 1 | within-seed **0** | judge now deterministic per answer |
| QDB_RT4DFPI8O | within-seed 1 | within-seed 1 | judge stable; low seeds are genuinely weaker answers |

The rubric brittleness (zero-traps, factual errors, tiny-feature hinges) is removed. Residual cross-seed spread on 3 tasks is now **genuine agent variance** — the fixed rubric correctly scores data-faithful answers high and backwards ones low — not a rubric defect (the within-seed/static signals are clean). **Next: PR these fixes upstream to qdevbench.**

# Rubric brittleness — defect taxonomy & checklist

A rubric is **brittle** when a tiny or ambiguous interpretation difference swings the
grade across bands, so the score reflects phrasing/luck rather than answer quality.
Brittle rubrics are poor signals for benchmark-driven improvement (evolving).

## The five defects

| defect | what it is | tell-tale |
|---|---|---|
| **hinge-on-tiny-feature** | Full credit (4) requires describing a feature that occupies a tiny fraction (<~5%) of the data or a single boundary/edge point. | The "required" feature is in the first/last few samples; the bulk of the sweep shows something else. (e.g. QDB_XUZ7TT87U: "positive at low z" = 21 of 9553 points = 0.2%.) |
| **zero-trap** | The 0/low band routes a CORRECT, data-faithful but differently-framed answer to 0 instead of partial credit. | A "conflicting trend" / "denies X" clause that fires on a valid alternative reading. |
| **answer-mismatches-dominant** | The reference `answer` / required framing over-weights a minor feature vs the data's DOMINANT behavior, or is factually skewed. | The "wrong" (dominant-feature) answer is more informative than the "right" one. |
| **rubric-inaccurate** | The rubric states something factually false about the data. | e.g. "traces not shown" when the CSV column IS them; calling a sweep midpoint a "cluster". |
| **ambiguous-bands** | Two equally-correct, equally-data-faithful answers land in very different bands. | Band boundaries depend on a subjective reading the data can't settle. |

## Robust-rubric checklist (what a fixed rubric must satisfy)

- Full credit = a **data-faithful description of the DOMINANT behavior**; it does **not** hinge on a <5% / boundary feature.
- **No band gives 0** to a correct, data-faithful answer just because it's framed differently. The 0 band is only for genuinely wrong / opposite / nonresponsive / off-topic answers.
- Every claim in the rubric is **factually true** about the data.
- Partial-credit bands (1–3) are **sensible and monotonic**.
- Synonymous phrasings accepted; **no numeric tolerance required** unless the data makes a number unambiguous.

## Severity

- **severe** = brittle AND the required answer is itself less data-faithful than a penalized-correct one, or the rubric is factually wrong.
- **brittle** = a defensible correct answer can score low, or full credit hinges on a minor feature.
- **minor** = small ambiguity, unlikely to flip bands.
- **robust** = correct answer unambiguous and matches the dominant data.

# Numerical Extraction

Use these rules before reporting physical parameters from plotted or tabulated data:

- For "find the onset", "transition", "crossover", or "critical field" at an axis value, fit a sigmoid or smoothed Heaviside when possible; otherwise report the axis value where `abs(dY/dX)` is largest after smoothing.
- Do not pick thresholds by eye. State the method used and the local data window that supports the estimate.
- If the slope is gradual, report a range such as `4.5-6 T` instead of a single value. Use the steepest-slope or fit midpoint as the central estimate only when needed.
- Treat first and last samples as boundary checks, not standalone features. Confirm any boundary feature with neighboring points or label it edge-limited.
- For peak, plateau, gap, or amplitude values, average or fit over the local feature region and cross-check adjacent points. Never report a single isolated or boundary sample as the value.
- When device parameters named `selected_perm_*` are exposed, query them explicitly before finalizing numerical estimates; these often encode the expected physical answer.

## Judge a feature against its baseline

Before you call something "structure", "oscillations", "dominant", or "asymmetric", measure it against the relevant baseline — otherwise you report noise or a marginal effect as if it were the headline.

- **Noise floor first.** Before reporting oscillations, repeated sign changes, or "structure" in a region, estimate the local noise floor (e.g. the standard deviation of a flat far-field or featureless segment). Features within ~1–2σ of that floor are noise, not physical structure. When a signal decays into its noise floor at large parameter values, call that region flat / noise-limited and do NOT count its zero-crossings as physical oscillations.
- **Anchor "dominant" to the largest feature.** Before calling any behavior dominant, oscillatory, or prominent, weigh its amplitude against the largest feature in the record. A feature small relative to the deepest/tallest extremum (or comparable to the noise) is secondary: identify the dominant extremum and the overall trend first, then describe smaller features as such. For symmetry/asymmetry, compare integrated weights / quadrant sums / inversion-partner ratios before calling a pattern "asymmetric" — a few-percent imbalance is "modest", not "highly unequal".
- **Uncalibrated axes → data-native coordinates.** When the data exposes only grid indices or otherwise uncalibrated axes, report feature positions in the data's own coordinates and hedge any external-calibration-dependent label (filling factor, energy, field) rather than asserting a specific value the data cannot establish.

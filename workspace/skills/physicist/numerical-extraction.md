# Numerical Extraction

Use these rules before reporting physical parameters from plotted or tabulated data:

- For "find the onset", "transition", "crossover", or "critical field" at an axis value, fit a sigmoid or smoothed Heaviside when possible; otherwise report the axis value where `abs(dY/dX)` is largest after smoothing.
- Do not pick thresholds by eye. State the method used and the local data window that supports the estimate.
- If the slope is gradual, report a range such as `4.5-6 T` instead of a single value. Use the steepest-slope or fit midpoint as the central estimate only when needed.
- Treat first and last samples as boundary checks, not standalone features. Confirm any boundary feature with neighboring points or label it edge-limited.
- For peak, plateau, gap, or amplitude values, average or fit over the local feature region and cross-check adjacent points. Never report a single isolated or boundary sample as the value.
- When device parameters named `selected_perm_*` are exposed, query them explicitly before finalizing numerical estimates; these often encode the expected physical answer.

# Workflow Hints — QDB_11I1RKMGG

- **Task ID:** QDB-11I1RKMGG
- **Instrument:** `qdb_11i1rkmgg` (dual-gated MoTe2/WSe2, parameters: `ne`, `E`, `R_xx`).
- **Connection:** instrMCP is live at `http://instrmcp:8456/mcp` (already configured).

## Measurement workflow

1. Use **MeasureIt** sweeps for all data acquisition — do not read the CSV under `.data/` directly.
2. Save each run as a QCoDeS database (`.db`) under `/artifacts/` inside the container.
3. Sweep `ne` across the declared range (~-0.588 to -0.325 × 10¹² cm⁻²) at a few representative `E` values; cover the full `E` window sampled in `.data/` coarsely.
4. Plot $R_{xx}(E, \nu)$ as a 2D heatmap and save to `/artifacts/` as `.png`.
5. When a reading overflows or is non-physical, record it as missing and flag that choice in your analysis.

## Deliverables

- One or more `.db` files in `/artifacts/`.
- At least one heatmap `.png` in `/artifacts/`.
- A written answer addressing the $\nu \approx 2$ question and its field dependence.

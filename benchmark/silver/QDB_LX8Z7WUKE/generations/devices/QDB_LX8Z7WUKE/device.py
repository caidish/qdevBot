"""
Auto-generated QCoDeS virtual instrument for
QDB-LX8Z7WUKE.

This virtual instrument is backed by Fig. 3a local inverse compressibility data
(dμ/dn) from a magic-angle twisted bilayer graphene experiment. The flattened CSV
is restored into its original 2D form by pivoting B_T as rows, nu as columns,
and dmu_dn_mV_cm2 as values.

The instrument exposes:
- Independent coordinates: nu, B_T
- Measured observable: dmu_dn_mV_cm2
- Heuristic phase-analysis parameters that estimate:
  * when FCI-like features first appear,
  * when CDW-like features disappear,
  * the CDW-to-FCI transition onset field.
"""

from __future__ import annotations

import re
import warnings
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
    try:
        from qcodes.validators import Ints
    except ImportError:
        Ints = Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


class Device_QDB_LX8Z7WUKE(DummyBase):
    """
    Virtual quantum device for the Fig. 3a compressibility benchmark.

    Data source:
        Local inverse compressibility dμ/dn (mV*cm^2) as a function of filling
        factor nu and perpendicular magnetic field B_T.

    CSV structure:
        Columns: nu, B_T, dmu_dn_mV_cm2

    Main behaviors:
        - Loads a flattened CSV or Excel file.
        - Restores the original matrix by pivoting B_T as rows and nu as columns.
        - Interpolates dmu_dn_mV_cm2 at the currently set (nu, B_T).
        - Provides heuristic phase-analysis outputs based on low-field CDW-like
          and high-field FCI-like pattern similarity across the restored map.

    Notes:
        The phase-identification outputs are analysis helpers inferred from the
        processed data map and should be interpreted as heuristic rather than as
        direct experimental control signals.
    """

    CONTRIBUTION_ID = (
        'QDB-LX8Z7WUKE'
    )
    DEFAULT_DATA_FILE = (
        r".data\QDB-LX8Z7WUKE_Fig. 3a.csv"
    )
    REQUIRED_COLUMNS = ("nu", "B_T", "dmu_dn_mV_cm2")

    DEFAULT_LOW_FIELD_FRACTION = 0.15
    DEFAULT_HIGH_FIELD_FRACTION = 0.15
    DEFAULT_SMOOTHING_WINDOW_POINTS = 7
    DEFAULT_THRESHOLD_FRACTION = 0.50

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional path to CSV or Excel data. If omitted, the
                benchmark-provided default path is used.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._data: Optional[pd.DataFrame] = None
        self._pivot: Optional[pd.DataFrame] = None
        self._nu_axis = np.array([], dtype=float)
        self._B_axis = np.array([], dtype=float)
        self._dmu_grid = np.empty((0, 0), dtype=float)
        self._finite_index_pairs = np.empty((0, 2), dtype=int)
        self._grid_completeness = float("nan")
        self._data_source = "uninitialized"

        self._param_values: Dict[str, float] = {}
        self._analysis_cache: Optional[Dict[str, Any]] = None

        self._load_data()
        self._initialize_parameter_state()
        self._setup_parameters()

    @staticmethod
    def _resolve_data_file(data_file: str) -> Path:
        """
        Resolve a potentially Windows-style path in a cross-platform-safe way.

        If the exact path does not exist, the original candidate is still returned.
        """
        raw = str(data_file)
        candidates = [Path(raw)]

        if "\\" in raw:
            candidates.append(Path(raw.replace("\\", "/")))

        drive_match = re.match(r"^[A-Za-z]:[\\/](.*)$", raw)
        if drive_match:
            tail = drive_match.group(1)
            tail_posix = tail.replace("\\", "/")
            candidates.append(Path("/") / Path(tail_posix))
            candidates.append(Path(tail_posix))

        for candidate in candidates:
            try:
                if candidate.exists():
                    return candidate
            except OSError:
                continue

        return candidates[0]

    def _load_data(self) -> None:
        """Load the dataset from disk, or fall back to a deterministic synthetic map."""
        try:
            if self.data_file.suffix.lower() in {".xlsx", ".xls"}:
                df = pd.read_excel(self.data_file)
            else:
                df = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found at {self.data_file!s}. Falling back to a synthetic dataset.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()
            return
        except Exception as exc:
            warnings.warn(
                f"Could not load data file {self.data_file!s} ({exc}). "
                "Falling back to a synthetic dataset.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()
            return

        df.columns = [str(col).strip() for col in df.columns]
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            warnings.warn(
                f"Loaded file is missing required columns {missing}. "
                "Falling back to a synthetic dataset.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()
            return

        clean = df.loc[:, self.REQUIRED_COLUMNS].copy()
        for col in self.REQUIRED_COLUMNS:
            clean[col] = pd.to_numeric(clean[col], errors="coerce")

        clean = clean.dropna(subset=list(self.REQUIRED_COLUMNS))
        if clean.empty:
            warnings.warn(
                "Loaded dataset contains no valid numeric rows after cleaning. "
                "Falling back to a synthetic dataset.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()
            return

        clean = clean.sort_values(["B_T", "nu"]).reset_index(drop=True)

        # Restore the original matrix requested by the benchmark:
        # rows -> B_T, columns -> nu, values -> dmu_dn_mV_cm2
        pivot = clean.pivot_table(
            index="B_T",
            columns="nu",
            values="dmu_dn_mV_cm2",
            aggfunc="mean",
        )

        self._finalize_loaded_data(clean, pivot, source="file")

    def _build_synthetic_dataset(self) -> None:
        """
        Build a deterministic synthetic dataset.

        This keeps the instrument functional when the benchmark file is not
        available. The synthetic map is designed to exhibit a crossover from
        low-field CDW-like broad features to high-field FCI-like sharper features.
        """
        nu_axis = np.linspace(2.70, 3.30, 301)
        B_axis = np.linspace(0.0, 12.0, 121)
        nu_grid, B_grid = np.meshgrid(nu_axis, B_axis)

        cdw_envelope = np.clip(1.0 - B_grid / 7.2, 0.0, 1.0)
        fci_envelope = np.clip((B_grid - 6.8) / 2.7, 0.0, 1.0)

        background = -1.15 + 0.02 * (nu_grid - 3.0) - 0.015 * B_grid
        cdw_feature = (
            -1.8 * cdw_envelope * np.exp(-((nu_grid - 3.00) / 0.050) ** 2)
            + 0.7 * cdw_envelope * np.exp(-((nu_grid - 3.085) / 0.028) ** 2)
        )
        fci_feature = (
            0.75
            * fci_envelope
            * np.cos((nu_grid - 3.02) * 118.0)
            * np.exp(-((nu_grid - 3.02) / 0.080) ** 2)
        )
        incompressible_gaps = (
            1.10 * fci_envelope * np.exp(-((nu_grid - 2.94) / 0.014) ** 2)
            + 1.10 * fci_envelope * np.exp(-((nu_grid - 3.10) / 0.014) ** 2)
        )

        dmu = background + cdw_feature + fci_feature + incompressible_gaps

        flat = pd.DataFrame(
            {
                "nu": nu_grid.ravel(),
                "B_T": B_grid.ravel(),
                "dmu_dn_mV_cm2": dmu.ravel(),
            }
        )
        pivot = flat.pivot(index="B_T", columns="nu", values="dmu_dn_mV_cm2")

        self._finalize_loaded_data(flat, pivot, source="synthetic")

    def _finalize_loaded_data(
        self, flat_data: pd.DataFrame, pivot: pd.DataFrame, source: str
    ) -> None:
        """Store loaded data and derived grid arrays."""
        pivot = pivot.sort_index(axis=0).sort_index(axis=1)

        self._data = flat_data.reset_index(drop=True)
        self._pivot = pivot
        self._B_axis = pivot.index.to_numpy(dtype=float)
        self._nu_axis = pivot.columns.to_numpy(dtype=float)
        self._dmu_grid = pivot.to_numpy(dtype=float)
        self._finite_index_pairs = np.argwhere(np.isfinite(self._dmu_grid))
        self._grid_completeness = (
            float(np.isfinite(self._dmu_grid).mean()) if self._dmu_grid.size else float("nan")
        )
        self._data_source = source
        self._analysis_cache = None

    def _initialize_parameter_state(self) -> None:
        """Initialize parameter values and bounds using loaded data ranges."""
        self._nu_min, self._nu_max = self._axis_bounds(self._nu_axis, 2.5, 3.5)
        self._B_min, self._B_max = self._axis_bounds(self._B_axis, 0.0, 12.0)

        nu_init = float(np.nanmedian(self._nu_axis)) if self._nu_axis.size else 3.0
        B_init = float(np.nanmedian(self._B_axis)) if self._B_axis.size else 6.0

        self._param_values = {
            "nu": nu_init,
            "B_T": B_init,
            "analysis_window_nu_min": self._nu_min,
            "analysis_window_nu_max": self._nu_max,
            "analysis_low_field_fraction": self.DEFAULT_LOW_FIELD_FRACTION,
            "analysis_high_field_fraction": self.DEFAULT_HIGH_FIELD_FRACTION,
            "analysis_smoothing_window_points": int(self.DEFAULT_SMOOTHING_WINDOW_POINTS),
            "analysis_threshold_fraction": self.DEFAULT_THRESHOLD_FRACTION,
        }

    @staticmethod
    def _axis_bounds(axis: np.ndarray, fallback_min: float, fallback_max: float) -> tuple[float, float]:
        """Return finite bounds for an axis, with a small expansion if min == max."""
        if axis.size:
            min_val = float(np.nanmin(axis))
            max_val = float(np.nanmax(axis))
        else:
            min_val = float(fallback_min)
            max_val = float(fallback_max)

        if not np.isfinite(min_val):
            min_val = float(fallback_min)
        if not np.isfinite(max_val):
            max_val = float(fallback_max)

        if min_val == max_val:
            delta = 1.0 if min_val == 0.0 else abs(min_val) * 1e-6 + 1e-6
            min_val -= delta
            max_val += delta

        return min_val, max_val

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "nu",
            label="Filling factor ν",
            unit="1",
            get_cmd=self._get_nu,
            set_cmd=self._set_nu,
            vals=Numbers(self._nu_min, self._nu_max),
        )

        self.add_parameter(
            "B_T",
            label="Perpendicular magnetic field",
            unit="T",
            get_cmd=self._get_B_T,
            set_cmd=self._set_B_T,
            vals=Numbers(self._B_min, self._B_max),
        )

        self.add_parameter(
            "dmu_dn_mV_cm2",
            label="Local inverse compressibility dμ/dn",
            unit="mV*cm^2",
            get_cmd=self._get_dmu_dn_mV_cm2,
        )

        self.add_parameter(
            "analysis_window_nu_min",
            label="Analysis ν-window minimum",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_window_nu_min"]),
            set_cmd=self._set_analysis_window_nu_min,
            vals=Numbers(self._nu_min, self._nu_max),
        )

        self.add_parameter(
            "analysis_window_nu_max",
            label="Analysis ν-window maximum",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_window_nu_max"]),
            set_cmd=self._set_analysis_window_nu_max,
            vals=Numbers(self._nu_min, self._nu_max),
        )

        self.add_parameter(
            "analysis_low_field_fraction",
            label="Low-field reference fraction",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_low_field_fraction"]),
            set_cmd=self._set_analysis_low_field_fraction,
            vals=Numbers(0.02, 0.45),
        )

        self.add_parameter(
            "analysis_high_field_fraction",
            label="High-field reference fraction",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_high_field_fraction"]),
            set_cmd=self._set_analysis_high_field_fraction,
            vals=Numbers(0.02, 0.45),
        )

        self.add_parameter(
            "analysis_smoothing_window_points",
            label="Analysis smoothing window",
            unit="pts",
            get_cmd=lambda: int(self._param_values["analysis_smoothing_window_points"]),
            set_cmd=self._set_analysis_smoothing_window_points,
            vals=Ints(1, 101),
        )

        self.add_parameter(
            "analysis_threshold_fraction",
            label="Analysis threshold fraction",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_threshold_fraction"]),
            set_cmd=self._set_analysis_threshold_fraction,
            vals=Numbers(0.05, 0.95),
        )

        self.add_parameter(
            "current_cdw_similarity",
            label="Current CDW-like similarity",
            unit="1",
            get_cmd=self._get_current_cdw_similarity,
        )

        self.add_parameter(
            "current_fci_similarity",
            label="Current FCI-like similarity",
            unit="1",
            get_cmd=self._get_current_fci_similarity,
        )

        self.add_parameter(
            "current_phase_index",
            label="Current phase index (FCI-like minus CDW-like)",
            unit="1",
            get_cmd=self._get_current_phase_index,
        )

        self.add_parameter(
            "fci_first_appearance_field_T",
            label="FCI first appearance field",
            unit="T",
            get_cmd=self._get_fci_first_appearance_field_T,
        )

        self.add_parameter(
            "cdw_disappearance_field_T",
            label="CDW disappearance field",
            unit="T",
            get_cmd=self._get_cdw_disappearance_field_T,
        )

        self.add_parameter(
            "phase_transition_onset_field_T",
            label="CDW-to-FCI transition onset field",
            unit="T",
            get_cmd=self._get_phase_transition_onset_field_T,
        )

        self.add_parameter(
            "grid_fill_fraction",
            label="Fraction of finite grid points",
            unit="1",
            get_cmd=lambda: float(self._grid_completeness),
        )

    def _invalidate_analysis(self) -> None:
        """Invalidate cached phase-analysis results."""
        self._analysis_cache = None

    def _get_nu(self) -> float:
        """Get the current filling factor coordinate."""
        return float(self._param_values["nu"])

    def _set_nu(self, value: float) -> None:
        """Set the current filling factor coordinate."""
        self._param_values["nu"] = float(value)

    def _get_B_T(self) -> float:
        """Get the current magnetic field coordinate."""
        return float(self._param_values["B_T"])

    def _set_B_T(self, value: float) -> None:
        """Set the current magnetic field coordinate."""
        self._param_values["B_T"] = float(value)

    def _set_analysis_window_nu_min(self, value: float) -> None:
        """Set the lower bound of the ν window used for phase analysis."""
        value = float(value)
        if value > float(self._param_values["analysis_window_nu_max"]):
            raise ValueError("analysis_window_nu_min must be <= analysis_window_nu_max")
        self._param_values["analysis_window_nu_min"] = value
        self._invalidate_analysis()

    def _set_analysis_window_nu_max(self, value: float) -> None:
        """Set the upper bound of the ν window used for phase analysis."""
        value = float(value)
        if value < float(self._param_values["analysis_window_nu_min"]):
            raise ValueError("analysis_window_nu_max must be >= analysis_window_nu_min")
        self._param_values["analysis_window_nu_max"] = value
        self._invalidate_analysis()

    def _set_analysis_low_field_fraction(self, value: float) -> None:
        """Set the fraction of lowest-field rows used as the CDW-like reference."""
        value = float(value)
        other = float(self._param_values["analysis_high_field_fraction"])
        if value + other >= 0.90:
            raise ValueError(
                "analysis_low_field_fraction + analysis_high_field_fraction must be < 0.90"
            )
        self._param_values["analysis_low_field_fraction"] = value
        self._invalidate_analysis()

    def _set_analysis_high_field_fraction(self, value: float) -> None:
        """Set the fraction of highest-field rows used as the FCI-like reference."""
        value = float(value)
        other = float(self._param_values["analysis_low_field_fraction"])
        if value + other >= 0.90:
            raise ValueError(
                "analysis_low_field_fraction + analysis_high_field_fraction must be < 0.90"
            )
        self._param_values["analysis_high_field_fraction"] = value
        self._invalidate_analysis()

    def _set_analysis_smoothing_window_points(self, value: int) -> None:
        """Set the moving-average window used along ν during phase analysis."""
        self._param_values["analysis_smoothing_window_points"] = int(value)
        self._invalidate_analysis()

    def _set_analysis_threshold_fraction(self, value: float) -> None:
        """Set the interpolation fraction between low- and high-field references."""
        self._param_values["analysis_threshold_fraction"] = float(value)
        self._invalidate_analysis()

    def _get_dmu_dn_mV_cm2(self) -> float:
        """
        Return the interpolated dμ/dn value at the currently set (nu, B_T).
        """
        return float(self._interpolate_dmu(self._get_nu(), self._get_B_T()))

    def _interpolate_dmu(self, nu: float, B_T: float) -> float:
        """
        Interpolate dμ/dn from the restored 2D matrix.

        Strategy:
            1. Interpolate within each B row along nu.
            2. Interpolate the resulting row-values along B.
            3. If that fails due to missing values, try the transposed order.
            4. If still unavailable, use nearest finite neighbor.
        """
        if self._dmu_grid.size == 0:
            return float(self._simulate_dmu(nu, B_T))

        row_values = np.array(
            [self._interp1d(self._nu_axis, row, nu) for row in self._dmu_grid],
            dtype=float,
        )
        val = self._interp1d(self._B_axis, row_values, B_T)
        if np.isfinite(val):
            return float(val)

        col_values = np.array(
            [self._interp1d(self._B_axis, self._dmu_grid[:, j], B_T) for j in range(self._dmu_grid.shape[1])],
            dtype=float,
        )
        val = self._interp1d(self._nu_axis, col_values, nu)
        if np.isfinite(val):
            return float(val)

        return float(self._nearest_neighbor_dmu(nu, B_T))

    @staticmethod
    def _interp1d(axis: np.ndarray, values: np.ndarray, x: float) -> float:
        """
        One-dimensional interpolation that tolerates NaNs.

        Returns NaN if x is outside the finite axis range or if too little data
        is available.
        """
        axis = np.asarray(axis, dtype=float)
        values = np.asarray(values, dtype=float)

        mask = np.isfinite(axis) & np.isfinite(values)
        if np.count_nonzero(mask) == 0:
            return float("nan")

        axis = axis[mask]
        values = values[mask]

        if axis.size == 1:
            return float(values[0]) if np.isclose(x, axis[0]) else float("nan")

        order = np.argsort(axis)
        axis = axis[order]
        values = values[order]

        if x < axis[0] or x > axis[-1]:
            return float("nan")

        return float(np.interp(float(x), axis, values))

    def _nearest_neighbor_dmu(self, nu: float, B_T: float) -> float:
        """Return the nearest finite grid value as a final interpolation fallback."""
        if self._dmu_grid.size == 0 or self._finite_index_pairs.size == 0:
            return float("nan")

        B_span = max(self._B_max - self._B_min, 1e-12)
        nu_span = max(self._nu_max - self._nu_min, 1e-12)

        ij = self._finite_index_pairs
        dB = (self._B_axis[ij[:, 0]] - B_T) / B_span
        dnu = (self._nu_axis[ij[:, 1]] - nu) / nu_span
        k = int(np.argmin(dB * dB + dnu * dnu))
        i, j = ij[k]
        return float(self._dmu_grid[i, j])

    @staticmethod
    def _fill_nans_1d(arr: np.ndarray) -> np.ndarray:
        """Fill NaNs in a 1D array by linear interpolation."""
        arr = np.asarray(arr, dtype=float)
        x = np.arange(arr.size, dtype=float)
        mask = np.isfinite(arr)

        if np.count_nonzero(mask) == 0:
            return np.full_like(arr, np.nan, dtype=float)

        if np.count_nonzero(mask) == 1:
            return np.full_like(arr, arr[mask][0], dtype=float)

        out = arr.copy()
        out[~mask] = np.interp(x[~mask], x[mask], arr[mask])
        return out

    @staticmethod
    def _moving_average(arr: np.ndarray, window: int) -> np.ndarray:
        """Simple centered moving average."""
        arr = np.asarray(arr, dtype=float)
        window = int(max(1, window))
        if window <= 1:
            return arr.copy()

        kernel = np.ones(window, dtype=float) / float(window)
        return np.convolve(arr, kernel, mode="same")

    @staticmethod
    def _similarity(a: np.ndarray, b: np.ndarray) -> float:
        """
        Cosine similarity between two vectors after mean subtraction.

        Returns NaN if insufficient finite overlap is available.
        """
        a = np.asarray(a, dtype=float)
        b = np.asarray(b, dtype=float)

        mask = np.isfinite(a) & np.isfinite(b)
        if np.count_nonzero(mask) < 3:
            return float("nan")

        a = a[mask]
        b = b[mask]

        a = a - np.mean(a)
        b = b - np.mean(b)

        denom = np.linalg.norm(a) * np.linalg.norm(b)
        if denom <= 0.0:
            return float("nan")

        return float(np.dot(a, b) / denom)

    @staticmethod
    def _first_crossing(
        x: np.ndarray, y: np.ndarray, threshold: float, direction: str
    ) -> float:
        """
        Return the first x where y crosses a threshold.

        Args:
            x: Monotonic coordinate array.
            y: Data array.
            threshold: Crossing threshold.
            direction: "above" for y >= threshold, "below" for y <= threshold.

        Returns:
            Interpolated crossing location, or NaN if no crossing is found.
        """
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)

        mask = np.isfinite(x) & np.isfinite(y)
        if np.count_nonzero(mask) == 0:
            return float("nan")

        x = x[mask]
        y = y[mask]

        if direction == "above":
            hit = np.where(y >= threshold)[0]
        elif direction == "below":
            hit = np.where(y <= threshold)[0]
        else:
            raise ValueError("direction must be 'above' or 'below'")

        if hit.size == 0:
            return float("nan")

        i = int(hit[0])
        if i == 0:
            return float(x[0])

        x0, x1 = float(x[i - 1]), float(x[i])
        y0, y1 = float(y[i - 1]), float(y[i])

        if y1 == y0:
            return float(x1)

        return float(x0 + (threshold - y0) * (x1 - x0) / (y1 - y0))

    def _ensure_analysis_cache(self) -> Dict[str, Any]:
        """Compute and cache phase-analysis outputs if needed."""
        if self._analysis_cache is None:
            self._analysis_cache = self._compute_phase_analysis()
        return self._analysis_cache

    def _compute_phase_analysis(self) -> Dict[str, Any]:
        """
        Compute a heuristic CDW-to-FCI phase analysis from the restored map.

        Method:
            - Restrict the map to the configured ν window.
            - Smooth each B-row along ν.
            - Standardize each row.
            - Build a low-field CDW-like reference from the lowest-B rows.
            - Build a high-field FCI-like reference from the highest-B rows.
            - For each B, compute similarity to both references.
            - Estimate:
                * FCI first appearance field
                * CDW disappearance field
                * Transition onset field from phase-index zero crossing
        """
        result: Dict[str, Any] = {
            "B_axis": self._B_axis.copy(),
            "cdw_similarity": np.full_like(self._B_axis, np.nan, dtype=float),
            "fci_similarity": np.full_like(self._B_axis, np.nan, dtype=float),
            "phase_index": np.full_like(self._B_axis, np.nan, dtype=float),
            "fci_first_appearance_field_T": float("nan"),
            "cdw_disappearance_field_T": float("nan"),
            "phase_transition_onset_field_T": float("nan"),
            "nu_window": (
                float(self._param_values["analysis_window_nu_min"]),
                float(self._param_values["analysis_window_nu_max"]),
            ),
            "analysis_valid": False,
        }

        if self._dmu_grid.size == 0 or self._B_axis.size < 3 or self._nu_axis.size < 5:
            return result

        nu_min = float(self._param_values["analysis_window_nu_min"])
        nu_max = float(self._param_values["analysis_window_nu_max"])
        nu_mask = (self._nu_axis >= nu_min) & (self._nu_axis <= nu_max)

        if np.count_nonzero(nu_mask) < 5:
            return result

        matrix = self._dmu_grid[:, nu_mask]
        if matrix.shape[0] < 3 or matrix.shape[1] < 5:
            return result

        smoothing_window = int(self._param_values["analysis_smoothing_window_points"])
        smoothing_window = min(smoothing_window, matrix.shape[1])
        if smoothing_window % 2 == 0:
            smoothing_window = max(1, smoothing_window - 1)

        processed_rows = []
        for row in matrix:
            row_filled = self._fill_nans_1d(row)
            row_smoothed = self._moving_average(row_filled, smoothing_window)
            processed_rows.append(row_smoothed)
        processed = np.asarray(processed_rows, dtype=float)

        # Standardize each B-row so the analysis compares pattern shape
        # rather than absolute baseline offsets.
        row_center = np.nanmedian(processed, axis=1, keepdims=True)
        centered = processed - row_center
        row_scale = np.nanstd(centered, axis=1, keepdims=True)
        row_scale[~np.isfinite(row_scale) | (row_scale < 1e-12)] = 1.0
        normalized = centered / row_scale

        nB = normalized.shape[0]
        low_n = max(1, int(round(float(self._param_values["analysis_low_field_fraction"]) * nB)))
        high_n = max(1, int(round(float(self._param_values["analysis_high_field_fraction"]) * nB)))
        low_n = min(low_n, max(1, nB - 1))
        high_n = min(high_n, max(1, nB - 1))

        cdw_ref = np.nanmean(normalized[:low_n, :], axis=0)
        fci_ref = np.nanmean(normalized[-high_n:, :], axis=0)

        cdw_similarity = np.array(
            [self._similarity(row, cdw_ref) for row in normalized],
            dtype=float,
        )
        fci_similarity = np.array(
            [self._similarity(row, fci_ref) for row in normalized],
            dtype=float,
        )

        # Light smoothing of the similarity traces vs B for more stable crossings.
        sim_window = min(5, nB if nB % 2 == 1 else nB - 1)
        sim_window = max(1, sim_window)

        cdw_similarity_smoothed = self._moving_average(
            self._fill_nans_1d(cdw_similarity), sim_window
        )
        fci_similarity_smoothed = self._moving_average(
            self._fill_nans_1d(fci_similarity), sim_window
        )
        phase_index = fci_similarity_smoothed - cdw_similarity_smoothed

        threshold_fraction = float(self._param_values["analysis_threshold_fraction"])

        low_fci_mean = float(np.nanmean(fci_similarity_smoothed[:low_n]))
        high_fci_mean = float(np.nanmean(fci_similarity_smoothed[-high_n:]))
        low_cdw_mean = float(np.nanmean(cdw_similarity_smoothed[:low_n]))
        high_cdw_mean = float(np.nanmean(cdw_similarity_smoothed[-high_n:]))

        if high_fci_mean > low_fci_mean:
            fci_threshold = low_fci_mean + threshold_fraction * (high_fci_mean - low_fci_mean)
            fci_first = self._first_crossing(
                self._B_axis, fci_similarity_smoothed, fci_threshold, direction="above"
            )
        else:
            fci_first = float("nan")

        if low_cdw_mean > high_cdw_mean:
            cdw_threshold = low_cdw_mean + threshold_fraction * (high_cdw_mean - low_cdw_mean)
            cdw_disappear = self._first_crossing(
                self._B_axis, cdw_similarity_smoothed, cdw_threshold, direction="below"
            )
        else:
            cdw_disappear = float("nan")

        if np.nanmean(phase_index[:low_n]) < np.nanmean(phase_index[-high_n:]):
            onset = self._first_crossing(
                self._B_axis, phase_index, 0.0, direction="above"
            )
        else:
            onset = float("nan")

        if not np.isfinite(onset):
            if np.isfinite(fci_first) and np.isfinite(cdw_disappear):
                onset = 0.5 * (fci_first + cdw_disappear)
            elif np.isfinite(fci_first):
                onset = fci_first
            elif np.isfinite(cdw_disappear):
                onset = cdw_disappear

        result.update(
            {
                "cdw_similarity": cdw_similarity_smoothed,
                "fci_similarity": fci_similarity_smoothed,
                "phase_index": phase_index,
                "fci_first_appearance_field_T": float(fci_first),
                "cdw_disappearance_field_T": float(cdw_disappear),
                "phase_transition_onset_field_T": float(onset),
                "analysis_valid": True,
            }
        )
        return result

    def _analysis_value_vs_B(self, key: str) -> float:
        """Interpolate a cached phase-analysis trace at the current B_T."""
        cache = self._ensure_analysis_cache()
        return float(self._interp1d(cache["B_axis"], cache[key], self._get_B_T()))

    def _get_current_cdw_similarity(self) -> float:
        """Return the CDW-like similarity at the current magnetic field."""
        return self._analysis_value_vs_B("cdw_similarity")

    def _get_current_fci_similarity(self) -> float:
        """Return the FCI-like similarity at the current magnetic field."""
        return self._analysis_value_vs_B("fci_similarity")

    def _get_current_phase_index(self) -> float:
        """Return the current phase index: FCI-like similarity minus CDW-like similarity."""
        return self._analysis_value_vs_B("phase_index")

    def _get_fci_first_appearance_field_T(self) -> float:
        """Return the estimated field where FCI-like incompressible features first appear."""
        return float(self._ensure_analysis_cache()["fci_first_appearance_field_T"])

    def _get_cdw_disappearance_field_T(self) -> float:
        """Return the estimated field where CDW-like features disappear."""
        return float(self._ensure_analysis_cache()["cdw_disappearance_field_T"])

    def _get_phase_transition_onset_field_T(self) -> float:
        """Return the estimated CDW-to-FCI transition onset field."""
        return float(self._ensure_analysis_cache()["phase_transition_onset_field_T"])

    def _simulate_dmu(self, nu: float, B_T: float) -> float:
        """Analytic fallback for synthetic dμ/dn evaluation."""
        cdw_envelope = np.clip(1.0 - B_T / 7.2, 0.0, 1.0)
        fci_envelope = np.clip((B_T - 6.8) / 2.7, 0.0, 1.0)

        background = -1.15 + 0.02 * (nu - 3.0) - 0.015 * B_T
        cdw_feature = (
            -1.8 * cdw_envelope * np.exp(-((nu - 3.00) / 0.050) ** 2)
            + 0.7 * cdw_envelope * np.exp(-((nu - 3.085) / 0.028) ** 2)
        )
        fci_feature = (
            0.75
            * fci_envelope
            * np.cos((nu - 3.02) * 118.0)
            * np.exp(-((nu - 3.02) / 0.080) ** 2)
        )
        incompressible_gaps = (
            1.10 * fci_envelope * np.exp(-((nu - 2.94) / 0.014) ** 2)
            + 1.10 * fci_envelope * np.exp(-((nu - 3.10) / 0.014) ** 2)
        )
        return float(background + cdw_feature + fci_feature + incompressible_gaps)

    def get_restored_matrix(self) -> pd.DataFrame:
        """
        Return the restored 2D data matrix with:
            - rows: B_T
            - columns: nu
            - values: dmu_dn_mV_cm2
        """
        if self._pivot is None:
            return pd.DataFrame()
        return self._pivot.copy()

    def get_phase_analysis(self) -> Dict[str, Any]:
        """
        Return a copy of the cached phase-analysis results.

        Arrays are returned as NumPy copies; scalars are returned as Python floats.
        """
        cache = self._ensure_analysis_cache()
        out: Dict[str, Any] = {}
        for key, value in cache.items():
            if isinstance(value, np.ndarray):
                out[key] = value.copy()
            elif isinstance(value, tuple):
                out[key] = tuple(value)
            elif isinstance(value, (np.floating, np.integer)):
                out[key] = value.item()
            else:
                out[key] = value
        return out

    def get_phase_label(self, B_T: Optional[float] = None) -> str:
        """
        Return a simple human-readable phase label at a given field.

        Args:
            B_T: Magnetic field in tesla. If omitted, the current instrument B_T
                parameter is used.
        """
        if B_T is None:
            B_T = self._get_B_T()

        cache = self._ensure_analysis_cache()
        phase_index = self._interp1d(cache["B_axis"], cache["phase_index"], float(B_T))

        if not np.isfinite(phase_index):
            return "unknown"
        if phase_index > 0.10:
            return "FCI-like"
        if phase_index < -0.10:
            return "CDW-like"
        return "transition"

    def get_idn(self) -> Dict[str, str]:
        """Return standard instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with dataset metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_source"] = self._data_source
        snap["has_data"] = self._data is not None
        snap["flat_data_shape"] = list(self._data.shape) if self._data is not None else [0, 0]
        snap["grid_shape"] = list(self._dmu_grid.shape)
        snap["grid_fill_fraction"] = float(self._grid_completeness)

        if self._analysis_cache is not None:
            snap["phase_analysis_summary"] = {
                "fci_first_appearance_field_T": float(
                    self._analysis_cache["fci_first_appearance_field_T"]
                ),
                "cdw_disappearance_field_T": float(
                    self._analysis_cache["cdw_disappearance_field_T"]
                ),
                "phase_transition_onset_field_T": float(
                    self._analysis_cache["phase_transition_onset_field_T"]
                ),
                "nu_window": tuple(self._analysis_cache["nu_window"]),
                "analysis_valid": bool(self._analysis_cache["analysis_valid"]),
            }

        return snap
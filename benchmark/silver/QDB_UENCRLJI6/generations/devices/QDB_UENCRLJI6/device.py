"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-UENCRLJI6.

This instrument represents a magnetic-field / filling-factor resistance map for a
magic-angle twisted trilayer graphene device. The primary measured quantity is
resistance as a function of applied magnetic field and moiré filling factor.
Additional derived readout parameters summarize whether the hole-doped regime
shows two distinct low-resistance (superconducting-like) regions separated by a
higher-resistance suppression, and how those features evolve with magnetic field.
"""

from __future__ import annotations

import warnings
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    try:
        from qcodes.instrument import Instrument
    except Exception:
        from qcodes.instrument.base import Instrument

    class DummyBase(Instrument):
        """Fallback DummyBase if the mock-instruments module is unavailable."""

        pass


try:
    from qcodes.validators import Numbers
except Exception as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import (
        LinearNDInterpolator,
        NearestNDInterpolator,
        RegularGridInterpolator,
    )

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


__all__ = ["Device_QDB_UENCRLJI6"]


class Device_QDB_UENCRLJI6(DummyBase):
    """
    Virtual QCoDeS instrument for a transport resistance map versus magnetic field
    and moiré filling factor.

    The instrument exposes:
    - magnetic_field: independent control parameter in tesla
    - filling_factor: independent control parameter for moiré filling ν
    - resistance: interpolated device resistance in ohms

    It also provides derived analysis parameters for the hole-doped regime,
    including a low-resistance region count, the centers of two candidate
    low-resistance regions, the center and amplitude of the intervening
    suppression, and a binary two-region signature.
    """

    CONTRIBUTION_ID = "QDB-UENCRLJI6"
    DEFAULT_DATA_FILE = r".data\QDB-UENCRLJI6_fig. 1b.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual device.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV file path. If omitted, the specified source
                dataset path is used.
            **kwargs: Additional keyword arguments passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)

        # Cleaned canonical dataframe with columns:
        # magnetic_field, filling_factor, resistance
        self._data: Optional[pd.DataFrame] = None
        self._csv_columns: Dict[str, str] = {}

        # Raw numeric arrays from the cleaned dataframe.
        self._field_values = np.array([], dtype=float)
        self._filling_values = np.array([], dtype=float)
        self._resistance_values = np.array([], dtype=float)

        # Axis bounds and defaults.
        self._field_min = -2.0
        self._field_max = 2.0
        self._filling_min = -6.0
        self._filling_max = 6.0
        self._threshold_min = 0.0
        self._threshold_max = 1e6

        self._field_default = 0.0
        self._filling_default = -2.5
        self._threshold_default = 500.0

        # Normalization ranges for scattered interpolation and nearest-neighbor distance.
        self._field_norm_range = 1.0
        self._filling_norm_range = 1.0

        # Interpolation state.
        self._interp_mode = "simulation"  # grid, scattered, nearest, simulation
        self._interpolator_linear = None
        self._interpolator_nearest = None
        self._grid_field = np.array([], dtype=float)
        self._grid_filling = np.array([], dtype=float)
        self._grid_resistance = np.array([], dtype=float)
        self._scattered_points_norm = np.empty((0, 2), dtype=float)

        # Dense filling axis used for hole-doped line-cut analysis.
        self._analysis_nu_grid = np.linspace(-4.5, -0.1, 401)

        # Runtime parameter storage.
        self._param_values: Dict[str, float] = {}

        # Cached analysis for repeated derived-parameter reads at fixed B / threshold.
        self._analysis_cache_key: Optional[Tuple[float, float]] = None
        self._analysis_cache: Dict[str, float] = {}

        self._load_data()
        self._initialize_defaults_from_data()
        self._setup_interpolation()
        self._setup_parameters()

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """Normalize a column name for robust matching."""
        return "".join(ch for ch in str(name).strip().lower() if ch.isalnum())

    @staticmethod
    def _ensure_nonzero_span(lower: float, upper: float, pad: float = 1.0) -> Tuple[float, float]:
        """Expand degenerate bounds so validators and normalization remain well-defined."""
        lower = float(lower)
        upper = float(upper)
        if not np.isfinite(lower) or not np.isfinite(upper):
            return -pad, pad
        if upper <= lower:
            return lower - pad, upper + pad
        return lower, upper

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve the input data path.

        Handles standard paths, user-home expansion, relative paths, and
        Windows-style paths on systems that may not treat them as absolute.
        """
        path_text = str(data_file).strip()

        candidate = Path(path_text).expanduser()
        if candidate.exists():
            return candidate

        # Preserve Windows-style drive path if provided.
        win_candidate = Path(PureWindowsPath(path_text))
        if win_candidate.exists():
            return win_candidate

        cwd_candidate = (Path.cwd() / candidate).resolve()
        if not candidate.is_absolute() and cwd_candidate.exists():
            return cwd_candidate

        # Resolve relative paths next to this module.
        if not candidate.is_absolute() and not PureWindowsPath(path_text).drive:
            return (Path(__file__).resolve().parent / candidate).resolve()

        return candidate

    def _match_column(
        self,
        columns: pd.Index,
        exact_candidates: Tuple[str, ...],
        required_tokens: Tuple[str, ...] = (),
    ) -> Optional[str]:
        """Find a CSV column by normalized exact match, then token-based fallback."""
        normalized = {str(col): self._normalize_column_name(str(col)) for col in columns}

        for candidate in exact_candidates:
            candidate_norm = self._normalize_column_name(candidate)
            for col, col_norm in normalized.items():
                if col_norm == candidate_norm:
                    return col

        if required_tokens:
            token_norms = [self._normalize_column_name(tok) for tok in required_tokens]
            for col, col_norm in normalized.items():
                if all(tok in col_norm for tok in token_norms):
                    return col

        return None

    def _load_data(self) -> None:
        """
        Load and clean the CSV dataset.

        The cleaned dataframe is stored in canonical internal columns:
        - magnetic_field
        - filling_factor
        - resistance
        """
        if not self.data_file.exists():
            warnings.warn(
                f"Data file not found: {self.data_file}. "
                "Instrument will run in analytic simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            return

        try:
            raw = pd.read_csv(str(self.data_file), encoding="utf-8-sig")
        except Exception as exc:
            warnings.warn(
                f"Failed to load CSV data from {self.data_file}: {exc}. "
                "Instrument will run in analytic simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            return

        raw.columns = [str(col).strip() for col in raw.columns]

        field_col = self._match_column(
            raw.columns,
            exact_candidates=("magnetic field (T)", "magnetic field", "field", "B"),
            required_tokens=("magnetic", "field"),
        )
        filling_col = self._match_column(
            raw.columns,
            exact_candidates=("filling factor v", "filling factor ν", "filling factor", "nu", "v"),
            required_tokens=("filling", "factor"),
        )
        resistance_col = self._match_column(
            raw.columns,
            exact_candidates=("resistance (ohm)", "resistance", "rxx", "rho_xx", "rhoxx"),
            required_tokens=("resistance",),
        )

        if field_col is None or filling_col is None or resistance_col is None:
            warnings.warn(
                f"Could not identify required CSV columns in {self.data_file}. "
                f"Columns found: {list(raw.columns)}. "
                "Instrument will run in analytic simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            return

        self._csv_columns = {
            "magnetic_field": field_col,
            "filling_factor": filling_col,
            "resistance": resistance_col,
        }

        cleaned = raw[[field_col, filling_col, resistance_col]].copy()
        cleaned.columns = ["magnetic_field", "filling_factor", "resistance"]

        for col in cleaned.columns:
            cleaned[col] = pd.to_numeric(cleaned[col], errors="coerce")

        cleaned = cleaned.dropna()
        if cleaned.empty:
            warnings.warn(
                f"CSV file {self.data_file} contains no valid numeric rows after cleaning. "
                "Instrument will run in analytic simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            return

        # Average any duplicate (B, ν) points.
        cleaned = (
            cleaned.groupby(["magnetic_field", "filling_factor"], as_index=False)["resistance"]
            .mean()
            .sort_values(["magnetic_field", "filling_factor"])
            .reset_index(drop=True)
        )

        self._data = cleaned

    def _initialize_defaults_from_data(self) -> None:
        """Initialize validators, defaults, and analysis grids from the loaded data."""
        if self._data is None or self._data.empty:
            self._field_min, self._field_max = -2.0, 2.0
            self._filling_min, self._filling_max = -6.0, 6.0
            self._threshold_min, self._threshold_max = 0.0, 5000.0
            self._field_default = 0.0
            self._filling_default = -2.5
            self._threshold_default = 500.0
            self._field_norm_range = max(self._field_max - self._field_min, 1e-12)
            self._filling_norm_range = max(self._filling_max - self._filling_min, 1e-12)
            self._analysis_nu_grid = np.linspace(-4.5, -0.1, 401)
            return

        self._field_values = self._data["magnetic_field"].to_numpy(dtype=float)
        self._filling_values = self._data["filling_factor"].to_numpy(dtype=float)
        self._resistance_values = self._data["resistance"].to_numpy(dtype=float)

        self._field_min, self._field_max = self._ensure_nonzero_span(
            float(np.nanmin(self._field_values)),
            float(np.nanmax(self._field_values)),
            pad=0.1,
        )
        self._filling_min, self._filling_max = self._ensure_nonzero_span(
            float(np.nanmin(self._filling_values)),
            float(np.nanmax(self._filling_values)),
            pad=0.1,
        )

        finite_resistance = self._resistance_values[np.isfinite(self._resistance_values)]
        if finite_resistance.size == 0:
            finite_resistance = np.array([0.0, 1.0], dtype=float)

        res_min = float(np.nanmin(finite_resistance))
        res_max = float(np.nanmax(finite_resistance))
        threshold_lower = 0.0 if res_min >= 0 else res_min
        threshold_upper = res_max * 1.2 if res_max > 0 else threshold_lower + 1.0
        self._threshold_min, self._threshold_max = self._ensure_nonzero_span(
            threshold_lower, threshold_upper, pad=1.0
        )

        if self._field_min <= 0.0 <= self._field_max:
            self._field_default = 0.0
        else:
            self._field_default = float(np.nanmedian(self._field_values))

        hole_mask = self._filling_values < 0.0
        hole_fill = self._filling_values[hole_mask]
        hole_res = self._resistance_values[hole_mask]

        if hole_fill.size > 0:
            self._filling_default = float(np.nanmedian(hole_fill))
        else:
            self._filling_default = float(np.nanmedian(self._filling_values))

        threshold_source = hole_res[np.isfinite(hole_res)]
        if threshold_source.size < 5:
            threshold_source = finite_resistance

        self._threshold_default = float(np.nanpercentile(threshold_source, 20))
        self._threshold_default = float(
            np.clip(self._threshold_default, self._threshold_min, self._threshold_max)
        )

        self._field_norm_range = max(self._field_max - self._field_min, 1e-12)
        self._filling_norm_range = max(self._filling_max - self._filling_min, 1e-12)

        if hole_fill.size > 1:
            hole_min = float(np.nanmin(hole_fill))
            hole_max = float(np.nanmax(hole_fill))
            hole_min, hole_max = self._ensure_nonzero_span(hole_min, hole_max, pad=0.05)
            unique_hole = np.unique(hole_fill)
            n_points = int(np.clip(unique_hole.size * 4, 301, 1201))
            self._analysis_nu_grid = np.linspace(hole_min, hole_max, n_points)
        else:
            self._analysis_nu_grid = np.linspace(-4.5, -0.1, 401)

    def _setup_interpolation(self) -> None:
        """Create interpolation objects from the loaded resistance map."""
        self._interp_mode = "simulation"
        self._interpolator_linear = None
        self._interpolator_nearest = None
        self._grid_field = np.array([], dtype=float)
        self._grid_filling = np.array([], dtype=float)
        self._grid_resistance = np.array([], dtype=float)
        self._scattered_points_norm = np.empty((0, 2), dtype=float)

        if self._data is None or self._data.empty:
            return

        field_unique = np.sort(np.unique(self._field_values))
        filling_unique = np.sort(np.unique(self._filling_values))

        # Try regular-grid interpolation first if the dataset is complete.
        if field_unique.size >= 2 and filling_unique.size >= 2:
            pivot = (
                self._data.pivot(
                    index="filling_factor",
                    columns="magnetic_field",
                    values="resistance",
                )
                .sort_index()
                .sort_index(axis=1)
            )

            pivot_values = pivot.to_numpy(dtype=float)
            if (
                pivot.shape == (filling_unique.size, field_unique.size)
                and np.isfinite(pivot_values).all()
            ):
                self._interp_mode = "grid"
                self._grid_filling = pivot.index.to_numpy(dtype=float)
                self._grid_field = pivot.columns.to_numpy(dtype=float)
                self._grid_resistance = pivot_values

                if HAS_SCIPY:
                    self._interpolator_linear = RegularGridInterpolator(
                        (self._grid_filling, self._grid_field),
                        self._grid_resistance,
                        bounds_error=False,
                        fill_value=np.nan,
                    )
                return

        # Prepare normalized points for scattered interpolation or nearest-neighbor fallback.
        field_norm = (self._field_values - self._field_min) / self._field_norm_range
        filling_norm = (self._filling_values - self._filling_min) / self._filling_norm_range
        self._scattered_points_norm = np.column_stack([filling_norm, field_norm])

        if HAS_SCIPY and self._data.shape[0] >= 3:
            try:
                self._interpolator_linear = LinearNDInterpolator(
                    self._scattered_points_norm,
                    self._resistance_values,
                    fill_value=np.nan,
                )
                self._interp_mode = "scattered"
            except Exception:
                self._interpolator_linear = None
                self._interp_mode = "nearest"

        if HAS_SCIPY and self._data.shape[0] >= 1:
            try:
                self._interpolator_nearest = NearestNDInterpolator(
                    self._scattered_points_norm,
                    self._resistance_values,
                )
                if self._interp_mode == "simulation":
                    self._interp_mode = "nearest"
            except Exception:
                self._interpolator_nearest = None

        if self._interp_mode == "simulation":
            self._interp_mode = "nearest"

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self._param_values = {
            "magnetic_field": float(self._field_default),
            "filling_factor": float(self._filling_default),
            "low_resistance_threshold": float(self._threshold_default),
        }
        self._invalidate_analysis_cache()

        # Independent controls.
        self.add_parameter(
            "magnetic_field",
            label="Magnetic field",
            unit="T",
            get_cmd=self._get_magnetic_field,
            set_cmd=self._set_magnetic_field,
            vals=Numbers(self._field_min, self._field_max),
        )

        self.add_parameter(
            "filling_factor",
            label="Filling factor ν",
            unit="1",
            get_cmd=self._get_filling_factor,
            set_cmd=self._set_filling_factor,
            vals=Numbers(self._filling_min, self._filling_max),
        )

        self.add_parameter(
            "low_resistance_threshold",
            label="Hole-doped low-resistance threshold",
            unit="Ohm",
            get_cmd=self._get_low_resistance_threshold,
            set_cmd=self._set_low_resistance_threshold,
            vals=Numbers(self._threshold_min, self._threshold_max),
        )

        # Primary measured quantity.
        self.add_parameter(
            "resistance",
            label="Resistance",
            unit="Ohm",
            get_cmd=self._get_resistance,
        )

        # Derived analysis parameters for the hole-doped regime.
        self.add_parameter(
            "hole_region_count",
            label="Hole-doped low-resistance region count",
            unit="1",
            get_cmd=self._get_hole_region_count,
        )

        self.add_parameter(
            "two_region_signature",
            label="Two-region low-resistance signature",
            unit="1",
            get_cmd=self._get_two_region_signature,
        )

        self.add_parameter(
            "first_low_region_center",
            label="First low-resistance region center",
            unit="1",
            get_cmd=self._get_first_low_region_center,
        )

        self.add_parameter(
            "second_low_region_center",
            label="Second low-resistance region center",
            unit="1",
            get_cmd=self._get_second_low_region_center,
        )

        self.add_parameter(
            "low_region_separation",
            label="Low-resistance region separation",
            unit="1",
            get_cmd=self._get_low_region_separation,
        )

        self.add_parameter(
            "suppression_center",
            label="Intervening suppression center",
            unit="1",
            get_cmd=self._get_suppression_center,
        )

        self.add_parameter(
            "hole_min_resistance",
            label="Minimum hole-doped resistance",
            unit="Ohm",
            get_cmd=self._get_hole_min_resistance,
        )

        self.add_parameter(
            "hole_suppression_resistance",
            label="Intervening suppression resistance",
            unit="Ohm",
            get_cmd=self._get_hole_suppression_resistance,
        )

        self.add_parameter(
            "two_region_contrast",
            label="Two-region contrast",
            unit="Ohm",
            get_cmd=self._get_two_region_contrast,
        )

        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            get_cmd=self._get_interpolation_mode,
        )

    # -------------------------------------------------------------------------
    # Independent parameter getters / setters
    # -------------------------------------------------------------------------

    def _get_magnetic_field(self) -> float:
        """Get the current magnetic field setpoint."""
        return float(self._param_values["magnetic_field"])

    def _set_magnetic_field(self, value: float) -> None:
        """Set the current magnetic field setpoint."""
        self._param_values["magnetic_field"] = float(value)
        self._invalidate_analysis_cache()

    def _get_filling_factor(self) -> float:
        """Get the current filling factor setpoint."""
        return float(self._param_values["filling_factor"])

    def _set_filling_factor(self, value: float) -> None:
        """Set the current filling factor setpoint."""
        self._param_values["filling_factor"] = float(value)

    def _get_low_resistance_threshold(self) -> float:
        """Get the hole-doped low-resistance threshold used for analysis."""
        return float(self._param_values["low_resistance_threshold"])

    def _set_low_resistance_threshold(self, value: float) -> None:
        """Set the hole-doped low-resistance threshold used for analysis."""
        self._param_values["low_resistance_threshold"] = float(value)
        self._invalidate_analysis_cache()

    # -------------------------------------------------------------------------
    # Primary resistance evaluation
    # -------------------------------------------------------------------------

    def _simulate_resistance(
        self,
        magnetic_field: np.ndarray,
        filling_factor: np.ndarray,
    ) -> np.ndarray:
        """
        Deterministic analytic fallback model used when the CSV is unavailable.

        The model is intentionally shaped to resemble two hole-doped
        superconducting-like domes separated by a resistive suppression whose
        visibility weakens with increasing magnetic field.
        """
        b = np.asarray(magnetic_field, dtype=float)
        nu = np.asarray(filling_factor, dtype=float)

        base = 1450.0 + 110.0 * b**2 + 55.0 * (nu + 2.8) ** 2

        # Field-suppressed low-resistance domes in the hole-doped regime.
        dome1_center = -3.25 + 0.035 * b
        dome2_center = -2.10 - 0.025 * b
        dome1_depth = 1150.0 * np.exp(-((b / 0.45) ** 2))
        dome2_depth = 950.0 * np.exp(-((b / 0.60) ** 2))

        dome1 = dome1_depth * np.exp(-(((nu - dome1_center) / 0.20) ** 2))
        dome2 = dome2_depth * np.exp(-(((nu - dome2_center) / 0.24) ** 2))

        # Higher-resistance suppression between the two domes.
        suppression = 320.0 * np.exp(-((b / 1.0) ** 2)) * np.exp(-(((nu + 2.65) / 0.18) ** 2))

        resistance = base - dome1 - dome2 + suppression
        resistance = np.maximum(resistance, 2.0)
        return resistance

    def _manual_nearest(self, magnetic_field: np.ndarray, filling_factor: np.ndarray) -> np.ndarray:
        """Nearest-neighbor interpolation fallback using normalized Euclidean distance."""
        field_q = np.asarray(magnetic_field, dtype=float).ravel()
        fill_q = np.asarray(filling_factor, dtype=float).ravel()

        if field_q.size == 0:
            return np.array([], dtype=float)

        if (
            self._field_values.size == 0
            or self._filling_values.size == 0
            or self._resistance_values.size == 0
        ):
            return self._simulate_resistance(field_q, fill_q)

        df = (field_q[:, None] - self._field_values[None, :]) / self._field_norm_range
        dn = (fill_q[:, None] - self._filling_values[None, :]) / self._filling_norm_range
        distance2 = df * df + dn * dn
        nearest_idx = np.argmin(distance2, axis=1)
        return self._resistance_values[nearest_idx]

    def _manual_bilinear(
        self, magnetic_field: np.ndarray, filling_factor: np.ndarray
    ) -> np.ndarray:
        """Manual bilinear interpolation for regular-grid data when scipy is unavailable."""
        field_q = np.asarray(magnetic_field, dtype=float).ravel()
        fill_q = np.asarray(filling_factor, dtype=float).ravel()

        if self._grid_field.size < 2 or self._grid_filling.size < 2:
            return self._manual_nearest(field_q, fill_q)

        output = np.empty(field_q.size, dtype=float)
        x_axis = self._grid_field
        y_axis = self._grid_filling
        z_grid = self._grid_resistance

        for i, (b, nu) in enumerate(zip(field_q, fill_q)):
            b_clip = float(np.clip(b, x_axis[0], x_axis[-1]))
            nu_clip = float(np.clip(nu, y_axis[0], y_axis[-1]))

            ix = int(np.searchsorted(x_axis, b_clip, side="right") - 1)
            iy = int(np.searchsorted(y_axis, nu_clip, side="right") - 1)
            ix = int(np.clip(ix, 0, len(x_axis) - 2))
            iy = int(np.clip(iy, 0, len(y_axis) - 2))

            x0, x1 = float(x_axis[ix]), float(x_axis[ix + 1])
            y0, y1 = float(y_axis[iy]), float(y_axis[iy + 1])

            z00 = float(z_grid[iy, ix])
            z10 = float(z_grid[iy, ix + 1])
            z01 = float(z_grid[iy + 1, ix])
            z11 = float(z_grid[iy + 1, ix + 1])

            if not np.isfinite([z00, z10, z01, z11]).all():
                output[i] = self._manual_nearest(np.array([b]), np.array([nu]))[0]
                continue

            tx = 0.0 if x1 == x0 else (b_clip - x0) / (x1 - x0)
            ty = 0.0 if y1 == y0 else (nu_clip - y0) / (y1 - y0)

            output[i] = (
                (1.0 - tx) * (1.0 - ty) * z00
                + tx * (1.0 - ty) * z10
                + (1.0 - tx) * ty * z01
                + tx * ty * z11
            )

        return output

    def _evaluate_resistance(
        self,
        magnetic_field: Any,
        filling_factor: Any,
    ) -> Any:
        """
        Evaluate the resistance map at the requested coordinates.

        Returns a float for scalar input and a numpy array for vectorized input.
        """
        scalar_input = np.isscalar(magnetic_field) and np.isscalar(filling_factor)

        field_arr = np.asarray(magnetic_field, dtype=float)
        fill_arr = np.asarray(filling_factor, dtype=float)
        field_b, fill_b = np.broadcast_arrays(field_arr, fill_arr)

        if self._data is None or self._data.empty:
            values = self._simulate_resistance(field_b, fill_b)
            return float(values.reshape(-1)[0]) if scalar_input else values

        flat_field = field_b.ravel()
        flat_fill = fill_b.ravel()

        if self._interp_mode == "grid":
            if HAS_SCIPY and self._interpolator_linear is not None:
                query = np.column_stack([flat_fill, flat_field])
                values = np.asarray(self._interpolator_linear(query), dtype=float)
            else:
                values = self._manual_bilinear(flat_field, flat_fill)

            invalid = ~np.isfinite(values)
            if np.any(invalid):
                values[invalid] = self._manual_nearest(flat_field[invalid], flat_fill[invalid])

        elif self._interp_mode == "scattered":
            query_fill = (flat_fill - self._filling_min) / self._filling_norm_range
            query_field = (flat_field - self._field_min) / self._field_norm_range
            query = np.column_stack([query_fill, query_field])

            if HAS_SCIPY and self._interpolator_linear is not None:
                values = np.asarray(self._interpolator_linear(query), dtype=float)
            else:
                values = np.full(flat_field.shape, np.nan, dtype=float)

            invalid = ~np.isfinite(values)
            if np.any(invalid):
                if HAS_SCIPY and self._interpolator_nearest is not None:
                    values[invalid] = np.asarray(
                        self._interpolator_nearest(query_fill[invalid], query_field[invalid]),
                        dtype=float,
                    )
                else:
                    values[invalid] = self._manual_nearest(flat_field[invalid], flat_fill[invalid])

        elif self._interp_mode == "nearest":
            if HAS_SCIPY and self._interpolator_nearest is not None:
                query_fill = (flat_fill - self._filling_min) / self._filling_norm_range
                query_field = (flat_field - self._field_min) / self._field_norm_range
                values = np.asarray(
                    self._interpolator_nearest(query_fill, query_field),
                    dtype=float,
                )
            else:
                values = self._manual_nearest(flat_field, flat_fill)

        else:
            values = self._simulate_resistance(flat_field, flat_fill)

        values = np.asarray(values, dtype=float).reshape(field_b.shape)
        return float(values.reshape(-1)[0]) if scalar_input else values

    def _get_resistance(self) -> float:
        """Return interpolated resistance at the current magnetic field and filling factor."""
        return float(
            self._evaluate_resistance(
                self._param_values["magnetic_field"],
                self._param_values["filling_factor"],
            )
        )

    # -------------------------------------------------------------------------
    # Hole-doped regime analysis
    # -------------------------------------------------------------------------

    def _invalidate_analysis_cache(self) -> None:
        """Clear cached derived analysis results."""
        self._analysis_cache_key = None
        self._analysis_cache = {}

    @staticmethod
    def _smooth_profile(values: np.ndarray, window: int = 7) -> np.ndarray:
        """Apply a simple moving-average smoothing to stabilize feature detection."""
        arr = np.asarray(values, dtype=float)
        n = arr.size
        if n < 3:
            return arr.copy()

        w = min(window, n if n % 2 == 1 else n - 1)
        if w < 3:
            return arr.copy()
        if w % 2 == 0:
            w -= 1
        if w < 3:
            return arr.copy()

        kernel = np.ones(w, dtype=float) / float(w)
        pad = w // 2
        padded = np.pad(arr, pad_width=pad, mode="edge")
        return np.convolve(padded, kernel, mode="valid")

    def get_hole_doped_profile(
        self,
        magnetic_field: Optional[float] = None,
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        Return a hole-doped line cut of resistance versus filling factor.

        Args:
            magnetic_field: Magnetic field at which to evaluate the line cut.
                If omitted, the current instrument setpoint is used.

        Returns:
            Tuple of (filling_factor_axis, resistance_axis).
        """
        b = float(
            self._param_values["magnetic_field"] if magnetic_field is None else magnetic_field
        )
        nu_axis = np.asarray(self._analysis_nu_grid, dtype=float)
        resistance_axis = np.asarray(
            self._evaluate_resistance(np.full_like(nu_axis, b), nu_axis),
            dtype=float,
        )
        return nu_axis.copy(), resistance_axis

    def _find_threshold_regions(
        self,
        filling_axis: np.ndarray,
        resistance_axis: np.ndarray,
        threshold: float,
    ) -> list:
        """Find contiguous low-resistance regions below the chosen threshold."""
        nu = np.asarray(filling_axis, dtype=float)
        rr = np.asarray(resistance_axis, dtype=float)

        below = np.isfinite(rr) & (rr <= float(threshold))
        regions = []
        start = None
        min_points = max(2, int(0.01 * rr.size))

        def append_region(i0: int, i1: int) -> None:
            if i1 < i0:
                return
            nu_span = abs(float(nu[i1] - nu[i0]))
            if (i1 - i0 + 1) < min_points and nu_span < 0.03:
                return
            segment = rr[i0 : i1 + 1]
            if not np.isfinite(segment).any():
                return
            min_rel = int(np.nanargmin(segment))
            min_idx = i0 + min_rel
            regions.append(
                {
                    "start": i0,
                    "stop": i1,
                    "center": float(nu[min_idx]),
                    "min_index": min_idx,
                    "min_resistance": float(rr[min_idx]),
                }
            )

        for idx, is_below in enumerate(below):
            if is_below and start is None:
                start = idx
            elif (not is_below) and start is not None:
                append_region(start, idx - 1)
                start = None

        if start is not None:
            append_region(start, len(below) - 1)

        return regions

    @staticmethod
    def _best_two_minima_pair(
        filling_axis: np.ndarray,
        resistance_axis: np.ndarray,
    ) -> Optional[Tuple[int, int, int]]:
        """
        Identify the best pair of local minima and the intervening local maximum.

        Returns:
            (index_min_1, index_min_2, index_max_between) or None
        """
        nu = np.asarray(filling_axis, dtype=float)
        rr = np.asarray(resistance_axis, dtype=float)

        if nu.size < 3 or rr.size < 3:
            return None

        minima = []
        for i in range(1, rr.size - 1):
            left = rr[i - 1]
            mid = rr[i]
            right = rr[i + 1]
            if ((mid <= left) and (mid < right)) or ((mid < left) and (mid <= right)):
                minima.append(i)

        if len(minima) < 2:
            lowest = list(np.argsort(rr)[: min(8, rr.size)])
            minima = sorted(set(minima + lowest))

        if len(minima) < 2:
            return None

        min_sep = max(0.15, 0.05 * abs(float(nu[-1] - nu[0])))

        best_pair = None
        best_score = -np.inf

        for ia in range(len(minima)):
            for ib in range(ia + 1, len(minima)):
                a = minima[ia]
                b = minima[ib]
                if (nu[b] - nu[a]) < min_sep:
                    continue
                if (b - a) < 2:
                    continue

                between = rr[a : b + 1]
                max_idx = a + int(np.nanargmax(between))
                if max_idx <= a or max_idx >= b:
                    continue

                contrast = (rr[max_idx] - rr[a]) + (rr[max_idx] - rr[b])
                low_res_bonus = -0.10 * (rr[a] + rr[b])
                score = contrast + low_res_bonus

                if score > best_score:
                    best_score = score
                    best_pair = (a, b, max_idx)

        if best_pair is not None:
            return best_pair

        # Fallback: choose two deepest minima separated enough, even if the
        # intervening point is not a strict interior maximum.
        minima_sorted = sorted(minima, key=lambda idx: rr[idx])
        for a in minima_sorted:
            for b in minima_sorted:
                if b <= a:
                    continue
                if (nu[b] - nu[a]) < min_sep:
                    continue
                max_idx = a + int(np.nanargmax(rr[a : b + 1]))
                return a, b, max_idx

        return None

    def _compute_hole_analysis(self, magnetic_field: float, threshold: float) -> Dict[str, float]:
        """
        Compute derived feature metrics for the hole-doped regime at a fixed field.

        The analysis is intentionally simple and robust:
        - evaluate a hole-doped line cut
        - smooth the line cut
        - count contiguous regions below the threshold
        - locate the best pair of minima and the maximum between them
        """
        result: Dict[str, float] = {
            "hole_region_count": 0.0,
            "two_region_signature": 0.0,
            "first_low_region_center": float("nan"),
            "second_low_region_center": float("nan"),
            "low_region_separation": float("nan"),
            "suppression_center": float("nan"),
            "hole_min_resistance": float("nan"),
            "hole_suppression_resistance": float("nan"),
            "two_region_contrast": float("nan"),
        }

        nu, rr = self.get_hole_doped_profile(magnetic_field=magnetic_field)
        mask = np.isfinite(nu) & np.isfinite(rr)
        nu = nu[mask]
        rr = rr[mask]

        if nu.size < 3:
            return result

        order = np.argsort(nu)
        nu = nu[order]
        rr = rr[order]

        rr_smooth = self._smooth_profile(rr, window=7)
        if not np.isfinite(rr_smooth).any():
            return result

        result["hole_min_resistance"] = float(np.nanmin(rr_smooth))

        regions = self._find_threshold_regions(nu, rr_smooth, threshold=float(threshold))
        result["hole_region_count"] = float(len(regions))

        pair = self._best_two_minima_pair(nu, rr_smooth)

        # If the minima-pair heuristic fails but thresholded regions exist, fall back to
        # the two lowest thresholded regions.
        if pair is None and len(regions) >= 2:
            best_two_regions = sorted(
                sorted(regions, key=lambda reg: reg["min_resistance"])[:2],
                key=lambda reg: reg["center"],
            )
            idx1 = int(best_two_regions[0]["min_index"])
            idx2 = int(best_two_regions[1]["min_index"])
            max_idx = idx1 + int(np.nanargmax(rr_smooth[idx1 : idx2 + 1]))
            pair = (idx1, idx2, max_idx)

        if pair is not None:
            i1, i2, imax = pair

            center1 = float(nu[i1])
            center2 = float(nu[i2])
            supp_center = float(nu[imax])
            min1 = float(rr_smooth[i1])
            min2 = float(rr_smooth[i2])
            supp_res = float(rr_smooth[imax])
            contrast = float(supp_res - 0.5 * (min1 + min2))

            result["first_low_region_center"] = center1
            result["second_low_region_center"] = center2
            result["low_region_separation"] = float(center2 - center1)
            result["suppression_center"] = supp_center
            result["hole_suppression_resistance"] = supp_res
            result["two_region_contrast"] = contrast

            dynamic_delta = max(25.0, 0.05 * float(np.nanmax(rr_smooth) - np.nanmin(rr_smooth)))
            if (
                min1 <= float(threshold)
                and min2 <= float(threshold)
                and (supp_res - min1) >= dynamic_delta
                and (supp_res - min2) >= dynamic_delta
            ):
                result["two_region_signature"] = 1.0

        elif len(regions) == 1:
            result["first_low_region_center"] = float(regions[0]["center"])

        elif len(regions) >= 2:
            sorted_regions = sorted(regions, key=lambda reg: reg["center"])
            result["first_low_region_center"] = float(sorted_regions[0]["center"])
            result["second_low_region_center"] = float(sorted_regions[1]["center"])
            result["low_region_separation"] = float(
                sorted_regions[1]["center"] - sorted_regions[0]["center"]
            )

        return result

    def _get_cached_hole_analysis(self) -> Dict[str, float]:
        """Return cached analysis results or compute them if needed."""
        key = (
            float(self._param_values["magnetic_field"]),
            float(self._param_values["low_resistance_threshold"]),
        )
        if self._analysis_cache_key != key:
            self._analysis_cache = self._compute_hole_analysis(
                magnetic_field=key[0],
                threshold=key[1],
            )
            self._analysis_cache_key = key
        return self._analysis_cache

    def analyze_hole_doped_state(self, magnetic_field: Optional[float] = None) -> Dict[str, float]:
        """
        Public convenience method returning the full hole-doped analysis dictionary.

        Args:
            magnetic_field: Optional field value. If omitted, uses the current
                instrument setpoint.

        Returns:
            Dictionary with derived low-resistance / suppression metrics.
        """
        b = float(
            self._param_values["magnetic_field"] if magnetic_field is None else magnetic_field
        )
        threshold = float(self._param_values["low_resistance_threshold"])
        result = self._compute_hole_analysis(b, threshold)
        result["magnetic_field"] = b
        result["low_resistance_threshold"] = threshold
        return result

    # -------------------------------------------------------------------------
    # Derived parameter getters
    # -------------------------------------------------------------------------

    def _get_hole_region_count(self) -> float:
        """Number of contiguous hole-doped low-resistance regions below threshold."""
        return float(self._get_cached_hole_analysis()["hole_region_count"])

    def _get_two_region_signature(self) -> float:
        """Binary indicator for two distinct low-resistance regions with an intervening suppression."""
        return float(self._get_cached_hole_analysis()["two_region_signature"])

    def _get_first_low_region_center(self) -> float:
        """Center filling factor of the first low-resistance region."""
        return float(self._get_cached_hole_analysis()["first_low_region_center"])

    def _get_second_low_region_center(self) -> float:
        """Center filling factor of the second low-resistance region."""
        return float(self._get_cached_hole_analysis()["second_low_region_center"])

    def _get_low_region_separation(self) -> float:
        """Separation in filling factor between the two identified low-resistance regions."""
        return float(self._get_cached_hole_analysis()["low_region_separation"])

    def _get_suppression_center(self) -> float:
        """Center filling factor of the higher-resistance suppression between the two regions."""
        return float(self._get_cached_hole_analysis()["suppression_center"])

    def _get_hole_min_resistance(self) -> float:
        """Minimum resistance on the hole-doped line cut at the current magnetic field."""
        return float(self._get_cached_hole_analysis()["hole_min_resistance"])

    def _get_hole_suppression_resistance(self) -> float:
        """Resistance at the intervening suppression between the two hole-doped minima."""
        return float(self._get_cached_hole_analysis()["hole_suppression_resistance"])

    def _get_two_region_contrast(self) -> float:
        """Contrast between the suppression and the average of the two minima."""
        return float(self._get_cached_hole_analysis()["two_region_contrast"])

    def _get_interpolation_mode(self) -> str:
        """Return the active interpolation mode."""
        return str(self._interp_mode)

    # -------------------------------------------------------------------------
    # Instrument metadata
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return instrument identification metadata."""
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
        snap["has_data"] = bool(self._data is not None and not self._data.empty)
        snap["interpolation_mode"] = self._interp_mode
        snap["csv_columns"] = dict(self._csv_columns)

        if self._data is not None and not self._data.empty:
            snap["data_shape"] = tuple(self._data.shape)
            snap["field_range_T"] = [float(self._field_min), float(self._field_max)]
            snap["filling_factor_range"] = [float(self._filling_min), float(self._filling_max)]
            snap["resistance_range_ohm"] = [
                float(np.nanmin(self._resistance_values)),
                float(np.nanmax(self._resistance_values)),
            ]

        return snap

"""
Auto-generated QCoDeS virtual instrument for
QDB-Q42UJRD0T

This instrument represents a post-processed two-dimensional transport map from a
double-gated suspended graphene electrochemical device. The underlying CSV stores
the swept coordinates Vt+Vb and Vt-Vb together with in-plane electronic conductance
and out-of-plane proton current.

Important scientific limitation:
This file is a derived map and does not include raw acquisition metadata such as
sweep order, sweep rate, source-drain bias, electrolyte, device history, or an
independent mechanistic signature of hydrogenation. The virtual instrument therefore
supports interpolation of the recorded observables across the measured gate-space,
but it cannot by itself establish causal conclusions about proton-transport
mechanisms or graphene hydrogenation.
"""

import re
import time
import warnings
from functools import partial
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import (
        LinearNDInterpolator,
        NearestNDInterpolator,
        RegularGridInterpolator,
    )

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False
    warnings.warn(
        "scipy is not available. Falling back to nearest-point lookup instead of interpolation.",
        RuntimeWarning,
    )


class Device_QDB_Q42UJRD0T(DummyBase):
    """
    Virtual QCoDeS instrument backed by a 2D transport-map CSV.

    Independent coordinates:
        - vt_plus_vb_v: Vt + Vb [V]
        - vt_minus_vb_v: Vt - Vb [V]

    Dependent observables:
        - electronic_conductance_uS: in-plane electronic conductance [uS]
        - proton_current_A: out-of-plane proton current [A]

    Convenience parameters:
        - vt_v: inferred top-gate voltage [V], defined as 0.5 * ((Vt+Vb) + (Vt-Vb))
        - vb_v: inferred bottom-gate voltage [V], defined as 0.5 * ((Vt+Vb) - (Vt-Vb))

    Notes:
        The CSV is post-processed and may not contain all raw metadata required for
        mechanistic conclusions. This class reproduces/interpolates the measured map
        only; it does not reconstruct missing experimental protocol details.
    """

    CONTRIBUTION_ID = "QDB-Q42UJRD0T"
    DEFAULT_DATA_FILE = r".data\QDB-Q42UJRD0T_figure-2a-transport-map.csv"

    X_COLUMN = "vt_plus_vb_v"
    Y_COLUMN = "vt_minus_vb_v"
    DEPENDENT_COLUMNS = ("electronic_conductance_uS", "proton_current_A")
    REQUIRED_COLUMNS = (X_COLUMN, Y_COLUMN) + DEPENDENT_COLUMNS

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the contribution's
                default file path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Internal data containers.
        self._data: Optional[pd.DataFrame] = None
        self._raw_row_count: int = 0
        self._unique_point_count: int = 0
        self._points_raw: np.ndarray = np.empty((0, 2), dtype=float)
        self._points_norm: np.ndarray = np.empty((0, 2), dtype=float)

        # Parameter state.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        # Range and default metadata.
        self._coordinate_ranges: Dict[str, Tuple[float, float]] = {}
        self._default_coordinates: Dict[str, float] = {
            self.X_COLUMN: 0.0,
            self.Y_COLUMN: 0.0,
        }

        # Interpolation state.
        self._grid_interpolators: Dict[str, Any] = {}
        self._linear_interpolators: Dict[str, Any] = {}
        self._nearest_interpolators: Dict[str, Any] = {}
        self._interp_mode: str = "none"

        # Normalization values used for scattered interpolation and nearest-point lookup.
        self._norm_x_min: float = 0.0
        self._norm_x_range: float = 1.0
        self._norm_y_min: float = 0.0
        self._norm_y_range: float = 1.0

        self._load_data()
        self._derive_coordinate_metadata()
        self._initialize_state()
        self._setup_parameters()
        self._setup_interpolation()

    @staticmethod
    def _is_windows_absolute_path(path_str: str) -> bool:
        """Return True if the path looks like a Windows absolute path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", str(path_str)))

    def _resolve_data_file(self, data_file: str) -> str:
        """
        Resolve the data-file path.

        Windows absolute paths are preserved exactly so that the specified contribution
        path remains unchanged even when the code runs on a non-Windows host.
        """
        if self._is_windows_absolute_path(str(data_file)):
            return str(data_file)

        path = Path(data_file).expanduser()
        if path.is_absolute():
            return str(path)

        candidates = [Path.cwd() / path, Path(__file__).resolve().parent / path]
        for candidate in candidates:
            if candidate.exists():
                return str(candidate.resolve())

        return str(candidates[0].resolve())

    def _load_data(self) -> None:
        """Load, validate, and lightly sanitize the CSV data."""
        try:
            df = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will remain usable "
                f"but measured outputs will return NaN unless data is supplied.",
                RuntimeWarning,
            )
            self._data = None
            return
        except Exception as exc:
            warnings.warn(
                f"Failed to load data file {self.data_file}: {exc}. "
                f"Measured outputs will return NaN.",
                RuntimeWarning,
            )
            self._data = None
            return

        df.columns = [str(col).strip() for col in df.columns]
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            warnings.warn(
                f"CSV is missing required columns {missing}. "
                f"Expected columns: {list(self.REQUIRED_COLUMNS)}. "
                f"Measured outputs will return NaN.",
                RuntimeWarning,
            )
            self._data = None
            return

        df = df.loc[:, list(self.REQUIRED_COLUMNS)].copy()

        for col in self.REQUIRED_COLUMNS:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        df = df.replace([np.inf, -np.inf], np.nan)
        df = df.dropna(subset=[self.X_COLUMN, self.Y_COLUMN], how="any")
        self._raw_row_count = int(len(df))

        if df.empty:
            warnings.warn(
                "CSV did not contain any valid coordinate rows after cleaning. "
                "Measured outputs will return NaN.",
                RuntimeWarning,
            )
            self._data = None
            return

        # Average duplicate coordinate pairs if present.
        grouped = (
            df.groupby([self.X_COLUMN, self.Y_COLUMN], as_index=False)
            .agg(
                {
                    "electronic_conductance_uS": "mean",
                    "proton_current_A": "mean",
                }
            )
            .sort_values([self.X_COLUMN, self.Y_COLUMN], kind="mergesort")
            .reset_index(drop=True)
        )

        grouped["vt_v"] = 0.5 * (grouped[self.X_COLUMN] + grouped[self.Y_COLUMN])
        grouped["vb_v"] = 0.5 * (grouped[self.X_COLUMN] - grouped[self.Y_COLUMN])

        self._data = grouped
        self._unique_point_count = int(len(grouped))
        self._points_raw = grouped[[self.X_COLUMN, self.Y_COLUMN]].to_numpy(dtype=float)

    def _derive_coordinate_metadata(self) -> None:
        """Infer parameter ranges, normalization factors, and default coordinates."""
        if self._data is not None and not self._data.empty:
            x_vals = self._data[self.X_COLUMN].to_numpy(dtype=float)
            y_vals = self._data[self.Y_COLUMN].to_numpy(dtype=float)
            vt_vals = self._data["vt_v"].to_numpy(dtype=float)
            vb_vals = self._data["vb_v"].to_numpy(dtype=float)

            self._coordinate_ranges = {
                self.X_COLUMN: (float(np.nanmin(x_vals)), float(np.nanmax(x_vals))),
                self.Y_COLUMN: (float(np.nanmin(y_vals)), float(np.nanmax(y_vals))),
                "vt_v": (float(np.nanmin(vt_vals)), float(np.nanmax(vt_vals))),
                "vb_v": (float(np.nanmin(vb_vals)), float(np.nanmax(vb_vals))),
            }

            # Choose the measured point nearest the origin as the default operating point.
            distances2 = np.sum(self._points_raw**2, axis=1)
            default_index = int(np.nanargmin(distances2))
            self._default_coordinates = {
                self.X_COLUMN: float(self._points_raw[default_index, 0]),
                self.Y_COLUMN: float(self._points_raw[default_index, 1]),
            }
        else:
            # Reasonable fallback ranges when no data file is available.
            self._coordinate_ranges = {
                self.X_COLUMN: (-3.5, 3.5),
                self.Y_COLUMN: (-3.5, 3.5),
                "vt_v": (-3.5, 3.5),
                "vb_v": (-3.5, 3.5),
            }
            self._default_coordinates = {
                self.X_COLUMN: 0.0,
                self.Y_COLUMN: 0.0,
            }

        x_min, x_max = self._coordinate_ranges[self.X_COLUMN]
        y_min, y_max = self._coordinate_ranges[self.Y_COLUMN]
        self._norm_x_min = float(x_min)
        self._norm_x_range = float(x_max - x_min) if x_max != x_min else 1.0
        self._norm_y_min = float(y_min)
        self._norm_y_range = float(y_max - y_min) if y_max != y_min else 1.0

        if self._points_raw.size:
            self._points_norm = np.column_stack(
                [
                    (self._points_raw[:, 0] - self._norm_x_min) / self._norm_x_range,
                    (self._points_raw[:, 1] - self._norm_y_min) / self._norm_y_range,
                ]
            )
        else:
            self._points_norm = np.empty((0, 2), dtype=float)

    def _initialize_state(self) -> None:
        """Initialize internal state for independent parameters."""
        now = time.time()
        self._param_values[self.X_COLUMN] = float(self._default_coordinates[self.X_COLUMN])
        self._param_values[self.Y_COLUMN] = float(self._default_coordinates[self.Y_COLUMN])
        self._param_timestamps[self.X_COLUMN] = now
        self._param_timestamps[self.Y_COLUMN] = now

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            self.X_COLUMN,
            label="Vt + Vb",
            unit="V",
            get_cmd=self._get_vt_plus_vb_v,
            set_cmd=self._set_vt_plus_vb_v,
            vals=Numbers(*self._coordinate_ranges[self.X_COLUMN]),
        )

        self.add_parameter(
            self.Y_COLUMN,
            label="Vt - Vb",
            unit="V",
            get_cmd=self._get_vt_minus_vb_v,
            set_cmd=self._set_vt_minus_vb_v,
            vals=Numbers(*self._coordinate_ranges[self.Y_COLUMN]),
        )

        # Convenience parameters inferred from the sum/difference coordinates.
        self.add_parameter(
            "vt_v",
            label="Top-gate voltage",
            unit="V",
            get_cmd=self._get_vt_v,
            set_cmd=self._set_vt_v,
            vals=Numbers(*self._coordinate_ranges["vt_v"]),
        )

        self.add_parameter(
            "vb_v",
            label="Bottom-gate voltage",
            unit="V",
            get_cmd=self._get_vb_v,
            set_cmd=self._set_vb_v,
            vals=Numbers(*self._coordinate_ranges["vb_v"]),
        )

        self.add_parameter(
            "electronic_conductance_uS",
            label="Electronic conductance",
            unit="uS",
            get_cmd=partial(self._get_measurement, "electronic_conductance_uS"),
        )

        self.add_parameter(
            "proton_current_A",
            label="Proton current",
            unit="A",
            get_cmd=partial(self._get_measurement, "proton_current_A"),
        )

        # Diagnostic parameter showing how far the current query point is from the
        # nearest measured coordinate in the original data.
        self.add_parameter(
            "nearest_data_distance_v",
            label="Nearest measured-point distance in gate-space",
            unit="V",
            get_cmd=self._get_nearest_data_distance,
        )

    def _setup_interpolation(self) -> None:
        """
        Prepare interpolators for data-driven measurements.

        Strategy:
            1. Use RegularGridInterpolator if the coordinate pairs form a complete grid.
            2. Also prepare scattered interpolators as a robust fallback.
            3. If scipy is unavailable, fall back to nearest-point lookup with numpy.
        """
        self._grid_interpolators = {}
        self._linear_interpolators = {}
        self._nearest_interpolators = {}
        self._interp_mode = "none"

        if self._data is None or self._data.empty:
            return

        if not HAS_SCIPY:
            self._interp_mode = "nearest_lookup"
            return

        x_unique = np.sort(self._data[self.X_COLUMN].unique())
        y_unique = np.sort(self._data[self.Y_COLUMN].unique())
        expected_size = int(len(x_unique) * len(y_unique))
        actual_size = int(len(self._data))
        grid_candidate = expected_size > 0 and actual_size >= int(np.ceil(0.98 * expected_size))

        if grid_candidate:
            for col in self.DEPENDENT_COLUMNS:
                valid = self._data[[self.X_COLUMN, self.Y_COLUMN, col]].dropna()
                if valid.empty:
                    continue

                table = valid.pivot_table(
                    values=col,
                    index=self.X_COLUMN,
                    columns=self.Y_COLUMN,
                    aggfunc="mean",
                ).reindex(index=x_unique, columns=y_unique)

                if (
                    table.shape == (len(x_unique), len(y_unique))
                    and not table.isna().to_numpy().any()
                ):
                    try:
                        self._grid_interpolators[col] = RegularGridInterpolator(
                            (x_unique, y_unique),
                            table.to_numpy(dtype=float),
                            bounds_error=False,
                            fill_value=np.nan,
                        )
                    except Exception as exc:
                        warnings.warn(
                            f"Failed to build regular-grid interpolator for {col}: {exc}",
                            RuntimeWarning,
                        )

        for col in self.DEPENDENT_COLUMNS:
            z = self._data[col].to_numpy(dtype=float)
            mask = np.isfinite(z) & np.isfinite(self._points_norm).all(axis=1)
            if np.count_nonzero(mask) == 0:
                continue

            if np.count_nonzero(mask) >= 3:
                try:
                    self._linear_interpolators[col] = LinearNDInterpolator(
                        self._points_norm[mask],
                        z[mask],
                        fill_value=np.nan,
                    )
                except Exception as exc:
                    warnings.warn(
                        f"Failed to build scattered linear interpolator for {col}: {exc}",
                        RuntimeWarning,
                    )

            try:
                self._nearest_interpolators[col] = NearestNDInterpolator(
                    self._points_norm[mask],
                    z[mask],
                )
            except Exception as exc:
                warnings.warn(
                    f"Failed to build nearest-neighbor interpolator for {col}: {exc}",
                    RuntimeWarning,
                )

        if self._grid_interpolators and (self._linear_interpolators or self._nearest_interpolators):
            self._interp_mode = "hybrid"
        elif self._grid_interpolators:
            self._interp_mode = "grid"
        elif self._linear_interpolators:
            self._interp_mode = "scattered"
        elif self._nearest_interpolators:
            self._interp_mode = "nearest"
        else:
            self._interp_mode = "lookup"

    def _range(self, param_name: str) -> Tuple[float, float]:
        """Return the configured range for a parameter."""
        return self._coordinate_ranges.get(param_name, (-np.inf, np.inf))

    @staticmethod
    def _scalarize(value: Any) -> float:
        """Convert an interpolator return value into a scalar float."""
        arr = np.asarray(value)
        if arr.size == 0:
            return float("nan")
        return float(arr.reshape(-1)[0])

    def _normalize_point(self, x_value: float, y_value: float) -> Tuple[float, float]:
        """Normalize a point into the [0, 1] x [0, 1] box."""
        x_norm = (float(x_value) - self._norm_x_min) / self._norm_x_range
        y_norm = (float(y_value) - self._norm_y_min) / self._norm_y_range
        return x_norm, y_norm

    def _validate_internal_range(self, param_name: str, value: float) -> None:
        """
        Validate a value against the internally tracked coordinate range.

        This is especially important when setting vt_v or vb_v, because those setters
        update the underlying sum/difference coordinates directly.
        """
        low, high = self._range(param_name)
        tol = 1e-12 * max(1.0, abs(low), abs(high))
        if not np.isfinite(value):
            raise ValueError(f"{param_name} must be finite, got {value!r}")
        if value < low - tol or value > high + tol:
            raise ValueError(f"{param_name}={value} is outside the supported range [{low}, {high}]")

    def _check_rate_limit(self, param_name: str, new_value: float, timestamp: float) -> None:
        """Apply an optional sweep-rate limit if one has been configured."""
        max_rate = self._param_rates.get(param_name)
        if max_rate is None:
            return

        previous_timestamp = self._param_timestamps.get(param_name, timestamp)
        previous_value = self._param_values.get(param_name, new_value)
        dt = float(timestamp - previous_timestamp)
        if dt <= 0:
            return

        actual_rate = abs(float(new_value) - float(previous_value)) / dt
        if actual_rate > max_rate:
            raise ValueError(
                f"Sweep rate for {param_name} is {actual_rate:.6g} {self.parameters[param_name].unit}/s, "
                f"which exceeds the configured limit of {max_rate:.6g} "
                f"{self.parameters[param_name].unit}/s"
            )

    def set_max_sweep_rate(self, param_name: str, rate_per_second: Optional[float]) -> None:
        """
        Configure an optional sweep-rate limit for an independent parameter.

        Args:
            param_name: One of 'vt_plus_vb_v' or 'vt_minus_vb_v'.
            rate_per_second: Maximum allowed absolute rate in parameter-units per second.
                Use None to clear the limit.
        """
        if param_name not in (self.X_COLUMN, self.Y_COLUMN):
            raise ValueError(
                f"Sweep-rate limiting is only supported for {self.X_COLUMN!r} and {self.Y_COLUMN!r}"
            )

        if rate_per_second is None:
            self._param_rates.pop(param_name, None)
            return

        rate = float(rate_per_second)
        if rate <= 0 or not np.isfinite(rate):
            raise ValueError("rate_per_second must be a positive finite number")
        self._param_rates[param_name] = rate

    def _set_gate_coordinate(self, param_name: str, value: float) -> None:
        """Set one gate-space coordinate directly."""
        value = float(value)
        self._validate_internal_range(param_name, value)
        now = time.time()
        self._check_rate_limit(param_name, value, now)
        self._param_values[param_name] = value
        self._param_timestamps[param_name] = now

    def _set_gate_coordinates(self, vt_plus_vb_v: float, vt_minus_vb_v: float) -> None:
        """
        Atomically update both gate-space coordinates.

        This helper is used by vt_v and vb_v so that the derived parameter update
        remains internally consistent.
        """
        vt_plus_vb_v = float(vt_plus_vb_v)
        vt_minus_vb_v = float(vt_minus_vb_v)

        self._validate_internal_range(self.X_COLUMN, vt_plus_vb_v)
        self._validate_internal_range(self.Y_COLUMN, vt_minus_vb_v)

        now = time.time()
        self._check_rate_limit(self.X_COLUMN, vt_plus_vb_v, now)
        self._check_rate_limit(self.Y_COLUMN, vt_minus_vb_v, now)

        self._param_values[self.X_COLUMN] = vt_plus_vb_v
        self._param_values[self.Y_COLUMN] = vt_minus_vb_v
        self._param_timestamps[self.X_COLUMN] = now
        self._param_timestamps[self.Y_COLUMN] = now

    def set_top_bottom_gates(self, vt_v: float, vb_v: float) -> None:
        """
        Convenience method to set the inferred top and bottom gate voltages directly.
        """
        vt_v = float(vt_v)
        vb_v = float(vb_v)
        self._validate_internal_range("vt_v", vt_v)
        self._validate_internal_range("vb_v", vb_v)
        self._set_gate_coordinates(vt_plus_vb_v=vt_v + vb_v, vt_minus_vb_v=vt_v - vb_v)

    def get_top_bottom_gates(self) -> Dict[str, float]:
        """Return the inferred top- and bottom-gate voltages."""
        return {"vt_v": self._get_vt_v(), "vb_v": self._get_vb_v()}

    def _get_vt_plus_vb_v(self) -> float:
        """Get the current Vt+Vb coordinate."""
        return float(self._param_values.get(self.X_COLUMN, 0.0))

    def _set_vt_plus_vb_v(self, value: float) -> None:
        """Set the current Vt+Vb coordinate."""
        self._set_gate_coordinate(self.X_COLUMN, value)

    def _get_vt_minus_vb_v(self) -> float:
        """Get the current Vt-Vb coordinate."""
        return float(self._param_values.get(self.Y_COLUMN, 0.0))

    def _set_vt_minus_vb_v(self, value: float) -> None:
        """Set the current Vt-Vb coordinate."""
        self._set_gate_coordinate(self.Y_COLUMN, value)

    def _get_vt_v(self) -> float:
        """Return the inferred top-gate voltage."""
        return 0.5 * (self._get_vt_plus_vb_v() + self._get_vt_minus_vb_v())

    def _set_vt_v(self, value: float) -> None:
        """Set the inferred top-gate voltage while preserving the current bottom-gate voltage."""
        value = float(value)
        self._validate_internal_range("vt_v", value)
        current_vb = self._get_vb_v()
        self._set_gate_coordinates(
            vt_plus_vb_v=value + current_vb, vt_minus_vb_v=value - current_vb
        )

    def _get_vb_v(self) -> float:
        """Return the inferred bottom-gate voltage."""
        return 0.5 * (self._get_vt_plus_vb_v() - self._get_vt_minus_vb_v())

    def _set_vb_v(self, value: float) -> None:
        """Set the inferred bottom-gate voltage while preserving the current top-gate voltage."""
        value = float(value)
        self._validate_internal_range("vb_v", value)
        current_vt = self._get_vt_v()
        self._set_gate_coordinates(
            vt_plus_vb_v=current_vt + value, vt_minus_vb_v=current_vt - value
        )

    def _get_nearest_index(self, x_value: float, y_value: float) -> Optional[int]:
        """Return the index of the nearest measured coordinate."""
        if self._data is None or self._data.empty or self._points_raw.size == 0:
            return None
        diffs = self._points_raw - np.array([float(x_value), float(y_value)], dtype=float)
        distances2 = np.sum(diffs**2, axis=1)
        if distances2.size == 0:
            return None
        return int(np.nanargmin(distances2))

    def _get_nearest_data_distance(self) -> float:
        """Return the Euclidean distance to the nearest measured coordinate in gate-space."""
        idx = self._get_nearest_index(self._get_vt_plus_vb_v(), self._get_vt_minus_vb_v())
        if idx is None:
            return float("nan")
        point = self._points_raw[idx]
        current = np.array([self._get_vt_plus_vb_v(), self._get_vt_minus_vb_v()], dtype=float)
        return float(np.linalg.norm(point - current))

    def closest_measured_point(self) -> Dict[str, float]:
        """
        Return the nearest measured point and its recorded observables.

        This is useful for understanding whether the current readback is a true data point
        or an interpolation/extrapolation in gate-space.
        """
        idx = self._get_nearest_index(self._get_vt_plus_vb_v(), self._get_vt_minus_vb_v())
        if idx is None or self._data is None:
            return {}
        row = self._data.iloc[idx]
        return {
            self.X_COLUMN: float(row[self.X_COLUMN]),
            self.Y_COLUMN: float(row[self.Y_COLUMN]),
            "vt_v": float(row["vt_v"]),
            "vb_v": float(row["vb_v"]),
            "electronic_conductance_uS": float(row["electronic_conductance_uS"])
            if np.isfinite(row["electronic_conductance_uS"])
            else float("nan"),
            "proton_current_A": float(row["proton_current_A"])
            if np.isfinite(row["proton_current_A"])
            else float("nan"),
        }

    def _nearest_value(self, param_name: str, x_value: float, y_value: float) -> float:
        """Return the nearest available value for a dependent variable."""
        if self._data is None or self._data.empty or param_name not in self._data.columns:
            return float("nan")

        x_norm, y_norm = self._normalize_point(x_value, y_value)

        if HAS_SCIPY and param_name in self._nearest_interpolators:
            try:
                return self._scalarize(self._nearest_interpolators[param_name]((x_norm, y_norm)))
            except Exception:
                pass

        # Pure-numpy fallback.
        if self._points_norm.size == 0:
            return float("nan")

        diffs = self._points_norm - np.array([x_norm, y_norm], dtype=float)
        distances2 = np.sum(diffs**2, axis=1)
        for idx in np.argsort(distances2):
            candidate = self._data.iloc[int(idx)][param_name]
            if np.isfinite(candidate):
                return float(candidate)
        return float("nan")

    def _get_measurement(self, param_name: str) -> float:
        """
        Read a measured quantity from the map at the current gate-space coordinates.

        Preference order:
            1. regular-grid interpolation if available,
            2. scattered linear interpolation,
            3. nearest measured point.
        """
        if self._data is None or self._data.empty:
            return float("nan")

        x_value = self._get_vt_plus_vb_v()
        y_value = self._get_vt_minus_vb_v()

        if HAS_SCIPY and param_name in self._grid_interpolators:
            try:
                value = self._scalarize(self._grid_interpolators[param_name]((x_value, y_value)))
                if np.isfinite(value):
                    return value
            except Exception:
                pass

        if HAS_SCIPY and param_name in self._linear_interpolators:
            try:
                x_norm, y_norm = self._normalize_point(x_value, y_value)
                value = self._scalarize(self._linear_interpolators[param_name]((x_norm, y_norm)))
                if np.isfinite(value):
                    return value
            except Exception:
                pass

        return self._nearest_value(param_name, x_value, y_value)

    def measurement_limitations(self) -> str:
        """
        Return a concise statement of what this CSV does and does not support scientifically.
        """
        return (
            "This virtual instrument interpolates a post-processed 2D map of electronic "
            "conductance and proton current versus Vt+Vb and Vt-Vb. The file lacks raw "
            "metadata such as sweep chronology, source-drain bias, electrolyte/device "
            "context, and independent mechanistic confirmation. Therefore it can describe "
            "how the recorded observables vary across the mapped gate-space, but it cannot "
            "by itself prove a specific proton-transport mechanism or establish graphene "
            "hydrogenation."
        )

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification information."""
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
        """Create a snapshot with instrument state and data provenance."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = self.data_file
        snap["has_data"] = self._data is not None
        snap["raw_row_count"] = self._raw_row_count
        snap["unique_point_count"] = self._unique_point_count
        snap["interpolation_mode"] = self._interp_mode
        snap["coordinate_ranges"] = {
            key: [float(val[0]), float(val[1])] for key, val in self._coordinate_ranges.items()
        }
        snap["limitations"] = self.measurement_limitations()
        if self._data is not None:
            snap["data_shape"] = list(self._data.shape)
        return snap

"""
Auto-generated QCoDeS virtual instrument for
QDB-11I1RKMGG

This virtual device exposes displacement field E and filling factor nu as
controllable setpoints and returns interpolated longitudinal resistance R_xx
from a tabulated MoTe2/WSe2 moire-bilayer transport dataset.

The instrument also provides derived analysis parameters that quantify a
resistance feature near a configurable reference filling factor
(default: nu = 2), including its prominence, position, and width as a
function of E.
"""

import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d, LinearNDInterpolator, RegularGridInterpolator

    HAS_SCIPY = True
except ImportError:
    interp1d = None
    LinearNDInterpolator = None
    RegularGridInterpolator = None
    HAS_SCIPY = False


__all__ = [
    "Device_QDB_11I1RKMGG"
]


class Device_QDB_11I1RKMGG(
    DummyBase
):
    """
    Virtual quantum transport device for a MoTe2/WSe2 moire-bilayer dataset.

    Dataset:
        Tabulated longitudinal resistance R_xx (Ohm) indexed by displacement
        field E (V/nm) and filling factor nu.

    Main exposed parameters:
        - E: displacement field setpoint
        - nu: filling factor setpoint
        - R_xx: interpolated longitudinal resistance at the current (E, nu)

    Derived feature-analysis parameters:
        - feature_reference_nu: target filling factor for feature analysis
        - feature_search_halfwidth: search window around feature_reference_nu
        - analysis_window_E: averaging half-width in E used for feature analysis
        - feature_detection_threshold: minimum |prominence| to mark a feature as distinct
        - R_xx_at_reference_nu
        - feature_present
        - feature_sign
        - feature_prominence
        - feature_center_nu
        - feature_width_nu
        - feature_R_xx
        - feature_baseline_R_xx
    """

    CONTRIBUTION_ID = (
        'QDB-11I1RKMGG'
    )
    DEFAULT_DATA_FILE = r".data\QDB-11I1RKMGG_panel_a.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV file path. If omitted, the default dataset path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._raw_columns = []
        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rate_limits: Dict[str, float] = {}
        self._param_bounds: Dict[str, tuple] = {}

        self._feature_cache_key = None
        self._feature_cache_result: Dict[str, float] = {}

        self._interpolators: Dict[str, Any] = {}
        self._interp_mode = "none"

        self._points_norm = np.empty((0, 2), dtype=float)
        self._values: Dict[str, np.ndarray] = {}

        self._E_unique = np.array([], dtype=float)
        self._nu_unique = np.array([], dtype=float)

        self._E_min = -1.0
        self._E_max = 1.0
        self._nu_min = -10.0
        self._nu_max = 10.0
        self._R_min = 0.0
        self._R_max = 1.0
        self._R_std = 1.0
        self._E_span = 2.0
        self._nu_span = 20.0
        self._E_step_estimate = 0.01
        self._nu_step_estimate = 0.05
        self._E_scale = 1.0
        self._nu_scale = 1.0
        self._E_validator_bounds = (-1.0, 1.0)
        self._nu_validator_bounds = (-10.0, 10.0)

        self._load_data()
        self._derive_dataset_metadata()
        self._initialize_state()
        self._setup_interpolation()
        self._setup_parameters()

    @classmethod
    def _resolve_data_file(cls, data_file: str) -> str:
        """
        Resolve the data file path.

        Windows absolute paths are kept unchanged. Non-absolute paths are resolved
        relative to the directory containing this file.
        """
        raw = str(data_file)
        if re.match(r"^[A-Za-z]:[\\/]", raw):
            return raw

        path = Path(raw).expanduser()
        if path.is_absolute():
            return str(path)

        cwd_candidate = (Path.cwd() / path).resolve()
        if cwd_candidate.exists():
            return str(cwd_candidate)

        module_candidate = (Path(__file__).resolve().parent / path).resolve()
        return str(module_candidate)

    @staticmethod
    def _simplify_column_name(name: str) -> str:
        """Convert a column name to a simplified identifier for matching."""
        text = str(name).replace("\ufeff", "").strip()
        text = text.replace("\\nu", "nu").replace("ν", "nu")
        text = re.sub(r"\(.*?\)", "", text)
        text = text.lower()
        text = re.sub(r"[^a-z0-9]+", "", text)
        return text

    @classmethod
    def _standardize_columns(cls, data: pd.DataFrame) -> pd.DataFrame:
        """
        Rename dataset columns to canonical names: E, nu, R_xx.

        Raises:
            ValueError: If required columns cannot be identified.
        """
        rename_map: Dict[str, str] = {}
        used_targets = set()

        for col in data.columns:
            simple = cls._simplify_column_name(col)
            target = None

            if (
                simple in {"e", "electricfield", "displacementfield"}
                or simple.startswith("displacementfield")
                or simple.startswith("electricfield")
            ):
                target = "E"
            elif simple in {"nu", "fillingfactor"} or simple.startswith("nu"):
                target = "nu"
            elif "rxx" in simple or simple in {
                "longitudinalresistance",
                "resistancexx",
                "rhoxx",
            }:
                target = "R_xx"

            if target is not None and target not in used_targets:
                rename_map[col] = target
                used_targets.add(target)

        standardized = data.rename(columns=rename_map)

        missing = [col for col in ["E", "nu", "R_xx"] if col not in standardized.columns]
        if missing:
            raise ValueError(
                f"Could not identify required columns {missing} from input columns {list(data.columns)}"
            )

        standardized = standardized[["E", "nu", "R_xx"]].copy()
        for col in ["E", "nu", "R_xx"]:
            standardized[col] = pd.to_numeric(standardized[col], errors="coerce")

        standardized = standardized.replace([np.inf, -np.inf], np.nan).dropna()
        standardized = (
            standardized.groupby(["E", "nu"], as_index=False, sort=True)["R_xx"]
            .mean()
            .sort_values(["E", "nu"])
            .reset_index(drop=True)
        )

        return standardized

    def _load_data(self) -> None:
        """Load and sanitize the CSV dataset."""
        try:
            raw_data = pd.read_csv(self.data_file)
            self._raw_data = raw_data.copy()
            self._raw_columns = [str(c) for c in raw_data.columns]
            self._data = self._standardize_columns(raw_data)

            if self._data.empty:
                warnings.warn(
                    f"Loaded data file {self.data_file}, but no valid rows remained after cleaning.",
                    RuntimeWarning,
                )
                self._data = None
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will operate with NaN outputs.",
                RuntimeWarning,
            )
            self._data = None
        except Exception as exc:
            warnings.warn(
                f"Failed to load data from {self.data_file}: {exc}. "
                f"Instrument will operate with NaN outputs.",
                RuntimeWarning,
            )
            self._data = None

    @staticmethod
    def _median_step(values: np.ndarray, default: float) -> float:
        """Estimate a characteristic spacing from sorted unique values."""
        arr = np.unique(np.asarray(values, dtype=float))
        arr = arr[np.isfinite(arr)]
        if arr.size < 2:
            return float(default)

        diffs = np.diff(np.sort(arr))
        diffs = diffs[np.isfinite(diffs) & (diffs > 0)]
        if diffs.size == 0:
            return float(default)

        return float(np.median(diffs))

    @staticmethod
    def _expanded_bounds(vmin: float, vmax: float, min_span: float) -> tuple:
        """Create a validator-safe interval, expanding zero-width ranges if needed."""
        if not np.isfinite(vmin) or not np.isfinite(vmax):
            return (-1.0e12, 1.0e12)

        if vmax > vmin:
            return (float(vmin), float(vmax))

        half_span = max(abs(min_span), abs(vmin) * 0.01, 1.0e-9)
        return (float(vmin - half_span), float(vmax + half_span))

    @staticmethod
    def _finite_mean(values: np.ndarray) -> float:
        """Mean of finite values, or NaN if none are finite."""
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float("nan")
        return float(np.mean(arr))

    @staticmethod
    def _float_or_nan(value: Any) -> float:
        """Convert a scalar-like object to float, returning NaN on failure."""
        try:
            arr = np.asarray(value)
            if arr.size == 0:
                return float("nan")
            return float(arr.reshape(-1)[0])
        except Exception:
            return float("nan")

    @staticmethod
    def _clip(value: float, lower: float, upper: float) -> float:
        """Clip a scalar to the provided interval."""
        if lower > upper:
            lower, upper = upper, lower
        return float(min(max(value, lower), upper))

    def _derive_dataset_metadata(self) -> None:
        """Derive ranges, step sizes, and normalization factors from the loaded data."""
        if self._data is not None and not self._data.empty:
            E_vals = self._data["E"].to_numpy(dtype=float)
            nu_vals = self._data["nu"].to_numpy(dtype=float)
            r_vals = self._data["R_xx"].to_numpy(dtype=float)

            finite_E = E_vals[np.isfinite(E_vals)]
            finite_nu = nu_vals[np.isfinite(nu_vals)]
            finite_R = r_vals[np.isfinite(r_vals)]

            if finite_E.size > 0:
                self._E_min = float(np.min(finite_E))
                self._E_max = float(np.max(finite_E))
                self._E_unique = np.unique(finite_E)
            if finite_nu.size > 0:
                self._nu_min = float(np.min(finite_nu))
                self._nu_max = float(np.max(finite_nu))
                self._nu_unique = np.unique(finite_nu)
            if finite_R.size > 0:
                self._R_min = float(np.min(finite_R))
                self._R_max = float(np.max(finite_R))
                self._R_std = float(np.std(finite_R))
                if not np.isfinite(self._R_std) or self._R_std <= 0:
                    self._R_std = max(abs(self._R_max - self._R_min), 1.0)

        self._E_span = max(self._E_max - self._E_min, 0.0)
        self._nu_span = max(self._nu_max - self._nu_min, 0.0)

        self._E_step_estimate = self._median_step(
            self._E_unique, default=max(self._E_span / 100.0, 0.01)
        )
        self._nu_step_estimate = self._median_step(
            self._nu_unique, default=max(self._nu_span / 100.0, 0.05)
        )

        self._E_scale = self._E_span if self._E_span > 0 else 1.0
        self._nu_scale = self._nu_span if self._nu_span > 0 else 1.0

        self._E_validator_bounds = self._expanded_bounds(
            self._E_min, self._E_max, self._E_step_estimate
        )
        self._nu_validator_bounds = self._expanded_bounds(
            self._nu_min, self._nu_max, self._nu_step_estimate
        )

    def _initialize_state(self) -> None:
        """Initialize parameter storage, defaults, and validator bounds."""
        if self._E_unique.size > 0:
            default_E = float(np.median(self._E_unique))
        else:
            default_E = 0.0

        if np.isfinite(self._nu_min) and np.isfinite(self._nu_max):
            default_reference_nu = self._clip(2.0, self._nu_min, self._nu_max)
        else:
            default_reference_nu = 2.0

        default_nu = default_reference_nu

        search_halfwidth_max = max(self._nu_span, 10.0 * self._nu_step_estimate, 0.5)
        analysis_window_max = max(self._E_span, 10.0 * self._E_step_estimate, 1.0e-4)
        threshold_max = max(
            1.0e9,
            100.0 * max(abs(self._R_max - self._R_min), abs(self._R_std), 1.0),
        )

        default_search_halfwidth = min(
            max(5.0 * self._nu_step_estimate, 0.15),
            max(self._nu_span / 4.0, 0.15),
        )
        default_analysis_window = min(
            max(
                2.0 * self._E_step_estimate, 0.01 * max(self._E_span, self._E_step_estimate), 1.0e-4
            ),
            analysis_window_max,
        )
        default_threshold = max(
            25.0,
            0.05 * max(self._R_std, 1.0),
            0.01 * max(abs(self._R_max - self._R_min), 1.0),
        )

        self._param_values = {
            "E": float(default_E),
            "nu": float(default_nu),
            "feature_reference_nu": float(default_reference_nu),
            "feature_search_halfwidth": float(default_search_halfwidth),
            "analysis_window_E": float(default_analysis_window),
            "feature_detection_threshold": float(default_threshold),
        }

        now = time.time()
        self._param_timestamps = {name: now for name in self._param_values}
        self._param_rate_limits = {}

        self._param_bounds = {
            "E": self._E_validator_bounds,
            "nu": self._nu_validator_bounds,
            "feature_reference_nu": self._nu_validator_bounds,
            "feature_search_halfwidth": (1.0e-6, float(search_halfwidth_max)),
            "analysis_window_E": (0.0, float(analysis_window_max)),
            "feature_detection_threshold": (0.0, float(threshold_max)),
        }

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "E",
            label="Displacement field E",
            unit="V/nm",
            get_cmd=self.get_E,
            set_cmd=self.set_E,
            vals=Numbers(*self._param_bounds["E"]),
        )

        self.add_parameter(
            "nu",
            label="Filling factor ν",
            unit="",
            get_cmd=self.get_nu,
            set_cmd=self.set_nu,
            vals=Numbers(*self._param_bounds["nu"]),
        )

        self.add_parameter(
            "R_xx",
            label="Longitudinal resistance R_xx",
            unit="Ohm",
            get_cmd=self._get_R_xx,
        )

        self.add_parameter(
            "feature_reference_nu",
            label="Reference filling factor for feature analysis",
            unit="",
            get_cmd=lambda name="feature_reference_nu": self._get_param_value(name),
            set_cmd=lambda value, name="feature_reference_nu": self._set_param_value(name, value),
            vals=Numbers(*self._param_bounds["feature_reference_nu"]),
        )

        self.add_parameter(
            "feature_search_halfwidth",
            label="Feature-search half-width in ν",
            unit="",
            get_cmd=lambda name="feature_search_halfwidth": self._get_param_value(name),
            set_cmd=lambda value, name="feature_search_halfwidth": self._set_param_value(
                name, value
            ),
            vals=Numbers(*self._param_bounds["feature_search_halfwidth"]),
        )

        self.add_parameter(
            "analysis_window_E",
            label="Feature-analysis averaging half-width in E",
            unit="V/nm",
            get_cmd=lambda name="analysis_window_E": self._get_param_value(name),
            set_cmd=lambda value, name="analysis_window_E": self._set_param_value(name, value),
            vals=Numbers(*self._param_bounds["analysis_window_E"]),
        )

        self.add_parameter(
            "feature_detection_threshold",
            label="Feature detection threshold",
            unit="Ohm",
            get_cmd=lambda name="feature_detection_threshold": self._get_param_value(name),
            set_cmd=lambda value, name="feature_detection_threshold": self._set_param_value(
                name, value
            ),
            vals=Numbers(*self._param_bounds["feature_detection_threshold"]),
        )

        self.add_parameter(
            "R_xx_at_reference_nu",
            label="R_xx at feature reference ν",
            unit="Ohm",
            get_cmd=self._get_R_xx_at_reference_nu,
        )

        self.add_parameter(
            "feature_present",
            label="Distinct feature present near reference ν",
            unit="",
            get_cmd=self._get_feature_present,
        )

        self.add_parameter(
            "feature_sign",
            label="Feature sign (+1 peak, -1 dip)",
            unit="",
            get_cmd=self._get_feature_sign,
        )

        self.add_parameter(
            "feature_prominence",
            label="Feature prominence relative to local baseline",
            unit="Ohm",
            get_cmd=self._get_feature_prominence,
        )

        self.add_parameter(
            "feature_center_nu",
            label="Feature center ν",
            unit="",
            get_cmd=self._get_feature_center_nu,
        )

        self.add_parameter(
            "feature_width_nu",
            label="Feature width in ν",
            unit="",
            get_cmd=self._get_feature_width_nu,
        )

        self.add_parameter(
            "feature_R_xx",
            label="R_xx at feature center",
            unit="Ohm",
            get_cmd=self._get_feature_R_xx,
        )

        self.add_parameter(
            "feature_baseline_R_xx",
            label="Local baseline R_xx at feature center",
            unit="Ohm",
            get_cmd=self._get_feature_baseline_R_xx,
        )

    def _get_param_value(self, param_name: str) -> float:
        """Return the current stored value of a settable parameter."""
        return float(self._param_values[param_name])

    def _set_param_value(self, param_name: str, value: float) -> None:
        """
        Set a parameter with range validation and optional sweep-rate limiting.
        """
        numeric_value = float(value)
        if not np.isfinite(numeric_value):
            raise ValueError(f"Parameter {param_name} must be finite; got {value!r}")

        if param_name in self._param_bounds:
            lower, upper = self._param_bounds[param_name]
            if numeric_value < lower or numeric_value > upper:
                raise ValueError(
                    f"Value {numeric_value} for {param_name} is outside allowed range "
                    f"[{lower}, {upper}]"
                )

        if param_name in self._param_rate_limits:
            current_time = time.time()
            previous_time = self._param_timestamps.get(param_name, current_time)
            previous_value = self._param_values.get(param_name, numeric_value)
            elapsed = current_time - previous_time
            if elapsed > 0:
                actual_rate = abs(numeric_value - previous_value) / elapsed
                max_rate = self._param_rate_limits[param_name]
                if actual_rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {actual_rate:.6g}/s exceeds maximum allowed rate "
                        f"{max_rate:.6g}/s for parameter {param_name}"
                    )
            self._param_timestamps[param_name] = current_time
        else:
            self._param_timestamps[param_name] = time.time()

        self._param_values[param_name] = numeric_value
        self._feature_cache_key = None

    def get_E(self) -> float:
        """Get the current displacement field setpoint."""
        return self._get_param_value("E")

    def set_E(self, value: float) -> None:
        """Set the displacement field setpoint."""
        self._set_param_value("E", value)

    def get_nu(self) -> float:
        """Get the current filling-factor setpoint."""
        return self._get_param_value("nu")

    def set_nu(self, value: float) -> None:
        """Set the filling-factor setpoint."""
        self._set_param_value("nu", value)

    def _normalize_points(self, E_values: np.ndarray, nu_values: np.ndarray) -> np.ndarray:
        """Normalize (E, nu) coordinates for numerically stable scattered interpolation."""
        E_arr = np.asarray(E_values, dtype=float)
        nu_arr = np.asarray(nu_values, dtype=float)
        E_norm = (E_arr - self._E_min) / self._E_scale
        nu_norm = (nu_arr - self._nu_min) / self._nu_scale
        return np.column_stack([E_norm, nu_norm])

    def _normalize_query(self, E_value: float, nu_value: float) -> np.ndarray:
        """Normalize a single (E, nu) query point."""
        return self._normalize_points(
            np.array([E_value], dtype=float), np.array([nu_value], dtype=float)
        )[0]

    def _setup_interpolation(self) -> None:
        """
        Prepare interpolation for R_xx(E, nu).

        Modes:
            - regular: RegularGridInterpolator for near-complete grids
            - scattered: LinearNDInterpolator for scattered 2D data
            - 1d_E / 1d_nu: interp1d for degenerate one-dimensional cases
            - none: no SciPy interpolator available; fallback uses IDW/nearest
        """
        self._interpolators = {}
        self._interp_mode = "none"

        if self._data is None or self._data.empty:
            return

        E_vals = self._data["E"].to_numpy(dtype=float)
        nu_vals = self._data["nu"].to_numpy(dtype=float)
        r_vals = self._data["R_xx"].to_numpy(dtype=float)

        finite_mask = np.isfinite(E_vals) & np.isfinite(nu_vals) & np.isfinite(r_vals)
        if not np.any(finite_mask):
            return

        E_vals = E_vals[finite_mask]
        nu_vals = nu_vals[finite_mask]
        r_vals = r_vals[finite_mask]

        self._points_norm = self._normalize_points(E_vals, nu_vals)
        self._values["R_xx"] = r_vals

        unique_E = np.unique(E_vals)
        unique_nu = np.unique(nu_vals)

        if not HAS_SCIPY:
            return

        try:
            if unique_E.size == 1 and unique_nu.size > 1:
                curve = self._data.sort_values("nu")
                nu_curve = curve["nu"].to_numpy(dtype=float)
                r_curve = curve["R_xx"].to_numpy(dtype=float)
                self._interpolators["R_xx"] = interp1d(
                    nu_curve,
                    r_curve,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                )
                self._interp_mode = "1d_nu"
                return

            if unique_nu.size == 1 and unique_E.size > 1:
                curve = self._data.sort_values("E")
                E_curve = curve["E"].to_numpy(dtype=float)
                r_curve = curve["R_xx"].to_numpy(dtype=float)
                self._interpolators["R_xx"] = interp1d(
                    E_curve,
                    r_curve,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                )
                self._interp_mode = "1d_E"
                return

            expected_grid_size = unique_E.size * unique_nu.size
            grid_density = len(self._data) / expected_grid_size if expected_grid_size > 0 else 0.0

            if unique_E.size > 1 and unique_nu.size > 1 and grid_density >= 0.95:
                pivot = (
                    self._data.pivot_table(
                        values="R_xx",
                        index="E",
                        columns="nu",
                        aggfunc="mean",
                    )
                    .sort_index()
                    .sort_index(axis=1)
                )

                grid_E = pivot.index.to_numpy(dtype=float)
                grid_nu = pivot.columns.to_numpy(dtype=float)
                grid_r = pivot.to_numpy(dtype=float)

                finite_fraction = np.count_nonzero(np.isfinite(grid_r)) / grid_r.size
                if finite_fraction >= 0.9:
                    self._interpolators["R_xx"] = RegularGridInterpolator(
                        (grid_E, grid_nu),
                        grid_r,
                        method="linear",
                        bounds_error=False,
                        fill_value=np.nan,
                    )
                    self._interp_mode = "regular"
                    return

            if self._points_norm.shape[0] >= 3:
                self._interpolators["R_xx"] = LinearNDInterpolator(
                    self._points_norm,
                    r_vals,
                    fill_value=np.nan,
                )
                self._interp_mode = "scattered"
                return

        except Exception as exc:
            warnings.warn(
                f"Interpolation setup fell back to IDW/nearest mode due to: {exc}",
                RuntimeWarning,
            )
            self._interpolators = {}
            self._interp_mode = "none"

    def _idw_fallback(self, param_name: str, E_value: float, nu_value: float) -> float:
        """
        Inverse-distance-weighted fallback interpolation using normalized coordinates.

        This also acts as a nearest-neighbor fallback when the query lies outside the
        convex hull of the data.
        """
        values = self._values.get(param_name)
        if values is None or values.size == 0 or self._points_norm.size == 0:
            return float("nan")

        query = self._normalize_query(E_value, nu_value)
        distances = np.linalg.norm(self._points_norm - query[None, :], axis=1)

        mask = np.isfinite(distances) & np.isfinite(values)
        if not np.any(mask):
            return float("nan")

        distances = distances[mask]
        values = values[mask]

        zero_mask = distances <= 1.0e-15
        if np.any(zero_mask):
            return float(values[np.argmax(zero_mask)])

        k = min(8, distances.size)
        nearest_idx = np.argpartition(distances, k - 1)[:k]

        nearest_distances = distances[nearest_idx]
        nearest_values = values[nearest_idx]
        weights = 1.0 / np.maximum(nearest_distances, 1.0e-12) ** 2

        return float(np.sum(weights * nearest_values) / np.sum(weights))

    def _evaluate_R_xx(
        self, E_value: float, nu_value: float, use_nearest_fallback: bool = True
    ) -> float:
        """Evaluate interpolated R_xx at the requested (E, nu) point."""
        if self._data is None or self._data.empty:
            return float("nan")

        interpolator = self._interpolators.get("R_xx")
        value = float("nan")

        try:
            if interpolator is not None:
                if self._interp_mode == "1d_nu":
                    value = self._float_or_nan(interpolator(float(nu_value)))
                elif self._interp_mode == "1d_E":
                    value = self._float_or_nan(interpolator(float(E_value)))
                elif self._interp_mode == "regular":
                    value = self._float_or_nan(interpolator((float(E_value), float(nu_value))))
                elif self._interp_mode == "scattered":
                    query = self._normalize_query(float(E_value), float(nu_value))
                    value = self._float_or_nan(interpolator(query))
        except Exception:
            value = float("nan")

        if not np.isfinite(value) and use_nearest_fallback:
            value = self._idw_fallback("R_xx", float(E_value), float(nu_value))

        return float(value)

    def _get_R_xx(self) -> float:
        """Return interpolated longitudinal resistance at the current setpoints."""
        return self._evaluate_R_xx(
            self._param_values["E"], self._param_values["nu"], use_nearest_fallback=True
        )

    def _get_R_xx_at_reference_nu(self) -> float:
        """Return interpolated R_xx at the current E and the feature reference ν."""
        analysis = self._get_feature_analysis()
        return float(analysis.get("R_xx_at_reference_nu", np.nan))

    def _mean_trace_around_E(
        self, E_target: float, nu_grid: np.ndarray, analysis_window_E: float
    ) -> tuple:
        """
        Build an averaged R_xx(nu) trace around a target E by averaging several
        nearby interpolated E slices.
        """
        if analysis_window_E <= 0:
            E_samples = np.array([E_target], dtype=float)
        else:
            E_offsets = np.linspace(-analysis_window_E, analysis_window_E, 5)
            E_samples = np.clip(E_target + E_offsets, self._E_min, self._E_max)
            E_samples = np.unique(np.asarray(E_samples, dtype=float))

        traces = []
        for E_sample in E_samples:
            trace = np.array(
                [
                    self._evaluate_R_xx(E_sample, nu_val, use_nearest_fallback=True)
                    for nu_val in nu_grid
                ],
                dtype=float,
            )
            traces.append(trace)

        stacked = np.vstack(traces)
        with np.errstate(invalid="ignore"):
            mean_trace = np.nanmean(stacked, axis=0)
        valid_counts = np.sum(np.isfinite(stacked), axis=0)

        return mean_trace, valid_counts

    def _analyze_feature_at_E(
        self,
        E_target: float,
        reference_nu: Optional[float] = None,
        search_halfwidth: Optional[float] = None,
        analysis_window_E: Optional[float] = None,
        threshold: Optional[float] = None,
    ) -> Dict[str, float]:
        """
        Analyze a resistance feature near a reference filling factor at a given E.

        The metric is derived from a local baseline-subtracted trace R_xx(nu) and
        reports the strongest deviation within the search window around reference_nu.
        """
        if reference_nu is None:
            reference_nu = self._param_values["feature_reference_nu"]
        if search_halfwidth is None:
            search_halfwidth = self._param_values["feature_search_halfwidth"]
        if analysis_window_E is None:
            analysis_window_E = self._param_values["analysis_window_E"]
        if threshold is None:
            threshold = self._param_values["feature_detection_threshold"]

        result = {
            "R_xx_at_reference_nu": self._evaluate_R_xx(
                E_target, reference_nu, use_nearest_fallback=True
            ),
            "feature_present": 0.0,
            "feature_sign": 0.0,
            "feature_prominence": float("nan"),
            "feature_center_nu": float("nan"),
            "feature_width_nu": float("nan"),
            "feature_R_xx": float("nan"),
            "feature_baseline_R_xx": float("nan"),
        }

        if self._data is None or self._data.empty:
            return result

        search_halfwidth = max(float(search_halfwidth), 1.0e-6)
        analysis_window_E = max(float(analysis_window_E), 0.0)
        threshold = max(float(threshold), 0.0)

        local_halfwidth_nu = min(
            max(2.5 * search_halfwidth, 8.0 * self._nu_step_estimate),
            max(self._nu_span / 2.0, search_halfwidth),
        )

        nu_lo = max(self._nu_min, float(reference_nu) - local_halfwidth_nu)
        nu_hi = min(self._nu_max, float(reference_nu) + local_halfwidth_nu)
        if not np.isfinite(nu_lo) or not np.isfinite(nu_hi) or nu_hi <= nu_lo:
            return result

        nu_resolution = max(self._nu_step_estimate / 2.0, search_halfwidth / 60.0, 1.0e-4)
        num_points = int(np.clip(np.ceil((nu_hi - nu_lo) / nu_resolution) + 1, 201, 801))
        nu_grid = np.linspace(nu_lo, nu_hi, num_points)

        trace, valid_counts = self._mean_trace_around_E(E_target, nu_grid, analysis_window_E)
        finite = np.isfinite(trace) & (valid_counts > 0)
        if np.count_nonzero(finite) < 11:
            return result

        search_mask = finite & (np.abs(nu_grid - reference_nu) <= search_halfwidth)
        if np.count_nonzero(search_mask) < 3:
            return result

        left_mask = finite & (nu_grid >= nu_lo) & (nu_grid <= reference_nu - 0.6 * search_halfwidth)
        right_mask = (
            finite & (nu_grid <= nu_hi) & (nu_grid >= reference_nu + 0.6 * search_halfwidth)
        )

        if np.count_nonzero(left_mask) >= 3 and np.count_nonzero(right_mask) >= 3:
            left_center = self._finite_mean(nu_grid[left_mask])
            right_center = self._finite_mean(nu_grid[right_mask])
            left_mean = self._finite_mean(trace[left_mask])
            right_mean = self._finite_mean(trace[right_mask])

            if (
                np.isfinite(left_center)
                and np.isfinite(right_center)
                and abs(right_center - left_center) > 0
            ):
                slope = (right_mean - left_mean) / (right_center - left_center)
                baseline = left_mean + slope * (nu_grid - left_center)
            else:
                baseline = np.full_like(
                    trace, self._finite_mean([left_mean, right_mean]), dtype=float
                )
        elif np.count_nonzero(left_mask) >= 3:
            baseline = np.full_like(trace, self._finite_mean(trace[left_mask]), dtype=float)
        elif np.count_nonzero(right_mask) >= 3:
            baseline = np.full_like(trace, self._finite_mean(trace[right_mask]), dtype=float)
        else:
            outer_mask = finite & (~search_mask)
            if np.count_nonzero(outer_mask) < 3:
                outer_mask = finite
            baseline = np.full_like(trace, self._finite_mean(trace[outer_mask]), dtype=float)

        deviation = trace - baseline
        candidate_indices = np.where(search_mask & np.isfinite(deviation))[0]
        if candidate_indices.size == 0:
            return result

        best_idx = candidate_indices[int(np.nanargmax(np.abs(deviation[candidate_indices])))]
        prominence = float(deviation[best_idx])
        sign = 0.0
        if np.isfinite(prominence) and prominence > 0:
            sign = 1.0
        elif np.isfinite(prominence) and prominence < 0:
            sign = -1.0

        center_nu = float(nu_grid[best_idx])
        feature_rxx = float(trace[best_idx])
        baseline_rxx = float(baseline[best_idx])

        width_nu = float("nan")
        abs_prominence = abs(prominence) if np.isfinite(prominence) else float("nan")
        if np.isfinite(abs_prominence) and abs_prominence > 0 and sign != 0:
            signed_deviation = sign * deviation
            half_level = 0.5 * abs_prominence
            width_mask = np.isfinite(signed_deviation) & (signed_deviation >= half_level)

            left_idx = best_idx
            while left_idx - 1 >= 0 and width_mask[left_idx - 1]:
                left_idx -= 1

            right_idx = best_idx
            while right_idx + 1 < len(width_mask) and width_mask[right_idx + 1]:
                right_idx += 1

            if right_idx > left_idx:
                width_nu = float(nu_grid[right_idx] - nu_grid[left_idx])
            else:
                width_nu = float(
                    max(self._nu_step_estimate, (nu_hi - nu_lo) / max(len(nu_grid) - 1, 1))
                )

        boundary_margin = max(self._nu_step_estimate, 0.1 * search_halfwidth)
        boundary_limited = (
            center_nu <= reference_nu - search_halfwidth + boundary_margin
            or center_nu >= reference_nu + search_halfwidth - boundary_margin
        )

        present = (
            1.0
            if np.isfinite(abs_prominence) and abs_prominence >= threshold and not boundary_limited
            else 0.0
        )

        result.update(
            {
                "feature_present": float(present),
                "feature_sign": float(sign),
                "feature_prominence": float(prominence),
                "feature_center_nu": float(center_nu),
                "feature_width_nu": float(width_nu),
                "feature_R_xx": float(feature_rxx),
                "feature_baseline_R_xx": float(baseline_rxx),
            }
        )
        return result

    def _get_feature_analysis(self) -> Dict[str, float]:
        """Return cached feature-analysis results for the current parameter state."""
        key = tuple(
            round(float(self._param_values[name]), 12)
            for name in (
                "E",
                "feature_reference_nu",
                "feature_search_halfwidth",
                "analysis_window_E",
                "feature_detection_threshold",
            )
        )
        if key != self._feature_cache_key:
            self._feature_cache_result = self._analyze_feature_at_E(
                E_target=self._param_values["E"]
            )
            self._feature_cache_key = key
        return self._feature_cache_result

    def _get_feature_metric(self, key: str) -> float:
        """Helper to retrieve one numeric feature-analysis metric."""
        analysis = self._get_feature_analysis()
        default = 0.0 if key in {"feature_present", "feature_sign"} else float("nan")
        return float(analysis.get(key, default))

    def _get_feature_present(self) -> float:
        """Return 1 if a distinct feature is detected near the reference ν, else 0."""
        return self._get_feature_metric("feature_present")

    def _get_feature_sign(self) -> float:
        """Return +1 for peak-like, -1 for dip-like, 0 if indeterminate."""
        return self._get_feature_metric("feature_sign")

    def _get_feature_prominence(self) -> float:
        """Return the feature prominence in Ohm relative to a local baseline."""
        return self._get_feature_metric("feature_prominence")

    def _get_feature_center_nu(self) -> float:
        """Return the ν position of the strongest local feature near the reference ν."""
        return self._get_feature_metric("feature_center_nu")

    def _get_feature_width_nu(self) -> float:
        """Return the approximate width of the detected feature in ν."""
        return self._get_feature_metric("feature_width_nu")

    def _get_feature_R_xx(self) -> float:
        """Return the resistance at the detected feature center."""
        return self._get_feature_metric("feature_R_xx")

    def _get_feature_baseline_R_xx(self) -> float:
        """Return the local baseline resistance at the detected feature center."""
        return self._get_feature_metric("feature_baseline_R_xx")

    def analyze_feature_across_E(
        self,
        num_E: Optional[int] = None,
        E_values: Optional[np.ndarray] = None,
    ) -> pd.DataFrame:
        """
        Evaluate feature metrics across the sampled E range.

        Args:
            num_E: Number of evenly spaced E points to analyze if E_values is not supplied.
                   If omitted, unique dataset E values are used when there are not too many.
            E_values: Optional array-like explicit E values to analyze.

        Returns:
            A pandas DataFrame with columns:
                E, R_xx_at_reference_nu, feature_present, feature_sign,
                feature_prominence, feature_center_nu, feature_width_nu,
                feature_R_xx, feature_baseline_R_xx
        """
        columns = [
            "E",
            "R_xx_at_reference_nu",
            "feature_present",
            "feature_sign",
            "feature_prominence",
            "feature_center_nu",
            "feature_width_nu",
            "feature_R_xx",
            "feature_baseline_R_xx",
        ]

        if self._data is None or self._data.empty:
            return pd.DataFrame(columns=columns)

        if E_values is None:
            if num_E is None:
                if self._E_unique.size > 0 and self._E_unique.size <= 201:
                    E_values = self._E_unique
                else:
                    E_values = np.linspace(self._E_min, self._E_max, 201)
            else:
                num_E = max(int(num_E), 1)
                E_values = np.linspace(self._E_min, self._E_max, num_E)

        E_values = np.asarray(E_values, dtype=float)
        E_values = E_values[np.isfinite(E_values)]

        rows = []
        for E_val in E_values:
            metrics = self._analyze_feature_at_E(float(E_val))
            row = {"E": float(E_val)}
            row.update(metrics)
            rows.append(row)

        return pd.DataFrame(rows, columns=columns)

    def summarize_feature_across_E(self, num_E: Optional[int] = None) -> str:
        """
        Generate a compact textual summary of the ν≈reference feature across E.
        """
        df = self.analyze_feature_across_E(num_E=num_E)
        reference_nu = self._param_values["feature_reference_nu"]
        threshold = self._param_values["feature_detection_threshold"]

        if df.empty:
            return "No data available for feature analysis."

        finite_prom = df[np.isfinite(df["feature_prominence"])]
        if finite_prom.empty:
            return (
                f"Unable to evaluate the feature near ν≈{reference_nu:.3g}; "
                f"the interpolated trace does not provide finite prominence values."
            )

        detected = finite_prom[finite_prom["feature_present"] > 0.5]

        if detected.empty:
            idx = finite_prom["feature_prominence"].abs().idxmax()
            strongest = finite_prom.loc[idx]
            return (
                f"No distinct feature above {threshold:.3g} Ohm is detected near ν≈{reference_nu:.3g} "
                f"across the sampled E range. The strongest local deviation is "
                f"{abs(strongest['feature_prominence']):.3g} Ohm at "
                f"E={strongest['E']:.4g} V/nm near ν={strongest['feature_center_nu']:.4g}."
            )

        abs_prom = detected["feature_prominence"].abs()
        strongest_idx = abs_prom.idxmax()
        strongest = detected.loc[strongest_idx]

        width_finite = detected[np.isfinite(detected["feature_width_nu"])]["feature_width_nu"]
        if width_finite.empty:
            width_text = "its width is not reliably resolved"
        else:
            width_text = (
                f"its width spans roughly {width_finite.min():.3g} to {width_finite.max():.3g} in ν"
            )

        if len(detected) >= 2 and np.ptp(detected["E"].to_numpy(dtype=float)) > 0:
            slope = np.polyfit(
                detected["E"].to_numpy(dtype=float),
                abs_prom.to_numpy(dtype=float),
                1,
            )[0]
            if slope > 0:
                trend_text = "Overall, the feature tends to strengthen with increasing E."
            elif slope < 0:
                trend_text = "Overall, the feature tends to weaken with increasing E."
            else:
                trend_text = "Overall, the feature is approximately E-independent."
        else:
            trend_text = "The E-dependence is limited by sparse sampling."

        return (
            f"A distinct feature is detected near ν≈{reference_nu:.3g} over "
            f"E≈{detected['E'].min():.4g} to {detected['E'].max():.4g} V/nm. "
            f"Its absolute prominence spans roughly {abs_prom.min():.3g} to {abs_prom.max():.3g} Ohm, "
            f"{width_text}, and the strongest feature occurs at "
            f"E={strongest['E']:.4g} V/nm near ν={strongest['feature_center_nu']:.4g}. "
            f"{trend_text}"
        )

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
        """Extend the QCoDeS snapshot with dataset metadata."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["raw_columns"] = list(self._raw_columns)
        snap["interpolation_mode"] = self._interp_mode
        snap["E_range"] = [float(self._E_min), float(self._E_max)]
        snap["nu_range"] = [float(self._nu_min), float(self._nu_max)]

        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
            snap["data_points"] = int(len(self._data))

        return snap

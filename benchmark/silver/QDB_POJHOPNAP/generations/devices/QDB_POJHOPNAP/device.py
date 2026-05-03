"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-POJHOPNAP.

This instrument represents an analysis-ready 2D cryogenic MFM / low-temperature AFM
map with lateral scan indices (x_index, y_index) and a derived signal
delta_dzfz_pn_per_um. The x/y coordinates are scan indices rather than calibrated
length units, so they should be interpreted as image coordinates.
"""

import math
import time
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
    LinearNDInterpolator = None
    NearestNDInterpolator = None
    RegularGridInterpolator = None
    HAS_SCIPY = False


class Device_QDB_POJHOPNAP(DummyBase):
    """
    Virtual QCoDeS instrument for a 2 K delta_dzfz spatial map.

    Core data columns:
        - x_index
        - y_index
        - delta_dzfz_pn_per_um

    Exposed controls:
        - x_index
        - y_index
        - contrast_outer_fraction

    Exposed measurements:
        - delta_dzfz_pn_per_um
        - delta_dzfz_n_per_m
        - temperature_k
        - extended_contrast_dx_pn_per_um
        - extended_contrast_dy_pn_per_um
        - extended_contrast_magnitude_pn_per_um
        - extended_contrast_angle_deg
        - extended_contrast_to_mad_ratio

    The contrast parameters summarize broad spatial contrast by comparing outer
    low-index and high-index regions along x and y. Positive dx means the high-x
    outer region has a larger median signal than the low-x outer region. Positive
    dy means the high-y outer region has a larger median signal than the low-y
    outer region.
    """

    CONTRIBUTION_ID = "QDB-POJHOPNAP"
    DEFAULT_DATA_FILE = Path(r".data\QDB-POJHOPNAP_MFM_2K.csv")
    REQUIRED_COLUMNS = ("x_index", "y_index", "delta_dzfz_pn_per_um")
    DEFAULT_SIM_MIN = 0.0
    DEFAULT_SIM_MAX = 100.0
    DEFAULT_OUTER_FRACTION = 1.0 / 3.0

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV file path. If omitted, the original dataset path
                is used.
            **kwargs: Additional kwargs forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file)
        self._load_error: Optional[str] = None

        self._data: Optional[pd.DataFrame] = None
        self._x_unique = np.array([], dtype=float)
        self._y_unique = np.array([], dtype=float)
        self._raw_points = np.empty((0, 2), dtype=float)  # stored as (y, x)
        self._raw_values = np.array([], dtype=float)
        self._exact_lookup: Dict[Tuple[float, float], float] = {}

        self._interpolators: Dict[str, Any] = {}
        self._nearest_interpolators: Dict[str, Any] = {}
        self._interp_mode = "none"

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        self._temperature_k = 2.0  # inferred from dataset/file name
        self._simulation_x = np.arange(
            int(self.DEFAULT_SIM_MIN), int(self.DEFAULT_SIM_MAX) + 1, dtype=float
        )
        self._simulation_y = np.arange(
            int(self.DEFAULT_SIM_MIN), int(self.DEFAULT_SIM_MAX) + 1, dtype=float
        )
        self._simulation_df: Optional[pd.DataFrame] = None

        self._load_data()
        self._setup_interpolation()
        self._initialize_state()
        self._setup_parameters()

    @staticmethod
    def _to_scalar(value: Any) -> float:
        """Convert scalar-like data to a Python float."""
        if value is None:
            return float("nan")
        arr = np.asarray(value, dtype=float)
        if arr.size == 0:
            return float("nan")
        return float(arr.reshape(-1)[0])

    @staticmethod
    def _finite_median(values: np.ndarray) -> float:
        """Median of finite values, NaN if no finite values are available."""
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float("nan")
        return float(np.median(arr))

    @staticmethod
    def _robust_scale(values: np.ndarray) -> float:
        """
        Robust scale estimate using 1.4826 * MAD.

        Returns NaN if no finite values are present.
        """
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float("nan")
        med = np.median(arr)
        mad = np.median(np.abs(arr - med))
        return float(1.4826 * mad)

    def _resolve_data_file(self, data_file: Optional[str]) -> Path:
        """Resolve the CSV path."""
        if data_file is None:
            return self.DEFAULT_DATA_FILE
        return Path(data_file).expanduser()

    def _axis_bounds(self, axis_values: np.ndarray) -> Tuple[float, float]:
        """Return min/max bounds for an axis or simulation defaults if absent."""
        if axis_values.size == 0:
            return self.DEFAULT_SIM_MIN, self.DEFAULT_SIM_MAX
        return float(np.min(axis_values)), float(np.max(axis_values))

    def _load_data(self) -> None:
        """
        Load and sanitize the CSV data.

        If the file is missing or invalid, the instrument falls back to a
        deterministic simulation mode.
        """
        try:
            df = pd.read_csv(self.data_file)
            df.columns = [str(c).strip() for c in df.columns]

            missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
            if missing:
                raise ValueError(
                    f"Missing required column(s): {missing}. "
                    f"Found columns: {list(df.columns)}"
                )

            df = df.loc[:, list(self.REQUIRED_COLUMNS)].copy()

            for col in self.REQUIRED_COLUMNS:
                df[col] = pd.to_numeric(df[col], errors="coerce")

            df = df.dropna(subset=list(self.REQUIRED_COLUMNS))
            if df.empty:
                raise ValueError("CSV contains no valid rows after numeric conversion.")

            # Average duplicate pixels, if any.
            df = (
                df.groupby(["x_index", "y_index"], as_index=False)[
                    "delta_dzfz_pn_per_um"
                ]
                .mean()
                .sort_values(["y_index", "x_index"])
                .reset_index(drop=True)
            )

            self._data = df
            self._x_unique = np.sort(df["x_index"].to_numpy(dtype=float).copy().reshape(-1).astype(float).unique() if hasattr(df["x_index"].to_numpy(dtype=float), "unique") else np.unique(df["x_index"].to_numpy(dtype=float)))
            self._y_unique = np.sort(df["y_index"].to_numpy(dtype=float).copy().reshape(-1).astype(float).unique() if hasattr(df["y_index"].to_numpy(dtype=float), "unique") else np.unique(df["y_index"].to_numpy(dtype=float)))

            # Use np.unique explicitly for compatibility and clarity.
            self._x_unique = np.sort(np.unique(df["x_index"].to_numpy(dtype=float)))
            self._y_unique = np.sort(np.unique(df["y_index"].to_numpy(dtype=float)))

            x_vals = df["x_index"].to_numpy(dtype=float)
            y_vals = df["y_index"].to_numpy(dtype=float)
            z_vals = df["delta_dzfz_pn_per_um"].to_numpy(dtype=float)

            self._raw_points = np.column_stack((y_vals, x_vals))
            self._raw_values = z_vals
            self._exact_lookup = {
                (float(x), float(y)): float(z)
                for x, y, z in zip(x_vals, y_vals, z_vals)
            }

            self._load_error = None

        except Exception as exc:
            self._data = None
            self._x_unique = np.array([], dtype=float)
            self._y_unique = np.array([], dtype=float)
            self._raw_points = np.empty((0, 2), dtype=float)
            self._raw_values = np.array([], dtype=float)
            self._exact_lookup = {}
            self._interp_mode = "none"
            self._load_error = str(exc)

    def _setup_interpolation(self) -> None:
        """Create interpolators for the measurement data."""
        self._interpolators = {}
        self._nearest_interpolators = {}
        self._interp_mode = "none"

        if self._data is None or self._data.empty or not HAS_SCIPY:
            return

        x_unique = self._x_unique
        y_unique = self._y_unique

        if x_unique.size == 0 or y_unique.size == 0:
            return

        # Try regular-grid interpolation first if the grid is complete.
        expected_points = int(x_unique.size * y_unique.size)
        actual_points = int(len(self._data))

        try:
            pivot = self._data.pivot(
                index="y_index", columns="x_index", values="delta_dzfz_pn_per_um"
            )
            pivot = pivot.reindex(index=y_unique, columns=x_unique)
            grid_values = pivot.to_numpy(dtype=float)
            complete_grid = (
                actual_points == expected_points and np.isfinite(grid_values).all()
            )

            if complete_grid and x_unique.size >= 2 and y_unique.size >= 2:
                self._interpolators["delta_dzfz_pn_per_um"] = RegularGridInterpolator(
                    (y_unique, x_unique),
                    grid_values,
                    method="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                )
                self._interp_mode = "grid"
                return
        except Exception:
            # Fall through to scattered interpolation / nearest neighbor.
            pass

        points = self._raw_points
        values = self._raw_values
        finite_mask = np.isfinite(points).all(axis=1) & np.isfinite(values)
        points = points[finite_mask]
        values = values[finite_mask]

        created_linear = False
        created_nearest = False

        if points.shape[0] >= 3:
            try:
                self._interpolators["delta_dzfz_pn_per_um"] = LinearNDInterpolator(
                    points, values, fill_value=np.nan
                )
                created_linear = True
            except Exception:
                created_linear = False

        if points.shape[0] >= 1:
            try:
                self._nearest_interpolators["delta_dzfz_pn_per_um"] = (
                    NearestNDInterpolator(points, values)
                )
                created_nearest = True
            except Exception:
                created_nearest = False

        if created_linear:
            self._interp_mode = "scattered"
        elif created_nearest:
            self._interp_mode = "nearest"
        else:
            self._interp_mode = "none"

    def _initialize_state(self) -> None:
        """Initialize instrument parameter state."""
        x_min, _ = self._axis_bounds(self._x_unique)
        y_min, _ = self._axis_bounds(self._y_unique)
        now = time.time()

        self._param_values["x_index"] = float(x_min)
        self._param_values["y_index"] = float(y_min)
        self._param_values["contrast_outer_fraction"] = float(
            self.DEFAULT_OUTER_FRACTION
        )

        self._param_timestamps["x_index"] = now
        self._param_timestamps["y_index"] = now
        self._param_timestamps["contrast_outer_fraction"] = now

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        x_min, x_max = self._axis_bounds(self._x_unique)
        y_min, y_max = self._axis_bounds(self._y_unique)

        # Independent coordinates.
        self.add_parameter(
            "x_index",
            label="X scan index",
            unit="index",
            get_cmd=self._get_x_index,
            set_cmd=self._set_x_index,
            vals=Numbers(x_min, x_max),
        )

        self.add_parameter(
            "y_index",
            label="Y scan index",
            unit="index",
            get_cmd=self._get_y_index,
            set_cmd=self._set_y_index,
            vals=Numbers(y_min, y_max),
        )

        self.add_parameter(
            "contrast_outer_fraction",
            label="Contrast outer fraction",
            unit="",
            get_cmd=self._get_contrast_outer_fraction,
            set_cmd=self._set_contrast_outer_fraction,
            vals=Numbers(0.05, 0.49),
        )

        # Readout parameters.
        self.add_parameter(
            "delta_dzfz_pn_per_um",
            label="Delta dzfz",
            unit="pN/um",
            get_cmd=self._get_delta_dzfz_pn_per_um,
        )

        self.add_parameter(
            "delta_dzfz_n_per_m",
            label="Delta dzfz (SI)",
            unit="N/m",
            get_cmd=self._get_delta_dzfz_n_per_m,
        )

        self.add_parameter(
            "temperature_k",
            label="Temperature",
            unit="K",
            get_cmd=self._get_temperature_k,
        )

        # Analysis / summary parameters for broad spatial contrast.
        self.add_parameter(
            "extended_contrast_dx_pn_per_um",
            label="Extended contrast dx",
            unit="pN/um",
            get_cmd=self._get_extended_contrast_dx_pn_per_um,
        )

        self.add_parameter(
            "extended_contrast_dy_pn_per_um",
            label="Extended contrast dy",
            unit="pN/um",
            get_cmd=self._get_extended_contrast_dy_pn_per_um,
        )

        self.add_parameter(
            "extended_contrast_magnitude_pn_per_um",
            label="Extended contrast magnitude",
            unit="pN/um",
            get_cmd=self._get_extended_contrast_magnitude_pn_per_um,
        )

        self.add_parameter(
            "extended_contrast_angle_deg",
            label="Extended contrast angle",
            unit="deg",
            get_cmd=self._get_extended_contrast_angle_deg,
        )

        self.add_parameter(
            "extended_contrast_to_mad_ratio",
            label="Extended contrast to MAD ratio",
            unit="",
            get_cmd=self._get_extended_contrast_to_mad_ratio,
        )

    def _set_param(self, param_name: str, value: float) -> None:
        """
        Generic setter with optional sweep-rate checking.

        Sweep-rate limits are supported internally, but none are applied by
        default for this instrument.
        """
        value = float(value)
        current_time = time.time()

        if param_name in self._param_rates:
            previous_time = self._param_timestamps.get(param_name)
            previous_value = self._param_values.get(param_name)
            max_rate = float(self._param_rates[param_name])

            if previous_time is not None and previous_value is not None:
                dt = current_time - previous_time
                if dt > 0:
                    actual_rate = abs(value - previous_value) / dt
                    if actual_rate > max_rate:
                        raise ValueError(
                            f"Sweep rate {actual_rate:.6g}/s exceeds "
                            f"allowed maximum {max_rate:.6g}/s for {param_name}"
                        )

        self._param_values[param_name] = value
        self._param_timestamps[param_name] = current_time

    def _get_x_index(self) -> float:
        """Get current x scan index."""
        return float(self._param_values["x_index"])

    def _set_x_index(self, value: float) -> None:
        """Set current x scan index."""
        self._set_param("x_index", value)

    def _get_y_index(self) -> float:
        """Get current y scan index."""
        return float(self._param_values["y_index"])

    def _set_y_index(self, value: float) -> None:
        """Set current y scan index."""
        self._set_param("y_index", value)

    def _get_contrast_outer_fraction(self) -> float:
        """Get the outer-band fraction used for extended contrast analysis."""
        return float(self._param_values["contrast_outer_fraction"])

    def _set_contrast_outer_fraction(self, value: float) -> None:
        """Set the outer-band fraction used for extended contrast analysis."""
        self._set_param("contrast_outer_fraction", value)

    def _snap_to_axis_value(
        self, axis_values: np.ndarray, value: float, atol: float = 1e-9
    ) -> Optional[float]:
        """Return an existing axis value if the query is already effectively exact."""
        if axis_values.size == 0:
            return None
        idx = int(np.argmin(np.abs(axis_values - value)))
        candidate = float(axis_values[idx])
        if abs(candidate - value) <= atol:
            return candidate
        return None

    def _get_exact_value(self, x_value: float, y_value: float) -> Optional[float]:
        """Return exact pixel value if the query matches a sampled point."""
        if not self._exact_lookup:
            return None

        direct = self._exact_lookup.get((float(x_value), float(y_value)))
        if direct is not None:
            return float(direct)

        snapped_x = self._snap_to_axis_value(self._x_unique, float(x_value))
        snapped_y = self._snap_to_axis_value(self._y_unique, float(y_value))
        if snapped_x is None or snapped_y is None:
            return None

        value = self._exact_lookup.get((snapped_x, snapped_y))
        if value is None:
            return None
        return float(value)

    def _interpolate_value(self, x_value: float, y_value: float) -> float:
        """Interpolate the main signal at a given (x_index, y_index)."""
        interpolator = self._interpolators.get("delta_dzfz_pn_per_um")
        if interpolator is None:
            return float("nan")
        query = np.array([[float(y_value), float(x_value)]], dtype=float)
        return self._to_scalar(interpolator(query))

    def _nearest_value(self, x_value: float, y_value: float) -> Optional[float]:
        """Nearest-neighbor fallback for the main signal."""
        nearest_interpolator = self._nearest_interpolators.get("delta_dzfz_pn_per_um")
        if nearest_interpolator is not None:
            query = np.array([[float(y_value), float(x_value)]], dtype=float)
            return self._to_scalar(nearest_interpolator(query))

        if self._raw_points.shape[0] == 0:
            return None

        dy = self._raw_points[:, 0] - float(y_value)
        dx = self._raw_points[:, 1] - float(x_value)
        idx = int(np.argmin(dx * dx + dy * dy))
        return float(self._raw_values[idx])

    def _simulate_map_value(self, x_value: Any, y_value: Any) -> Any:
        """
        Deterministic synthetic fallback used when CSV data are unavailable.

        The synthetic map includes a broad gradient plus smooth spatial structure
        so that all parameters remain functional in simulation mode.
        """
        x_arr = np.asarray(x_value, dtype=float)
        y_arr = np.asarray(y_value, dtype=float)

        z = (
            2.25
            + 0.015 * (x_arr - 50.0)
            - 0.010 * (y_arr - 50.0)
            + 0.25 * np.sin(x_arr / 6.0)
            - 0.18 * np.cos(y_arr / 9.0)
        )

        if z.ndim == 0:
            return float(z)
        return z

    def _measure_at(self, x_value: float, y_value: float) -> float:
        """
        Return the signal at a position.

        Preference order:
            1. exact table lookup
            2. interpolation
            3. nearest-neighbor fallback
            4. deterministic simulation
        """
        if self._data is not None:
            exact = self._get_exact_value(x_value, y_value)
            if exact is not None and np.isfinite(exact):
                return float(exact)

            interpolated = self._interpolate_value(x_value, y_value)
            if np.isfinite(interpolated):
                return float(interpolated)

            nearest = self._nearest_value(x_value, y_value)
            if nearest is not None and np.isfinite(nearest):
                return float(nearest)

        return float(self._simulate_map_value(x_value, y_value))

    def _get_delta_dzfz_pn_per_um(self) -> float:
        """Main map readout in pN/um at the current x/y index."""
        return self._measure_at(self._get_x_index(), self._get_y_index())

    def _get_delta_dzfz_n_per_m(self) -> float:
        """
        Main map readout converted to SI units.

        1 pN/um = 1e-6 N/m
        """
        return float(self._get_delta_dzfz_pn_per_um() * 1e-6)

    def _get_temperature_k(self) -> float:
        """
        Measurement temperature in kelvin.

        This value is inferred from the dataset label/file name rather than read
        from the CSV content.
        """
        return float(self._temperature_k)

    def _get_analysis_dataframe(self) -> pd.DataFrame:
        """Return the loaded dataset or a synthetic dataset for simulation mode."""
        if self._data is not None:
            return self._data

        if self._simulation_df is None:
            xv, yv = np.meshgrid(self._simulation_x, self._simulation_y)
            zv = self._simulate_map_value(xv, yv)
            self._simulation_df = pd.DataFrame(
                {
                    "x_index": xv.ravel(),
                    "y_index": yv.ravel(),
                    "delta_dzfz_pn_per_um": np.asarray(zv, dtype=float).ravel(),
                }
            )

        return self._simulation_df

    def _select_outer_groups(self, axis_values: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """
        Select low-index and high-index outer bands for broad contrast analysis.

        The number of selected indices is determined by contrast_outer_fraction.
        """
        axis_values = np.asarray(axis_values, dtype=float)
        n = int(axis_values.size)

        if n == 0:
            return axis_values, axis_values
        if n == 1:
            return axis_values[:1], axis_values[:1]

        fraction = float(
            self._param_values.get(
                "contrast_outer_fraction", self.DEFAULT_OUTER_FRACTION
            )
        )
        band = max(1, int(math.floor(n * fraction)))
        band = min(band, max(1, n // 2))

        low_group = axis_values[:band]
        high_group = axis_values[-band:]
        return low_group, high_group

    def _compute_extended_contrast(self) -> Dict[str, float]:
        """
        Compute broad spatial contrast between opposing outer regions.

        Returns:
            Dictionary containing dx, dy, magnitude, angle_deg, ratio, and
            internal summary values.
        """
        df = self._get_analysis_dataframe()
        if df.empty:
            return {
                "dx": float("nan"),
                "dy": float("nan"),
                "magnitude": float("nan"),
                "angle_deg": float("nan"),
                "ratio": float("nan"),
                "low_x_median": float("nan"),
                "high_x_median": float("nan"),
                "low_y_median": float("nan"),
                "high_y_median": float("nan"),
                "mad_scale": float("nan"),
            }

        x_unique = np.sort(np.unique(df["x_index"].to_numpy(dtype=float)))
        y_unique = np.sort(np.unique(df["y_index"].to_numpy(dtype=float)))
        low_x, high_x = self._select_outer_groups(x_unique)
        low_y, high_y = self._select_outer_groups(y_unique)

        z_col = "delta_dzfz_pn_per_um"

        low_x_vals = df.loc[df["x_index"].isin(low_x), z_col].to_numpy(dtype=float)
        high_x_vals = df.loc[df["x_index"].isin(high_x), z_col].to_numpy(dtype=float)
        low_y_vals = df.loc[df["y_index"].isin(low_y), z_col].to_numpy(dtype=float)
        high_y_vals = df.loc[df["y_index"].isin(high_y), z_col].to_numpy(dtype=float)
        all_vals = df[z_col].to_numpy(dtype=float)

        low_x_median = self._finite_median(low_x_vals)
        high_x_median = self._finite_median(high_x_vals)
        low_y_median = self._finite_median(low_y_vals)
        high_y_median = self._finite_median(high_y_vals)

        dx = float(high_x_median - low_x_median)
        dy = float(high_y_median - low_y_median)
        magnitude = float(math.hypot(dx, dy))

        if np.isfinite(magnitude) and magnitude > 0.0:
            angle_deg = float(math.degrees(math.atan2(dy, dx)))
        else:
            angle_deg = float("nan")

        mad_scale = self._robust_scale(all_vals)
        if not np.isfinite(magnitude) or not np.isfinite(mad_scale):
            ratio = float("nan")
        elif mad_scale == 0.0:
            ratio = float("inf") if magnitude > 0.0 else 0.0
        else:
            ratio = float(magnitude / mad_scale)

        return {
            "dx": dx,
            "dy": dy,
            "magnitude": magnitude,
            "angle_deg": angle_deg,
            "ratio": ratio,
            "low_x_median": low_x_median,
            "high_x_median": high_x_median,
            "low_y_median": low_y_median,
            "high_y_median": high_y_median,
            "mad_scale": mad_scale,
        }

    def _get_extended_contrast_dx_pn_per_um(self) -> float:
        """
        High-x minus low-x outer-region median contrast in pN/um.
        """
        return float(self._compute_extended_contrast()["dx"])

    def _get_extended_contrast_dy_pn_per_um(self) -> float:
        """
        High-y minus low-y outer-region median contrast in pN/um.
        """
        return float(self._compute_extended_contrast()["dy"])

    def _get_extended_contrast_magnitude_pn_per_um(self) -> float:
        """
        Magnitude of the broad contrast vector in pN/um.
        """
        return float(self._compute_extended_contrast()["magnitude"])

    def _get_extended_contrast_angle_deg(self) -> float:
        """
        Direction of the broad contrast vector in degrees.

        Angle convention:
            0 deg   -> toward increasing x_index
            90 deg  -> toward increasing y_index
        """
        return float(self._compute_extended_contrast()["angle_deg"])

    def _get_extended_contrast_to_mad_ratio(self) -> float:
        """
        Broad-contrast magnitude normalized by the map MAD-based robust scale.
        """
        return float(self._compute_extended_contrast()["ratio"])

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self, update: bool = False, params_to_skip_update: Optional[list] = None
    ) -> Dict[str, Any]:
        """Create an instrument snapshot with data and interpolation metadata."""
        snap = super().snapshot_base(
            update=update, params_to_skip_update=params_to_skip_update
        )
        x_min, x_max = self._axis_bounds(self._x_unique)
        y_min, y_max = self._axis_bounds(self._y_unique)

        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["load_error"] = self._load_error
        snap["interpolation_mode"] = self._interp_mode
        snap["x_bounds"] = [float(x_min), float(x_max)]
        snap["y_bounds"] = [float(y_min), float(y_max)]

        if self._data is not None:
            snap["data_shape"] = [int(self._data.shape[0]), int(self._data.shape[1])]
            snap["num_points"] = int(len(self._data))
            snap["columns"] = list(self._data.columns)

        return snap
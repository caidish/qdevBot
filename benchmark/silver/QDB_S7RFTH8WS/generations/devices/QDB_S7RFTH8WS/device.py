"""
Virtual QCoDeS instrument for a double-gate photoresponse map.

Auto-generated for contribution:
QDB-S7RFTH8WS

The dataset represents a processed 2D sweep over two Yokogawa voltage axes with
lock-in observables from an SRS860x: magnitude R, phase theta, and Cartesian
components X and Y.
"""

# pyright: reportGeneralTypeIssues=false, reportAttributeAccessIssue=false, reportOptionalSubscript=false, reportOptionalCall=false, reportAssignmentType=false, reportUnknownMemberType=false, reportUnknownArgumentType=false, reportUnknownVariableType=false, reportMissingImports=false, reportMissingModuleSource=false

from pathlib import Path
from typing import Any, Dict, Optional, Sequence
import re

import numpy as np
import pandas as pd

try:
    from qcodes.validators import Numbers

    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except ImportError:
        try:
            from qcodes.instrument import Instrument
        except ImportError:
            from qcodes.instrument.instrument import Instrument

        class DummyBase(Instrument):
            """Fallback DummyBase if qcodes mock_instruments is unavailable."""

            pass
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import LinearNDInterpolator, RegularGridInterpolator
    from scipy.spatial import cKDTree

    HAS_SCIPY = True
except ImportError:
    LinearNDInterpolator = None
    RegularGridInterpolator = None
    cKDTree = None
    HAS_SCIPY = False


class Device_QDB_S7RFTH8WS(
    DummyBase
):
    """
    Virtual quantum device backed by a curated double-gate photoresponse map.

    Independent controls:
        - yoko_voltage      : primary Yokogawa voltage axis
        - yoko_two_voltage  : secondary Yokogawa voltage axis

    Measured observables:
        - srs860x_r         : lock-in magnitude
        - srs860x_theta     : lock-in phase
        - srs860x_x         : in-phase component
        - srs860x_y         : quadrature component

    Additional derived observables and map-summary parameters are provided for
    convenience.
    """

    CONTRIBUTION_ID = (
        'QDB-S7RFTH8WS'
    )
    DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-S7RFTH8WS_Photoresponse_DoubleGateMap_Dev.csv"

    PRIMARY_AXIS_RAW = "yoko_voltage"
    SECONDARY_AXIS_RAW = "yoko_two_voltage"

    DEPENDENT_COLUMN_MAP = {
        "srs860x_r": "srs860x_r",
        "srs860x_theta": "srs860x_theta",
        "srs860x_x": "srs860x_x",
        "srs860x_y": "srs860x_y",
    }

    DEFAULT_UNITS = {
        "yoko_voltage": "V",
        "yoko_two_voltage": "V",
        "srs860x_r": "V",
        "srs860x_theta": "deg",
        "srs860x_x": "V",
        "srs860x_y": "V",
    }

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV file path. Defaults to the supplied dataset path.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)

        self._load_error: Optional[str] = None
        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None
        self._grouped_data: Optional[pd.DataFrame] = None

        self._units: Dict[str, str] = dict(self.DEFAULT_UNITS)
        self._metadata: Dict[str, Any] = {}
        self._axis_bounds: Dict[str, tuple] = {}

        self._param_values: Dict[str, float] = {}
        self._interpolators: Dict[str, Any] = {}
        self._nearest_lookups: Dict[str, Dict[str, Any]] = {}
        self._interp_mode: str = "none"

        self._norm_x_min: float = 0.0
        self._norm_x_range: float = 1.0
        self._norm_y_min: float = 0.0
        self._norm_y_range: float = 1.0

        self._map_summary: Dict[str, Any] = {}

        self._load_data()
        self._initialize_state()
        self._setup_parameters()
        self._setup_interpolation()
        self._compute_map_summary()

    # ---------------------------------------------------------------------
    # Data loading and parsing
    # ---------------------------------------------------------------------

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve a data path.

        Windows absolute paths are treated as already resolved even on non-Windows
        platforms, to avoid incorrectly prepending the project root.
        """
        data_file_str = str(data_file)
        path = Path(data_file_str)

        is_windows_absolute = bool(re.match(r"^[A-Za-z]:[\\/]", data_file_str))
        if path.is_absolute() or is_windows_absolute:
            return path

        module_dir = Path(__file__).resolve().parent
        for base in (module_dir, *module_dir.parents):
            if (base / "station.yaml").exists():
                return (base / path).resolve()

        return (module_dir / path).resolve()

    @staticmethod
    def _looks_numeric(value: Any) -> bool:
        """Return True if a value can be interpreted as a scalar float."""
        if value is None:
            return False
        if isinstance(value, (int, float, np.integer, np.floating)):
            return np.isfinite(value)
        text = str(value).strip()
        if text == "":
            return False
        try:
            float(text)
            return True
        except (TypeError, ValueError):
            return False

    @staticmethod
    def _parse_metadata_value(text: str) -> Any:
        """Parse a metadata string into float where possible, else keep as string."""
        clean = text.strip()
        if clean == "":
            return ""
        if clean.lower() in {"true", "false"}:
            return clean.lower() == "true"
        try:
            value = float(clean)
            return int(value) if value.is_integer() else value
        except ValueError:
            return clean

    def _extract_units(self, df: pd.DataFrame) -> Dict[str, str]:
        """Extract units from the first data row if it contains unit labels."""
        units = dict(self.DEFAULT_UNITS)
        if df.empty:
            return units

        first_row = df.iloc[0]
        for raw_col in [self.PRIMARY_AXIS_RAW, self.SECONDARY_AXIS_RAW] + list(
            self.DEPENDENT_COLUMN_MAP.values()
        ):
            if raw_col not in df.columns:
                continue
            cell = first_row.get(raw_col)
            if isinstance(cell, str):
                text = cell.strip()
                if (
                    text
                    and ":" not in text
                    and not text.startswith("%")
                    and not self._looks_numeric(text)
                ):
                    units[raw_col] = text
        return units

    def _extract_metadata(self, df: pd.DataFrame, rows_to_scan: int = 10) -> Dict[str, Any]:
        """
        Extract metadata from early rows.

        The supplemental export appears to store acquisition settings in a row of
        'key:value' strings distributed across many columns.
        """
        metadata: Dict[str, Any] = {}
        if df.empty:
            return metadata

        n_rows = min(rows_to_scan, len(df))
        for row_idx in range(n_rows):
            row = df.iloc[row_idx]
            for value in row.values:
                if not isinstance(value, str):
                    continue
                text = value.strip()
                if ":" not in text:
                    continue
                if text.startswith("%"):
                    continue

                key, raw_value = text.rsplit(":", 1)
                key = key.strip()
                raw_value = raw_value.strip()
                if key:
                    metadata[key] = self._parse_metadata_value(raw_value)

        return metadata

    def _load_data(self) -> None:
        """Load and clean the CSV data."""
        try:
            try:
                raw_df = pd.read_csv(self.data_file)
            except UnicodeDecodeError:
                raw_df = pd.read_csv(self.data_file, encoding="latin1")
        except FileNotFoundError:
            self._load_error = f"Data file not found: {self.data_file}"
            self._raw_data = None
            self._data = None
            return
        except Exception as exc:
            self._load_error = f"Failed to load data: {exc}"
            self._raw_data = None
            self._data = None
            return

        self._raw_data = raw_df
        self._units = self._extract_units(raw_df)
        self._metadata = self._extract_metadata(raw_df)

        required_columns = [
            self.PRIMARY_AXIS_RAW,
            self.SECONDARY_AXIS_RAW,
            *self.DEPENDENT_COLUMN_MAP.values(),
        ]
        available_columns = [col for col in required_columns if col in raw_df.columns]

        if (
            self.PRIMARY_AXIS_RAW not in raw_df.columns
            or self.SECONDARY_AXIS_RAW not in raw_df.columns
        ):
            self._load_error = "Required voltage-axis columns are missing from the CSV file."
            self._data = None
            return

        numeric_df = pd.DataFrame(index=raw_df.index)
        for col in available_columns:
            numeric_df[col] = pd.to_numeric(raw_df[col], errors="coerce")

        dep_cols_present = [
            col for col in self.DEPENDENT_COLUMN_MAP.values() if col in numeric_df.columns
        ]

        valid_mask = (
            numeric_df[self.PRIMARY_AXIS_RAW].notna() & numeric_df[self.SECONDARY_AXIS_RAW].notna()
        )
        if dep_cols_present:
            valid_mask &= numeric_df[dep_cols_present].notna().any(axis=1)

        clean_df = numeric_df.loc[valid_mask, available_columns].copy()

        if clean_df.empty:
            self._load_error = (
                "No numeric double-gate photoresponse rows were found in the CSV file."
            )
            self._data = None
            return

        clean_df = clean_df.sort_values(
            [self.SECONDARY_AXIS_RAW, self.PRIMARY_AXIS_RAW]
        ).reset_index(drop=True)
        self._data = clean_df

        self._axis_bounds = {}
        for raw_col in (self.PRIMARY_AXIS_RAW, self.SECONDARY_AXIS_RAW):
            series = self._data[raw_col].dropna()
            if not series.empty:
                self._axis_bounds[raw_col] = (float(series.min()), float(series.max()))

    def _initialize_state(self) -> None:
        """Initialize instrument state from the dataset center or zero."""
        self._param_values["yoko_voltage"] = self._initial_axis_value(self.PRIMARY_AXIS_RAW)
        self._param_values["yoko_two_voltage"] = self._initial_axis_value(self.SECONDARY_AXIS_RAW)

    def _initial_axis_value(self, raw_col: str) -> float:
        """Choose an initial setpoint near the center of the available axis range."""
        if self._data is None or self._data.empty or raw_col not in self._data.columns:
            return 0.0

        values = self._data[raw_col].dropna().unique()
        if len(values) == 0:
            return 0.0

        values = np.sort(values.astype(float))
        return float(values[len(values) // 2])

    # ---------------------------------------------------------------------
    # QCoDeS parameter setup
    # ---------------------------------------------------------------------

    def _axis_validator_bounds(self, raw_col: str) -> tuple:
        """
        Return slightly expanded bounds around the measured range.

        A small margin allows limited extrapolation while still providing sensible
        validation.
        """
        bounds = self._axis_bounds.get(raw_col, (-10.0, 10.0))
        low, high = float(bounds[0]), float(bounds[1])

        if not np.isfinite(low) or not np.isfinite(high):
            return (-10.0, 10.0)

        if high < low:
            low, high = high, low

        span = max(high - low, 1e-6)
        margin = max(0.05 * span, 1e-6)

        return (float(low - margin), float(high + margin))

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        x_low, x_high = self._axis_validator_bounds(self.PRIMARY_AXIS_RAW)
        y_low, y_high = self._axis_validator_bounds(self.SECONDARY_AXIS_RAW)

        self.add_parameter(
            "yoko_voltage",
            label=self.PRIMARY_AXIS_RAW,
            unit=self._units.get(self.PRIMARY_AXIS_RAW, "V"),
            get_cmd=self._get_yoko_voltage,
            set_cmd=self._set_yoko_voltage,
            vals=Numbers(x_low, x_high),
        )

        self.add_parameter(
            "yoko_two_voltage",
            label=self.SECONDARY_AXIS_RAW,
            unit=self._units.get(self.SECONDARY_AXIS_RAW, "V"),
            get_cmd=self._get_yoko_two_voltage,
            set_cmd=self._set_yoko_two_voltage,
            vals=Numbers(y_low, y_high),
        )

        self.add_parameter(
            "srs860x_r",
            label="srs860x_r",
            unit=self._units.get("srs860x_r", "V"),
            get_cmd=self._get_srs860x_r,
        )

        self.add_parameter(
            "srs860x_theta",
            label="srs860x_theta",
            unit=self._units.get("srs860x_theta", "deg"),
            get_cmd=self._get_srs860x_theta,
        )

        self.add_parameter(
            "srs860x_x",
            label="srs860x_x",
            unit=self._units.get("srs860x_x", "V"),
            get_cmd=self._get_srs860x_x,
        )

        self.add_parameter(
            "srs860x_y",
            label="srs860x_y",
            unit=self._units.get("srs860x_y", "V"),
            get_cmd=self._get_srs860x_y,
        )

        self.add_parameter(
            "computed_r_from_xy",
            label="Computed R from X,Y",
            unit=self._units.get("srs860x_r", "V"),
            get_cmd=self._get_computed_r_from_xy,
        )

        self.add_parameter(
            "computed_theta_from_xy",
            label="Computed theta from X,Y",
            unit=self._units.get("srs860x_theta", "deg"),
            get_cmd=self._get_computed_theta_from_xy,
        )

        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            get_cmd=self._get_interpolation_mode,
        )

        self.add_parameter(
            "points_in_dataset",
            label="Points in dataset",
            get_cmd=self._get_points_in_dataset,
        )

        self.add_parameter(
            "map_r_min",
            label="Map minimum lock-in R",
            unit=self._units.get("srs860x_r", "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_min"),
        )

        self.add_parameter(
            "map_r_max",
            label="Map maximum lock-in R",
            unit=self._units.get("srs860x_r", "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_max"),
        )

        self.add_parameter(
            "map_theta_range",
            label="Map circular phase span",
            unit=self._units.get("srs860x_theta", "deg"),
            get_cmd=lambda: self._get_map_summary_value("map_theta_range"),
        )

        self.add_parameter(
            "map_x_sign_change_present",
            label="Map X sign change present",
            get_cmd=lambda: self._get_map_summary_value("map_x_sign_change_present"),
        )

        self.add_parameter(
            "map_y_sign_change_present",
            label="Map Y sign change present",
            get_cmd=lambda: self._get_map_summary_value("map_y_sign_change_present"),
        )

        self.add_parameter(
            "map_r_peak_yoko_voltage",
            label="Yoko voltage at peak R",
            unit=self._units.get(self.PRIMARY_AXIS_RAW, "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_peak_yoko_voltage"),
        )

        self.add_parameter(
            "map_r_peak_yoko_two_voltage",
            label="Yoko Two voltage at peak R",
            unit=self._units.get(self.SECONDARY_AXIS_RAW, "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_peak_yoko_two_voltage"),
        )

        self.add_parameter(
            "map_r_trough_yoko_voltage",
            label="Yoko voltage at minimum R",
            unit=self._units.get(self.PRIMARY_AXIS_RAW, "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_trough_yoko_voltage"),
        )

        self.add_parameter(
            "map_r_trough_yoko_two_voltage",
            label="Yoko Two voltage at minimum R",
            unit=self._units.get(self.SECONDARY_AXIS_RAW, "V"),
            get_cmd=lambda: self._get_map_summary_value("map_r_trough_yoko_two_voltage"),
        )

    # ---------------------------------------------------------------------
    # Independent parameter getters/setters
    # ---------------------------------------------------------------------

    def _get_axis(self, name: str) -> float:
        """Return the current value of an independent axis parameter."""
        return float(self._param_values.get(name, 0.0))

    def _set_axis(self, name: str, value: float) -> None:
        """Set an independent axis parameter."""
        self._param_values[name] = float(value)

    def _get_yoko_voltage(self) -> float:
        return self._get_axis("yoko_voltage")

    def _set_yoko_voltage(self, value: float) -> None:
        self._set_axis("yoko_voltage", value)

    def _get_yoko_two_voltage(self) -> float:
        return self._get_axis("yoko_two_voltage")

    def _set_yoko_two_voltage(self, value: float) -> None:
        self._set_axis("yoko_two_voltage", value)

    # ---------------------------------------------------------------------
    # Interpolation helpers
    # ---------------------------------------------------------------------

    def _normalize_x(self, x: Any) -> Any:
        """Normalize x-axis coordinate for scattered interpolation."""
        arr = np.asarray(x, dtype=float)
        norm = (arr - self._norm_x_min) / self._norm_x_range
        if norm.ndim == 0:
            return float(norm)
        return norm

    def _normalize_y(self, y: Any) -> Any:
        """Normalize y-axis coordinate for scattered interpolation."""
        arr = np.asarray(y, dtype=float)
        norm = (arr - self._norm_y_min) / self._norm_y_range
        if norm.ndim == 0:
            return float(norm)
        return norm

    @staticmethod
    def _scalarize(value: Any) -> float:
        """Convert interpolator output to a scalar float or NaN."""
        if value is None:
            return float("nan")
        try:
            arr = np.asarray(value)
            if arr.size == 0:
                return float("nan")
            out = float(arr.reshape(-1)[0])
            return out if np.isfinite(out) else float("nan")
        except Exception:
            return float("nan")

    def _setup_interpolation(self) -> None:
        """Prepare interpolators and nearest-neighbor fallbacks."""
        self._interpolators = {}
        self._nearest_lookups = {}
        self._interp_mode = "none"
        self._grouped_data = None

        if self._data is None or self._data.empty:
            return

        x_col = self.PRIMARY_AXIS_RAW
        y_col = self.SECONDARY_AXIS_RAW
        dep_cols = [col for col in self.DEPENDENT_COLUMN_MAP.values() if col in self._data.columns]

        group_columns = [x_col, y_col] + dep_cols
        grouped = self._data[group_columns].groupby([x_col, y_col], as_index=False).mean()
        self._grouped_data = grouped

        x_values = grouped[x_col].to_numpy(dtype=float)
        y_values = grouped[y_col].to_numpy(dtype=float)

        self._norm_x_min = float(np.nanmin(x_values))
        self._norm_x_range = float(np.nanmax(x_values) - np.nanmin(x_values))
        self._norm_y_min = float(np.nanmin(y_values))
        self._norm_y_range = float(np.nanmax(y_values) - np.nanmin(y_values))

        if self._norm_x_range == 0:
            self._norm_x_range = 1.0
        if self._norm_y_range == 0:
            self._norm_y_range = 1.0

        # Always build nearest-neighbor lookups as a robust fallback.
        for raw_col in dep_cols:
            z_values = grouped[raw_col].to_numpy(dtype=float)
            mask = np.isfinite(x_values) & np.isfinite(y_values) & np.isfinite(z_values)
            if np.count_nonzero(mask) == 0:
                continue

            points_xy = np.column_stack(
                [self._normalize_x(x_values[mask]), self._normalize_y(y_values[mask])]
            )
            lookup: Dict[str, Any] = {
                "points": points_xy,
                "values": z_values[mask],
                "tree": None,
            }
            if HAS_SCIPY and cKDTree is not None and len(points_xy) > 0:
                lookup["tree"] = cKDTree(points_xy)
            self._nearest_lookups[raw_col] = lookup

        x_unique = np.sort(np.unique(x_values[np.isfinite(x_values)]))
        y_unique = np.sort(np.unique(y_values[np.isfinite(y_values)]))

        expected_size = len(x_unique) * len(y_unique)
        actual_unique_pairs = len(grouped)

        # Try regular-grid interpolation first when the data look grid-like.
        if HAS_SCIPY and expected_size > 0 and actual_unique_pairs >= 0.95 * expected_size:
            interpolator_count = 0
            for raw_col in dep_cols:
                pivot = grouped.pivot_table(
                    index=y_col,
                    columns=x_col,
                    values=raw_col,
                    aggfunc="mean",
                )
                pivot = pivot.reindex(index=y_unique, columns=x_unique)
                grid = pivot.to_numpy(dtype=float)

                if np.isfinite(grid).any():
                    self._interpolators[raw_col] = RegularGridInterpolator(
                        (y_unique, x_unique),
                        grid,
                        bounds_error=False,
                        fill_value=np.nan,
                    )
                    interpolator_count += 1

            if interpolator_count > 0:
                self._interp_mode = "grid"
                return

        # Fall back to scattered interpolation if scipy is available.
        if HAS_SCIPY and len(grouped) >= 3:
            interpolator_count = 0
            points_yx = np.column_stack([self._normalize_y(y_values), self._normalize_x(x_values)])

            for raw_col in dep_cols:
                z_values = grouped[raw_col].to_numpy(dtype=float)
                mask = np.isfinite(points_yx).all(axis=1) & np.isfinite(z_values)
                if np.count_nonzero(mask) < 3:
                    continue

                self._interpolators[raw_col] = LinearNDInterpolator(
                    points_yx[mask],
                    z_values[mask],
                    fill_value=np.nan,
                )
                interpolator_count += 1

            if interpolator_count > 0:
                self._interp_mode = "scattered"
                return

        if self._nearest_lookups:
            self._interp_mode = "nearest"

    def _interpolated_value(self, raw_col: str, x: float, y: float) -> float:
        """Return an interpolated value from the loaded dataset."""
        if raw_col not in self._interpolators:
            return float("nan")

        interpolator = self._interpolators[raw_col]

        try:
            if self._interp_mode == "grid":
                return self._scalarize(interpolator((float(y), float(x))))
            if self._interp_mode == "scattered":
                query = (self._normalize_y(y), self._normalize_x(x))
                return self._scalarize(interpolator(query))
        except Exception:
            return float("nan")

        return float("nan")

    def _nearest_value(self, raw_col: str, x: float, y: float) -> float:
        """Return the nearest measured value for a dependent column."""
        lookup = self._nearest_lookups.get(raw_col)
        if not lookup:
            return float("nan")

        points = lookup["points"]
        values = lookup["values"]
        if len(points) == 0:
            return float("nan")

        query = np.array([self._normalize_x(x), self._normalize_y(y)], dtype=float)

        tree = lookup.get("tree", None)
        if tree is not None:
            _, idx = tree.query(query)
            return float(values[int(idx)])

        distances_sq = np.sum((points - query[None, :]) ** 2, axis=1)
        idx = int(np.argmin(distances_sq))
        return float(values[idx])

    # ---------------------------------------------------------------------
    # Measurement model
    # ---------------------------------------------------------------------

    @staticmethod
    def _wrap_phase_deg(theta_deg: float) -> float:
        """Wrap an angle to the interval [-180, 180)."""
        wrapped = ((float(theta_deg) + 180.0) % 360.0) - 180.0
        return float(wrapped)

    def _simulate_xy_components(self, x: float, y: float) -> tuple:
        """
        Deterministic fallback simulation used when the CSV is unavailable or a
        requested quantity cannot be inferred from the dataset.
        """
        x = float(x)
        y = float(y)

        peak_1 = np.exp(-(((x - 0.25) / 0.38) ** 2 + ((y + 0.18) / 0.34) ** 2))
        peak_2 = np.exp(-(((x + 0.42) / 0.52) ** 2 + ((y - 0.26) / 0.28) ** 2))
        ridge = np.exp(-(((x + y - 0.15) / 0.65) ** 2))

        x_component = (
            0.035 * peak_1
            - 0.028 * peak_2
            + 0.010 * np.sin(2.2 * np.pi * x) * np.cos(1.7 * np.pi * y)
            + 0.006 * ridge
        )
        y_component = (
            0.024 * np.exp(-(((x + 0.05) / 0.46) ** 2 + ((y + 0.30) / 0.36) ** 2))
            - 0.018 * np.sin(1.3 * np.pi * (x - y))
            + 0.006 * np.cos(2.0 * np.pi * (x + y))
        )
        return float(x_component), float(y_component)

    def _simulate_measurement(self, raw_col: str, x: float, y: float) -> float:
        """Return a deterministic simulated measurement."""
        x_comp, y_comp = self._simulate_xy_components(x, y)
        r_val = float(np.hypot(x_comp, y_comp))
        theta_val = self._wrap_phase_deg(np.degrees(np.arctan2(y_comp, x_comp)))

        if raw_col == "srs860x_x":
            return x_comp
        if raw_col == "srs860x_y":
            return y_comp
        if raw_col == "srs860x_r":
            return r_val
        if raw_col == "srs860x_theta":
            return theta_val

        return float("nan")

    def _evaluate_raw_column(self, raw_col: str, allow_derived: bool = True) -> float:
        """
        Evaluate a raw dependent column at the current setpoint.

        Order of preference:
            1. Interpolated value from dataset
            2. Nearest measured point from dataset
            3. Derived value using physical relationships between R/theta and X/Y
            4. Deterministic simulation fallback
        """
        x = self._get_axis("yoko_voltage")
        y = self._get_axis("yoko_two_voltage")

        if self._data is not None and not self._data.empty:
            value = self._interpolated_value(raw_col, x, y)
            if np.isfinite(value):
                return float(value)

            value = self._nearest_value(raw_col, x, y)
            if np.isfinite(value):
                return float(value)

        if allow_derived:
            if raw_col == "srs860x_r":
                x_val = self._evaluate_raw_column("srs860x_x", allow_derived=False)
                y_val = self._evaluate_raw_column("srs860x_y", allow_derived=False)
                if np.isfinite(x_val) and np.isfinite(y_val):
                    return float(np.hypot(x_val, y_val))

            elif raw_col == "srs860x_theta":
                x_val = self._evaluate_raw_column("srs860x_x", allow_derived=False)
                y_val = self._evaluate_raw_column("srs860x_y", allow_derived=False)
                if np.isfinite(x_val) and np.isfinite(y_val):
                    return self._wrap_phase_deg(np.degrees(np.arctan2(y_val, x_val)))

            elif raw_col == "srs860x_x":
                r_val = self._evaluate_raw_column("srs860x_r", allow_derived=False)
                theta_val = self._evaluate_raw_column("srs860x_theta", allow_derived=False)
                if np.isfinite(r_val) and np.isfinite(theta_val):
                    return float(r_val * np.cos(np.deg2rad(theta_val)))

            elif raw_col == "srs860x_y":
                r_val = self._evaluate_raw_column("srs860x_r", allow_derived=False)
                theta_val = self._evaluate_raw_column("srs860x_theta", allow_derived=False)
                if np.isfinite(r_val) and np.isfinite(theta_val):
                    return float(r_val * np.sin(np.deg2rad(theta_val)))

        return self._simulate_measurement(raw_col, x, y)

    def _get_measurement(self, parameter_name: str) -> float:
        """Get a measured or derived device parameter."""
        if parameter_name in self.DEPENDENT_COLUMN_MAP:
            raw_col = self.DEPENDENT_COLUMN_MAP[parameter_name]
            return float(self._evaluate_raw_column(raw_col))

        if parameter_name == "computed_r_from_xy":
            x_val = self._get_measurement("srs860x_x")
            y_val = self._get_measurement("srs860x_y")
            return float(np.hypot(x_val, y_val))

        if parameter_name == "computed_theta_from_xy":
            x_val = self._get_measurement("srs860x_x")
            y_val = self._get_measurement("srs860x_y")
            return self._wrap_phase_deg(np.degrees(np.arctan2(y_val, x_val)))

        raise KeyError(f"Unknown measurement parameter: {parameter_name}")

    def _get_srs860x_r(self) -> float:
        return self._get_measurement("srs860x_r")

    def _get_srs860x_theta(self) -> float:
        return self._get_measurement("srs860x_theta")

    def _get_srs860x_x(self) -> float:
        return self._get_measurement("srs860x_x")

    def _get_srs860x_y(self) -> float:
        return self._get_measurement("srs860x_y")

    def _get_computed_r_from_xy(self) -> float:
        return self._get_measurement("computed_r_from_xy")

    def _get_computed_theta_from_xy(self) -> float:
        return self._get_measurement("computed_theta_from_xy")

    # ---------------------------------------------------------------------
    # Map-summary analysis
    # ---------------------------------------------------------------------

    def _series_or_derived(self, raw_col: str) -> pd.Series:
        """Return a full data series for a raw column or a physically derived equivalent."""
        if self._data is None or self._data.empty:
            return pd.Series(dtype=float)

        df = self._data

        def raw_series(col: str) -> pd.Series:
            if col in df.columns:
                return pd.Series(
                    pd.to_numeric(df[col], errors="coerce"), index=df.index, dtype=float
                )
            return pd.Series(index=df.index, dtype=float)

        if raw_col == "srs860x_r":
            series = raw_series(raw_col)
            if series.notna().any():
                return series
            x_series = raw_series("srs860x_x")
            y_series = raw_series("srs860x_y")
            if x_series.notna().any() and y_series.notna().any():
                return pd.Series(
                    np.hypot(x_series.to_numpy(dtype=float), y_series.to_numpy(dtype=float)),
                    index=df.index,
                )
            return series

        if raw_col == "srs860x_theta":
            series = raw_series(raw_col)
            if series.notna().any():
                return series
            x_series = raw_series("srs860x_x")
            y_series = raw_series("srs860x_y")
            if x_series.notna().any() and y_series.notna().any():
                theta = np.degrees(
                    np.arctan2(y_series.to_numpy(dtype=float), x_series.to_numpy(dtype=float))
                )
                theta = ((theta + 180.0) % 360.0) - 180.0
                return pd.Series(theta, index=df.index)
            return series

        if raw_col == "srs860x_x":
            series = raw_series(raw_col)
            if series.notna().any():
                return series
            r_series = raw_series("srs860x_r")
            theta_series = raw_series("srs860x_theta")
            if r_series.notna().any() and theta_series.notna().any():
                values = r_series.to_numpy(dtype=float) * np.cos(
                    np.deg2rad(theta_series.to_numpy(dtype=float))
                )
                return pd.Series(values, index=df.index)
            return series

        if raw_col == "srs860x_y":
            series = raw_series(raw_col)
            if series.notna().any():
                return series
            r_series = raw_series("srs860x_r")
            theta_series = raw_series("srs860x_theta")
            if r_series.notna().any() and theta_series.notna().any():
                values = r_series.to_numpy(dtype=float) * np.sin(
                    np.deg2rad(theta_series.to_numpy(dtype=float))
                )
                return pd.Series(values, index=df.index)
            return series

        return raw_series(raw_col)

    @staticmethod
    def _circular_span_deg(theta_series: pd.Series) -> float:
        """
        Compute the smallest circular arc containing all angles in degrees.
        """
        values = pd.to_numeric(theta_series, errors="coerce").dropna().to_numpy(dtype=float)
        if len(values) == 0:
            return float("nan")
        if len(values) == 1:
            return 0.0

        wrapped = np.mod(values, 360.0)
        wrapped.sort()
        diffs = np.diff(np.concatenate([wrapped, [wrapped[0] + 360.0]]))
        max_gap = float(np.asarray(diffs, dtype=float).max())
        return float(360.0 - max_gap)

    def _compute_map_summary(self) -> None:
        """Compute map-level descriptive statistics from the loaded dataset."""
        summary = {
            "map_r_min": float("nan"),
            "map_r_max": float("nan"),
            "map_theta_range": float("nan"),
            "map_x_sign_change_present": 0.0,
            "map_y_sign_change_present": 0.0,
            "map_r_peak_yoko_voltage": float("nan"),
            "map_r_peak_yoko_two_voltage": float("nan"),
            "map_r_trough_yoko_voltage": float("nan"),
            "map_r_trough_yoko_two_voltage": float("nan"),
        }

        if self._data is None or self._data.empty:
            self._map_summary = summary
            return

        r_series = self._series_or_derived("srs860x_r")
        theta_series = self._series_or_derived("srs860x_theta")
        x_series = self._series_or_derived("srs860x_x")
        y_series = self._series_or_derived("srs860x_y")

        finite_r = r_series.dropna()
        if not finite_r.empty:
            summary["map_r_min"] = float(finite_r.min())
            summary["map_r_max"] = float(finite_r.max())

            peak_idx = finite_r.idxmax()
            trough_idx = finite_r.idxmin()

            peak_row = self._data.loc[peak_idx]
            trough_row = self._data.loc[trough_idx]

            if isinstance(peak_row, pd.DataFrame):
                peak_row = peak_row.iloc[0]
            if isinstance(trough_row, pd.DataFrame):
                trough_row = trough_row.iloc[0]

            summary["map_r_peak_yoko_voltage"] = float(peak_row[self.PRIMARY_AXIS_RAW])
            summary["map_r_peak_yoko_two_voltage"] = float(peak_row[self.SECONDARY_AXIS_RAW])
            summary["map_r_trough_yoko_voltage"] = float(trough_row[self.PRIMARY_AXIS_RAW])
            summary["map_r_trough_yoko_two_voltage"] = float(trough_row[self.SECONDARY_AXIS_RAW])

        finite_theta = theta_series.dropna()
        if not finite_theta.empty:
            summary["map_theta_range"] = self._circular_span_deg(finite_theta)

        finite_x = x_series.dropna()
        if not finite_x.empty and finite_x.min() < 0 < finite_x.max():
            summary["map_x_sign_change_present"] = 1.0

        finite_y = y_series.dropna()
        if not finite_y.empty and finite_y.min() < 0 < finite_y.max():
            summary["map_y_sign_change_present"] = 1.0

        self._map_summary = summary

    def _get_map_summary_value(self, key: str) -> Any:
        """Return a stored map-summary value."""
        value = self._map_summary.get(key, float("nan"))
        if isinstance(value, np.generic):
            return value.item()
        return value

    def _get_interpolation_mode(self) -> str:
        return self._interp_mode

    def _get_points_in_dataset(self) -> int:
        if self._data is None:
            return 0
        return int(len(self._data))

    def describe_photoresponse_map(self) -> Dict[str, Any]:
        """
        Return a compact empirical summary of the 2D photoresponse map.
        """
        axis_1_bounds = self._axis_bounds.get(self.PRIMARY_AXIS_RAW, (float("nan"), float("nan")))
        axis_2_bounds = self._axis_bounds.get(self.SECONDARY_AXIS_RAW, (float("nan"), float("nan")))

        summary = {
            "contribution_id": self.CONTRIBUTION_ID,
            "data_file": str(self.data_file),
            "loaded_points": self._get_points_in_dataset(),
            "interpolation_mode": self._interp_mode,
            "axis_1": {
                "name": self.PRIMARY_AXIS_RAW,
                "unit": self._units.get(self.PRIMARY_AXIS_RAW, "V"),
                "min": float(axis_1_bounds[0]),
                "max": float(axis_1_bounds[1]),
            },
            "axis_2": {
                "name": self.SECONDARY_AXIS_RAW,
                "unit": self._units.get(self.SECONDARY_AXIS_RAW, "V"),
                "min": float(axis_2_bounds[0]),
                "max": float(axis_2_bounds[1]),
            },
            "map_r_min": self._get_map_summary_value("map_r_min"),
            "map_r_max": self._get_map_summary_value("map_r_max"),
            "map_theta_range": self._get_map_summary_value("map_theta_range"),
            "map_x_sign_change_present": bool(
                self._get_map_summary_value("map_x_sign_change_present")
            ),
            "map_y_sign_change_present": bool(
                self._get_map_summary_value("map_y_sign_change_present")
            ),
            "map_r_peak_yoko_voltage": self._get_map_summary_value("map_r_peak_yoko_voltage"),
            "map_r_peak_yoko_two_voltage": self._get_map_summary_value(
                "map_r_peak_yoko_two_voltage"
            ),
            "map_r_trough_yoko_voltage": self._get_map_summary_value("map_r_trough_yoko_voltage"),
            "map_r_trough_yoko_two_voltage": self._get_map_summary_value(
                "map_r_trough_yoko_two_voltage"
            ),
        }

        features = []
        if np.isfinite(summary["map_r_min"]) and np.isfinite(summary["map_r_max"]):
            features.append(
                f"R spans from {summary['map_r_min']:.6g} to {summary['map_r_max']:.6g} "
                f"{self._units.get('srs860x_r', 'V')}"
            )
        if summary["map_x_sign_change_present"]:
            features.append("X changes sign across the 2D map")
        if summary["map_y_sign_change_present"]:
            features.append("Y changes sign across the 2D map")
        if np.isfinite(summary["map_theta_range"]):
            features.append(
                f"theta shows a circular phase span of about {summary['map_theta_range']:.3g} "
                f"{self._units.get('srs860x_theta', 'deg')}"
            )
        if np.isfinite(summary["map_r_peak_yoko_voltage"]) and np.isfinite(
            summary["map_r_peak_yoko_two_voltage"]
        ):
            features.append(
                "peak R occurs near "
                f"({summary['map_r_peak_yoko_voltage']:.6g}, "
                f"{summary['map_r_peak_yoko_two_voltage']:.6g}) "
                f"{self._units.get(self.PRIMARY_AXIS_RAW, 'V')}"
            )

        summary["headline_features"] = features
        return summary

    def feature_report(self) -> str:
        """Return a short plain-text summary of the map features."""
        if self._data is None or self._data.empty:
            return "No numeric dataset loaded; the instrument is operating in simulation mode."

        features = self.describe_photoresponse_map().get("headline_features", [])
        if not features:
            return "Numeric dataset loaded, but no feature summary could be constructed."
        return "; ".join(features)

    # ---------------------------------------------------------------------
    # Standard instrument helpers
    # ---------------------------------------------------------------------

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    @staticmethod
    def _json_safe(value: Any) -> Any:
        """Convert values to snapshot-friendly Python types."""
        if isinstance(value, np.generic):
            return value.item()
        if isinstance(value, complex):
            return str(value)
        return value

    def snapshot_base(
        self,
        update: Optional[bool] = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """Create a snapshot of the instrument state."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["load_error"] = self._load_error
        snap["interpolation_mode"] = self._interp_mode
        snap["units"] = {k: self._json_safe(v) for k, v in self._units.items()}

        if self._raw_data is not None:
            snap["raw_data_shape"] = tuple(self._raw_data.shape)
            snap["raw_columns"] = list(self._raw_data.columns)

        if self._data is not None:
            snap["numeric_data_shape"] = tuple(self._data.shape)

        snap["metadata_excerpt"] = {
            k: self._json_safe(v) for k, v in list(self._metadata.items())[:20]
        }
        snap["map_summary"] = {
            k: self._json_safe(v) for k, v in self.describe_photoresponse_map().items()
        }
        snap["feature_report"] = self.feature_report()
        return snap

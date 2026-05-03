"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-RYXL625S2.

This device represents a spatially resolved STM/STS dI/dV line-cut. The CSV is
interpreted as a 2D grid where:
- the first column contains bias voltage values in mV
- the remaining numeric column headers are spatial positions x in nm
- each matrix entry is dI/dV in arbitrary units
"""

import time
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import RegularGridInterpolator

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False
    RegularGridInterpolator = None


__all__ = ["Device_QDB_RYXL625S2"]


class Device_QDB_RYXL625S2(DummyBase):
    """
    Virtual QCoDeS instrument for a spatially resolved dI/dV line-cut.

    The underlying dataset is interpreted as a regular 2D spectroscopy grid:
    bias voltage (mV) versus position x (nm), with dI/dV (arb. unit) as the
    measured response.

    Exposed parameters:
    - bias_voltage: independent, continuous, mV
    - position_x: independent, continuous, nm
    - dI_dV: dependent, interpolated 2D response at current bias_voltage and position_x
    - dI_dV_x_<position>_nm: dependent, fixed-position spectra versus bias_voltage
    """

    CONTRIBUTION_ID = "QDB-RYXL625S2"
    DEFAULT_DATA_FILE = (
        r".data\QDB-RYXL625S2_Extended Data Figure 9b.csv"
    )
    DEFAULT_POSITIONS_NM = np.round(np.arange(45, dtype=float) * 3.2375, 4)
    DEFAULT_BIAS_AXIS_MV = np.arange(-60.0, 61.0, 1.0)

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional path to the CSV file. If omitted, the default
                contribution path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Internal state for independent parameters and optional sweep-rate limiting.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        # Parsed data and metadata.
        self._raw_dataframe: Optional[pd.DataFrame] = None
        self._data_source: str = "unknown"
        self._load_warning: Optional[str] = None
        self._csv_first_column_name: str = "Position x (nm) →"
        self._bias_axis_label: str = "Bias voltage (mV)"
        self._signal_label: str = "dI/dV (arb. unit)"

        self._bias_axis: np.ndarray = np.array([], dtype=float)
        self._position_axis: np.ndarray = np.array([], dtype=float)
        self._didv_grid: np.ndarray = np.empty((0, 0), dtype=float)

        self._bias_min: float = -60.0
        self._bias_max: float = 60.0
        self._position_min: float = 0.0
        self._position_max: float = 142.45

        self._position_to_column_index: Dict[str, int] = {}
        self._fixed_position_param_map: Dict[str, float] = {}
        self._fixed_position_param_names: List[str] = []

        self._regular_grid_interpolator = None
        self._interpolation_mode: str = "nested_linear"

        self._load_data()
        self._refresh_axis_metadata()
        self._setup_interpolation()
        self._initialize_parameter_state()
        self._setup_parameters()

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the provided data file path.

        Windows-style absolute paths are preserved as-is even on non-Windows hosts.
        Relative paths are resolved against the current working directory when possible.
        """
        path_str = str(data_file)
        path = Path(path_str).expanduser()

        if path.exists():
            return path

        # Avoid rewriting Windows drive-style paths on non-Windows systems.
        if not path.is_absolute() and ":" not in path_str:
            candidate = Path.cwd() / path
            if candidate.exists():
                return candidate

        return path

    @staticmethod
    def _clean_header(value: Any) -> str:
        """Convert a CSV header cell into a clean string."""
        if pd.isna(value):
            return ""
        return str(value).replace("\ufeff", "").strip()

    def _safe_float(self, value: Any) -> float:
        """Best-effort float conversion that returns NaN on failure."""
        text = self._clean_header(value)
        if text == "":
            return float("nan")
        try:
            return float(text)
        except Exception:
            return float("nan")

    def _looks_like_grid_dataframe(self, df: pd.DataFrame) -> bool:
        """
        Heuristically determine whether a DataFrame already has the expected
        header layout: first column non-numeric label, remaining columns mostly numeric positions.
        """
        if df is None or df.shape[1] < 2:
            return False

        numeric_headers = 0
        for header in df.columns[1:]:
            if np.isfinite(self._safe_float(header)):
                numeric_headers += 1

        return numeric_headers >= 2

    def _looks_like_long_form_dataframe(self, df: pd.DataFrame) -> bool:
        """Return True when the CSV is already a tidy bias/position/signal table."""
        normalized_cols = {self._clean_header(col).lower() for col in df.columns}
        return {"bias_voltage", "position_x", "di_dv"}.issubset(normalized_cols)

    def _read_dataframe_with_fallbacks(self, path: Path) -> pd.DataFrame:
        """
        Read a CSV with robust fallback behavior.

        First tries standard header parsing. If that does not look like the expected
        grid format, tries reading without headers and promotes the first row to headers.
        """
        encodings = ("utf-8-sig", "utf-8", "cp1252", "latin1")
        errors: List[str] = []

        # First attempt: normal CSV with header row.
        for encoding in encodings:
            try:
                df = pd.read_csv(path, encoding=encoding)
                df = df.copy()
                df.columns = [self._clean_header(col) for col in df.columns]
                if self._looks_like_grid_dataframe(df):
                    return df
            except Exception as exc:
                errors.append(f"header=0, encoding={encoding}: {exc}")

        # Second attempt: headerless, then promote first row to header.
        for encoding in encodings:
            try:
                df_raw = pd.read_csv(path, encoding=encoding, header=None)
                if df_raw.shape[0] < 2 or df_raw.shape[1] < 2:
                    continue

                header_row = [self._clean_header(v) for v in df_raw.iloc[0].tolist()]
                df = df_raw.iloc[1:].reset_index(drop=True).copy()
                df.columns = header_row

                if self._looks_like_grid_dataframe(df):
                    return df
            except Exception as exc:
                errors.append(f"header=None, encoding={encoding}: {exc}")

        raise ValueError(
            "Could not parse the CSV into the expected spectroscopy grid format. "
            + " | ".join(errors[-4:])
        )

    def _parse_linecut_dataframe(
        self, df: pd.DataFrame
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """
        Parse the CSV DataFrame into bias axis, position axis, and dI/dV grid.

        Returns:
            bias_axis_mV, position_axis_nm, didv_grid
        """
        if df.shape[1] < 2:
            raise ValueError("CSV must contain at least two columns.")

        df = df.copy()
        self._csv_first_column_name = self._clean_header(df.columns[0])

        # Identify numeric position columns from headers.
        position_pairs: List[Tuple[float, str]] = []
        for col in df.columns[1:]:
            pos_nm = self._safe_float(col)
            if np.isfinite(pos_nm):
                position_pairs.append((float(pos_nm), col))

        if len(position_pairs) < 2:
            raise ValueError("Could not find enough numeric position columns in the CSV header.")

        # Sort positions numerically and preserve the associated original column names.
        position_pairs.sort(key=lambda item: item[0])
        position_axis = np.array([p for p, _ in position_pairs], dtype=float)
        position_cols = [c for _, c in position_pairs]

        # Parse first column as bias voltage.
        bias_series = pd.to_numeric(df.iloc[:, 0], errors="coerce")
        data_numeric = df[position_cols].apply(pd.to_numeric, errors="coerce")

        # Inspect any non-numeric first-column rows for metadata labels.
        metadata_rows = df.loc[bias_series.isna()]
        if not metadata_rows.empty:
            first_meta = metadata_rows.iloc[0]
            axis_label_candidate = self._clean_header(first_meta.iloc[0])
            signal_label_candidate = (
                self._clean_header(first_meta.iloc[1]) if len(first_meta) > 1 else ""
            )

            if axis_label_candidate and axis_label_candidate.lower() != "nan":
                self._bias_axis_label = axis_label_candidate
            if signal_label_candidate and signal_label_candidate.lower() != "nan":
                self._signal_label = signal_label_candidate

        # Keep only rows with a numeric bias and at least one valid dI/dV value.
        valid_rows = bias_series.notna() & data_numeric.notna().any(axis=1)
        if not valid_rows.any():
            raise ValueError("No numeric spectroscopy rows found after CSV parsing.")

        bias_axis = bias_series.loc[valid_rows].to_numpy(dtype=float)
        didv_grid = data_numeric.loc[valid_rows, position_cols].to_numpy(dtype=float)

        # Sort the bias axis and grid.
        bias_sort = np.argsort(bias_axis)
        bias_axis = bias_axis[bias_sort]
        didv_grid = didv_grid[bias_sort, :]

        # Average duplicate bias rows if necessary.
        bias_axis, didv_grid = self._collapse_duplicate_bias_rows(bias_axis, didv_grid)

        if bias_axis.size < 2 or position_axis.size < 2:
            raise ValueError("Parsed dataset is too small for interpolation.")

        return bias_axis, position_axis, didv_grid

    def _parse_long_form_dataframe(
        self, df: pd.DataFrame
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Parse a tidy long-form CSV with explicit bias, position, and dI/dV columns."""
        df = df.copy()
        df.columns = [self._clean_header(col) for col in df.columns]

        clean = df[["bias_voltage", "position_x", "dI_dV"]].apply(pd.to_numeric, errors="coerce")
        clean = clean.replace([np.inf, -np.inf], np.nan).dropna()
        if clean.empty:
            raise ValueError("No numeric rows found in long-form CSV.")

        pivot = (
            clean.groupby(["bias_voltage", "position_x"], as_index=False)["dI_dV"]
            .mean()
            .pivot(index="bias_voltage", columns="position_x", values="dI_dV")
            .sort_index(axis=0)
            .sort_index(axis=1)
        )

        bias_axis = pivot.index.to_numpy(dtype=float)
        position_axis = pivot.columns.to_numpy(dtype=float)
        didv_grid = pivot.to_numpy(dtype=float)
        if bias_axis.size < 2 or position_axis.size < 2:
            raise ValueError("Long-form CSV is too small for interpolation.")

        self._csv_first_column_name = "bias_voltage"
        self._bias_axis_label = "bias_voltage"
        self._signal_label = "dI_dV"
        return bias_axis, position_axis, didv_grid

    def _collapse_duplicate_bias_rows(
        self, bias_axis: np.ndarray, didv_grid: np.ndarray
    ) -> Tuple[np.ndarray, np.ndarray]:
        """Average rows that share identical bias values."""
        unique_bias, inverse = np.unique(bias_axis, return_inverse=True)
        if unique_bias.size == bias_axis.size:
            return bias_axis, didv_grid

        averaged_grid = np.full((unique_bias.size, didv_grid.shape[1]), np.nan, dtype=float)
        for idx in range(unique_bias.size):
            rows = didv_grid[inverse == idx]
            averaged_grid[idx, :] = self._nanmean_columns(rows)

        return unique_bias.astype(float), averaged_grid

    @staticmethod
    def _nanmean_columns(rows: np.ndarray) -> np.ndarray:
        """Compute a NaN-aware mean over rows without emitting warnings."""
        rows = np.asarray(rows, dtype=float)
        out = np.full(rows.shape[1], np.nan, dtype=float)
        for col_idx in range(rows.shape[1]):
            column = rows[:, col_idx]
            finite = np.isfinite(column)
            if np.any(finite):
                out[col_idx] = float(np.mean(column[finite]))
        return out

    def _build_simulated_data(self, reason: str) -> None:
        """
        Build a deterministic synthetic dataset when the CSV is unavailable.

        The synthetic dataset qualitatively mimics a gapped line-cut with a narrow
        low-bias feature localized near the center of the scan.
        """
        self._load_warning = reason
        self._data_source = "simulated"
        self._raw_dataframe = None
        self._csv_first_column_name = "Position x (nm) →"
        self._bias_axis_label = "Bias voltage (mV)"
        self._signal_label = "dI/dV (arb. unit)"

        self._bias_axis = self.DEFAULT_BIAS_AXIS_MV.astype(float).copy()
        self._position_axis = self.DEFAULT_POSITIONS_NM.astype(float).copy()

        b = self._bias_axis[:, None]
        x = self._position_axis[None, :]

        background = 1.05 + 0.16 * np.cos(x / 19.0) + 0.05 * np.sin(b / 10.5)
        gap_depth = 0.62 + 0.20 * np.cos((x - 72.0) / 24.0)
        gap_width = 10.0 + 2.0 * np.sin(x / 28.0)
        gap_suppression = gap_depth * np.exp(-0.5 * (b / gap_width) ** 2)

        localized_peak = (
            0.72 * np.exp(-0.5 * ((x - 71.225) / 7.5) ** 2) * np.exp(-0.5 * (b / 2.0) ** 2)
        )

        didv = background - gap_suppression + localized_peak
        self._didv_grid = np.clip(didv, 0.01, None)

        warnings.warn(
            f"{reason}. Falling back to a deterministic simulated line-cut.",
            RuntimeWarning,
        )

    def _load_data(self) -> None:
        """Load and parse the CSV file, or fall back to a simulated dataset."""
        if not self.data_file.exists():
            self._build_simulated_data(f"Data file not found: {self.data_file}")
            return

        try:
            direct_df = pd.read_csv(self.data_file)
            direct_df.columns = [self._clean_header(col) for col in direct_df.columns]
            if self._looks_like_long_form_dataframe(direct_df):
                df = direct_df
                bias_axis, position_axis, didv_grid = self._parse_long_form_dataframe(df)
            else:
                df = self._read_dataframe_with_fallbacks(self.data_file)
                bias_axis, position_axis, didv_grid = self._parse_linecut_dataframe(df)

            self._raw_dataframe = df
            self._bias_axis = bias_axis
            self._position_axis = position_axis
            self._didv_grid = didv_grid
            self._data_source = "csv"
            self._load_warning = None
        except Exception as exc:
            self._build_simulated_data(f"Could not parse data file {self.data_file}: {exc}")

    def _refresh_axis_metadata(self) -> None:
        """Refresh cached limits and lookup tables after data loading."""
        self._bias_min = float(np.nanmin(self._bias_axis))
        self._bias_max = float(np.nanmax(self._bias_axis))
        self._position_min = float(np.nanmin(self._position_axis))
        self._position_max = float(np.nanmax(self._position_axis))

        self._position_to_column_index = {
            self._position_key(pos_nm): idx for idx, pos_nm in enumerate(self._position_axis)
        }

    def _setup_interpolation(self) -> None:
        """
        Set up interpolation.

        Uses scipy RegularGridInterpolator when available and the grid contains no NaNs.
        Otherwise falls back to a robust nested linear interpolation implemented with NumPy.
        """
        self._regular_grid_interpolator = None
        self._interpolation_mode = "nested_linear"

        if (
            HAS_SCIPY
            and self._bias_axis.size >= 2
            and self._position_axis.size >= 2
            and np.isfinite(self._didv_grid).all()
        ):
            self._regular_grid_interpolator = RegularGridInterpolator(
                (self._bias_axis, self._position_axis),
                self._didv_grid,
                method="linear",
                bounds_error=False,
                fill_value=np.nan,
            )
            self._interpolation_mode = "scipy_regular_grid"

    def _initialize_parameter_state(self) -> None:
        """Initialize internal state for independent QCoDeS parameters."""
        now = time.time()

        bias_default = self._preferred_axis_value(self._bias_axis, 0.0)
        position_default = self._preferred_axis_value(self._position_axis, 0.0)

        self._param_values["bias_voltage"] = float(bias_default)
        self._param_timestamps["bias_voltage"] = now

        self._param_values["position_x"] = float(position_default)
        self._param_timestamps["position_x"] = now

    @staticmethod
    def _preferred_axis_value(axis: np.ndarray, preferred: float) -> float:
        """Return a preferred default if it lies within the axis, else the axis midpoint."""
        axis = np.asarray(axis, dtype=float)
        if axis.size == 0:
            return float(preferred)

        axis_min = float(np.nanmin(axis))
        axis_max = float(np.nanmax(axis))

        if axis_min <= preferred <= axis_max:
            return float(preferred)

        return float(axis[len(axis) // 2])

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for the loaded spectroscopy dataset."""
        # Independent bias axis.
        self.add_parameter(
            "bias_voltage",
            label="Bias voltage",
            unit="mV",
            get_cmd=lambda: self._param_values["bias_voltage"],
            set_cmd=lambda value: self._set_param("bias_voltage", value),
            vals=Numbers(self._bias_min, self._bias_max),
        )

        # Independent spatial coordinate used by the 2D interpolated dI/dV parameter.
        self.add_parameter(
            "position_x",
            label="Position x",
            unit="nm",
            get_cmd=lambda: self._param_values["position_x"],
            set_cmd=lambda value: self._set_param("position_x", value),
            vals=Numbers(self._position_min, self._position_max),
        )

        # Main 2D interpolated measurement.
        self.add_parameter(
            "dI_dV",
            label="dI/dV",
            unit="arb. unit",
            get_cmd=self._get_didv,
        )

        # Fixed-position spectra corresponding to each numeric CSV position column.
        for position_nm in self._position_axis:
            param_name = self._make_fixed_position_param_name(position_nm)
            self._fixed_position_param_map[param_name] = float(position_nm)
            self._fixed_position_param_names.append(param_name)

            self.add_parameter(
                param_name,
                label=f"dI/dV @ x = {self._format_position_text(position_nm)} nm",
                unit="arb. unit",
                get_cmd=lambda position_nm=position_nm: self._get_didv_at_fixed_position(
                    position_nm
                ),
            )

    def _set_param(self, param_name: str, value: float) -> None:
        """
        Set an independent parameter value.

        If a max sweep rate is configured for the parameter in self._param_rates,
        it is enforced here using timestamps and previous values.
        """
        value = float(value)
        if not np.isfinite(value):
            raise ValueError(f"Non-finite value supplied for parameter {param_name}: {value}")

        max_rate = self._param_rates.get(param_name)
        current_time = time.time()

        if max_rate is not None and param_name in self._param_values:
            previous_value = float(self._param_values[param_name])
            previous_time = float(self._param_timestamps.get(param_name, current_time))
            dt = current_time - previous_time
            dv = abs(value - previous_value)

            if dt <= 0:
                actual_rate = float("inf") if dv > 0 else 0.0
            else:
                actual_rate = dv / dt

            if actual_rate > max_rate:
                raise ValueError(
                    f"Sweep rate {actual_rate:.6g} exceeds maximum allowed rate "
                    f"{max_rate:.6g} for parameter {param_name}"
                )

        self._param_values[param_name] = value
        self._param_timestamps[param_name] = current_time

    def _get_didv(self) -> float:
        """Return interpolated dI/dV at the current bias_voltage and position_x."""
        bias_voltage = self._param_values.get("bias_voltage", 0.0)
        position_x = self._param_values.get("position_x", 0.0)
        return self._interpolate_didv(bias_voltage, position_x)

    def _get_didv_at_fixed_position(self, position_nm: float) -> float:
        """
        Return dI/dV at the current bias_voltage for a fixed measured position.

        For exact measured positions this uses 1D interpolation along the bias axis
        using the corresponding CSV column trace.
        """
        bias_voltage = self._param_values.get("bias_voltage", 0.0)
        column_idx = self._position_to_column_index.get(self._position_key(position_nm))

        if column_idx is not None:
            trace = self._didv_grid[:, column_idx]
            return self._interp1d_masked(self._bias_axis, trace, bias_voltage)

        return self._interpolate_didv(bias_voltage, position_nm)

    def _interpolate_didv(self, bias_voltage: float, position_x: float) -> float:
        """
        Interpolate the 2D dI/dV grid at an arbitrary bias_voltage and position_x.
        """
        bias_voltage = float(bias_voltage)
        position_x = float(position_x)

        if self._regular_grid_interpolator is not None:
            value = self._regular_grid_interpolator((bias_voltage, position_x))
            value = float(np.asarray(value))
            return value if np.isfinite(value) else float("nan")

        # Robust nested interpolation fallback:
        # 1) interpolate each bias row along position
        # 2) interpolate those row results along bias
        row_values = np.array(
            [
                self._interp1d_masked(self._position_axis, row, position_x)
                for row in self._didv_grid
            ],
            dtype=float,
        )

        return self._interp1d_masked(self._bias_axis, row_values, bias_voltage)

    @staticmethod
    def _interp1d_masked(axis: np.ndarray, values: np.ndarray, query: float) -> float:
        """
        Perform linear interpolation on a 1D trace while ignoring NaNs.

        Returns NaN if interpolation is impossible or if the query is outside the axis range.
        """
        axis = np.asarray(axis, dtype=float)
        values = np.asarray(values, dtype=float)
        query = float(query)

        mask = np.isfinite(axis) & np.isfinite(values)
        if not np.any(mask):
            return float("nan")

        x = axis[mask]
        y = values[mask]

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        if x.size == 0:
            return float("nan")

        if x.size == 1:
            return float(y[0]) if np.isclose(query, x[0]) else float("nan")

        eps = 1e-12 * max(1.0, abs(float(x[0])), abs(float(x[-1])))
        if query < x[0] - eps or query > x[-1] + eps:
            return float("nan")

        clipped_query = min(max(query, float(x[0])), float(x[-1]))
        return float(np.interp(clipped_query, x, y))

    @staticmethod
    def _position_key(position_nm: float) -> str:
        """Stable string key for position lookups."""
        return f"{float(position_nm):.6f}"

    @staticmethod
    def _format_position_text(position_nm: float) -> str:
        """Human-readable float formatting for labels."""
        return f"{float(position_nm):.6f}".rstrip("0").rstrip(".")

    def _make_fixed_position_param_name(self, position_nm: float) -> str:
        """Convert a numeric position into a QCoDeS-safe parameter name."""
        text = self._format_position_text(position_nm)
        text = text.replace("-", "m").replace(".", "p")
        return f"dI_dV_x_{text}_nm"

    def get_available_positions(self) -> List[float]:
        """Return the discrete measured position values available in the dataset."""
        return [float(v) for v in self._position_axis.tolist()]

    def get_available_biases(self) -> List[float]:
        """Return the discrete measured bias values available in the dataset."""
        return [float(v) for v in self._bias_axis.tolist()]

    def get_spectrum_at_position(self, position_x: float) -> Tuple[np.ndarray, np.ndarray]:
        """
        Return a full dI/dV spectrum at the requested position.

        Args:
            position_x: Position along the line-cut in nm.

        Returns:
            Tuple of (bias_axis_mV, didv_trace).
        """
        position_x = float(position_x)
        if position_x < self._position_min or position_x > self._position_max:
            raise ValueError(
                f"position_x={position_x} nm outside valid range "
                f"[{self._position_min}, {self._position_max}] nm"
            )

        column_idx = self._position_to_column_index.get(self._position_key(position_x))
        if column_idx is not None:
            return self._bias_axis.copy(), self._didv_grid[:, column_idx].copy()

        trace = np.array(
            [self._interpolate_didv(bias_voltage, position_x) for bias_voltage in self._bias_axis],
            dtype=float,
        )
        return self._bias_axis.copy(), trace

    def get_linecut_at_bias(self, bias_voltage: float) -> Tuple[np.ndarray, np.ndarray]:
        """
        Return a spatial dI/dV line-cut at the requested bias.

        Args:
            bias_voltage: Bias voltage in mV.

        Returns:
            Tuple of (position_axis_nm, didv_linecut).
        """
        bias_voltage = float(bias_voltage)
        if bias_voltage < self._bias_min or bias_voltage > self._bias_max:
            raise ValueError(
                f"bias_voltage={bias_voltage} mV outside valid range "
                f"[{self._bias_min}, {self._bias_max}] mV"
            )

        exact_idx = np.where(np.isclose(self._bias_axis, bias_voltage, atol=1e-12, rtol=0.0))[0]
        if exact_idx.size > 0:
            return self._position_axis.copy(), self._didv_grid[int(exact_idx[0]), :].copy()

        linecut = np.array(
            [
                self._interp1d_masked(self._bias_axis, self._didv_grid[:, col_idx], bias_voltage)
                for col_idx in range(self._didv_grid.shape[1])
            ],
            dtype=float,
        )
        return self._position_axis.copy(), linecut

    def get_idn(self) -> Dict[str, str]:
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
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Create a snapshot of the instrument state and loaded dataset metadata."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_source"] = self._data_source
        snap["csv_first_column_name"] = self._csv_first_column_name
        snap["bias_axis_label"] = self._bias_axis_label
        snap["signal_label"] = self._signal_label
        snap["bias_range_mV"] = [self._bias_min, self._bias_max]
        snap["position_range_nm"] = [self._position_min, self._position_max]
        snap["bias_point_count"] = int(self._bias_axis.size)
        snap["position_point_count"] = int(self._position_axis.size)
        snap["grid_shape"] = list(self._didv_grid.shape)
        snap["interpolation_mode"] = self._interpolation_mode
        snap["fixed_position_parameter_count"] = len(self._fixed_position_param_names)
        snap["fixed_position_parameters"] = list(self._fixed_position_param_names)
        if self._raw_dataframe is not None:
            snap["raw_dataframe_shape"] = list(self._raw_dataframe.shape)
        if self._load_warning is not None:
            snap["load_warning"] = self._load_warning
        return snap

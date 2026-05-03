"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-WJ3FWNJMS

This instrument represents temperature-resolved differential-conductance bias sweeps
extracted from a supplementary CSV export. The source data are organized as repeated
temperature blocks with bias and dI/dV columns for 4.2, 5, 20, 40, 60, 80, and 100 K.

The class exposes:
- A general 2D virtual transport interface via temperature and bias parameters
- Fixed-temperature bias controls and corresponding dI/dV readouts for each sweep
- Read-only analysis parameters that summarize temperature evolution of a prominent
  bias-dependent feature
"""

from __future__ import annotations

import re
import time
import warnings
from functools import partial
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes import Parameter
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_WJ3FWNJMS(DummyBase):
    """
    Virtual quantum transport device based on temperature-indexed bias-series data.

    The underlying dataset contains differential conductance dI/dV as a function of
    bias for several discrete temperatures. Internally, the instrument converts the
    wide block-form CSV into a long-form table with columns:
        - temperature_K
        - bias_meV
        - dI_dV_nS

    A general measurement channel `dI_dV` is provided as a function of two independent
    parameters:
        - temperature [K]
        - bias [meV]

    Additionally, each measured temperature sweep is exposed through separate
    fixed-temperature parameters such as:
        - bias_4p2K, dI_dV_4p2K
        - bias_5K, dI_dV_5K
        - ...
        - bias_100K, dI_dV_100K
    """

    CONTRIBUTION_ID = "QDB-WJ3FWNJMS"
    DEFAULT_DATA_FILE = r".data\QDB-WJ3FWNJMS_fig1d.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV data file. If omitted, the default
                qdevbench path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(data_file) if data_file is not None else Path(self.DEFAULT_DATA_FILE)

        # Raw and parsed data containers.
        self._raw_data: Optional[pd.DataFrame] = None
        self._data_long: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        # Interpolation and axis metadata.
        self._bias_interpolators: Dict[float, Any] = {}
        self._per_temperature_data: Dict[float, pd.DataFrame] = {}
        self._temperature_grid: np.ndarray = np.array([], dtype=float)
        self._reference_bias_axis: np.ndarray = np.array([], dtype=float)
        self._temperature_suffix_map: Dict[float, str] = {}
        self._temperature_bounds: Tuple[float, float] = (4.2, 100.0)
        self._bias_bounds: Tuple[float, float] = (-200.0, 200.0)
        self._default_temperature: float = 4.2
        self._default_bias: float = 0.0

        # Parameter bookkeeping.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        # Derived analysis cache.
        self._analysis: Dict[str, Any] = {}

        # Data source status.
        self._using_fallback_data: bool = False

        self._load_data()
        self._setup_interpolation()
        self._analyze_temperature_dependence()
        self._setup_parameters()

    @staticmethod
    def _parse_temperature_header(header: str) -> Optional[float]:
        """
        Parse a temperature header such as '4.2 K' into a float.

        Args:
            header: Column name from the CSV file.

        Returns:
            Temperature in kelvin if parsing succeeds, otherwise None.
        """
        match = re.match(r"^\s*([-+]?\d+(?:\.\d+)?)\s*K\s*$", str(header))
        if match is None:
            return None
        return float(match.group(1))

    @staticmethod
    def _temperature_to_suffix(temperature: float) -> str:
        """
        Convert a temperature value to the fixed-parameter suffix used in names.

        Examples:
            4.2 -> '4p2K'
            5.0 -> '5K'
            20.0 -> '20K'
        """
        text = f"{float(temperature):g}"
        text = text.replace("-", "m").replace(".", "p")
        return f"{text}K"

    @staticmethod
    def _collapse_duplicate_x(x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """
        Average repeated x values and return sorted unique x/y arrays.
        """
        frame = pd.DataFrame({"x": x, "y": y})
        frame = frame.replace([np.inf, -np.inf], np.nan).dropna()
        if frame.empty:
            return np.array([], dtype=float), np.array([], dtype=float)

        grouped = frame.groupby("x", as_index=False)["y"].mean().sort_values("x")
        return grouped["x"].to_numpy(dtype=float), grouped["y"].to_numpy(dtype=float)

    def _candidate_paths(self, path: Path) -> List[Path]:
        """
        Generate reasonable candidate paths for loading the data file.
        """
        candidates: List[Path] = [path]

        # Also try paths relative to the current working directory and the module path.
        try:
            candidates.append((Path.cwd() / path).resolve())
        except Exception:
            pass

        try:
            candidates.append((Path(__file__).resolve().parent / path).resolve())
        except Exception:
            pass

        # Remove duplicates while preserving order.
        unique_candidates: List[Path] = []
        seen = set()
        for candidate in candidates:
            key = str(candidate)
            if key not in seen:
                unique_candidates.append(candidate)
                seen.add(key)
        return unique_candidates

    def _load_data(self) -> None:
        """
        Load the transport dataset and convert it into long-form numeric data.

        If the requested file is not available, a deterministic fallback dataset is
        generated so that the instrument remains functional.
        """
        raw: Optional[pd.DataFrame] = None
        selected_path: Optional[Path] = None
        load_errors: List[str] = []

        for candidate in self._candidate_paths(self.data_file):
            try:
                if candidate.exists():
                    raw = pd.read_csv(candidate)
                    selected_path = candidate
                    break
            except Exception as exc:
                load_errors.append(f"{candidate}: read_csv failed with {exc}")

            # Try Excel as a backup in case the file was mislabeled.
            try:
                if candidate.exists():
                    raw = pd.read_excel(candidate)
                    selected_path = candidate
                    break
            except Exception as exc:
                load_errors.append(f"{candidate}: read_excel failed with {exc}")

        if raw is None:
            warnings.warn(
                f"Data file not found or unreadable for {self.CONTRIBUTION_ID}. "
                f"Using deterministic fallback data. Details: {load_errors}"
            )
            self._using_fallback_data = True
            self._raw_data = None
            self._data_long = self._create_fallback_dataset()
            self._data = self._data_long.copy()
            return

        self.data_file = selected_path if selected_path is not None else self.data_file
        self._raw_data = raw

        long_data = self._parse_block_format(raw)
        if long_data.empty:
            long_data = self._parse_long_format(raw)

        if long_data.empty:
            warnings.warn(
                f"Could not parse data structure from {self.data_file}. "
                "Using deterministic fallback data."
            )
            self._using_fallback_data = True
            self._data_long = self._create_fallback_dataset()
            self._data = self._data_long.copy()
            return

        self._data_long = long_data
        self._data = long_data.copy()

    def _find_companion_measurement_column(
        self, raw: pd.DataFrame, temp_col_index: int
    ) -> Optional[int]:
        """
        Find the dI/dV companion column associated with a temperature header column.

        The source export commonly uses:
            [temperature header] [Unnamed: conductance] [empty separator]
        """
        ncols = raw.shape[1]
        if temp_col_index + 1 >= ncols:
            return None

        # Prefer the next column, but inspect a short look-ahead to handle odd exports.
        candidate_indices = [
            idx for idx in range(temp_col_index + 1, min(temp_col_index + 3, ncols))
        ]
        for idx in candidate_indices:
            try:
                first_entry = str(raw.iloc[0, idx])
            except Exception:
                first_entry = ""
            first_entry_l = first_entry.lower()
            if (
                ("di/dv" in first_entry_l)
                or ("d i/d v" in first_entry_l)
                or ("conductance" in first_entry_l)
            ):
                return idx

        return temp_col_index + 1

    def _parse_block_format(self, raw: pd.DataFrame) -> pd.DataFrame:
        """
        Parse the expected wide block-form CSV structure.

        Expected pattern:
            4.2 K, Unnamed: 1, Unnamed: 2, 5 K, Unnamed: 4, ...
            row 0: Bias (meV), dI/dV (nS), NaN, Bias (meV), dI/dV (nS), ...
        """
        temp_blocks: List[pd.DataFrame] = []
        columns = list(raw.columns)

        for col_index, column_name in enumerate(columns):
            temperature = self._parse_temperature_header(str(column_name))
            if temperature is None:
                continue

            companion_index = self._find_companion_measurement_column(raw, col_index)
            if companion_index is None or companion_index >= len(columns):
                continue

            bias_series = pd.to_numeric(raw.iloc[:, col_index], errors="coerce")
            didv_series = pd.to_numeric(raw.iloc[:, companion_index], errors="coerce")

            valid_mask = bias_series.notna() & didv_series.notna()
            if int(valid_mask.sum()) == 0:
                continue

            block = pd.DataFrame(
                {
                    "temperature_K": float(temperature),
                    "bias_meV": bias_series[valid_mask].to_numpy(dtype=float),
                    "dI_dV_nS": didv_series[valid_mask].to_numpy(dtype=float),
                }
            )
            temp_blocks.append(block)

        if not temp_blocks:
            return pd.DataFrame(columns=["temperature_K", "bias_meV", "dI_dV_nS"])

        long_data = pd.concat(temp_blocks, ignore_index=True)
        long_data = long_data.replace([np.inf, -np.inf], np.nan).dropna()
        long_data = (
            long_data.groupby(["temperature_K", "bias_meV"], as_index=False)["dI_dV_nS"]
            .mean()
            .sort_values(["temperature_K", "bias_meV"])
            .reset_index(drop=True)
        )
        return long_data

    def _parse_long_format(self, raw: pd.DataFrame) -> pd.DataFrame:
        """
        Parse a more conventional long-form table if present.

        Recognized column name patterns include:
            temperature, temp, bias, dI/dV, didv, conductance
        """
        name_map = {str(col).strip().lower(): col for col in raw.columns}

        def find_column(possible_tokens: List[str]) -> Optional[Any]:
            for lowered, original in name_map.items():
                if any(token in lowered for token in possible_tokens):
                    return original
            return None

        temperature_col = find_column(["temperature", "temp"])
        bias_col = find_column(["bias"])
        didv_col = find_column(["di/dv", "di_dv", "didv", "conductance"])

        if temperature_col is None or bias_col is None or didv_col is None:
            return pd.DataFrame(columns=["temperature_K", "bias_meV", "dI_dV_nS"])

        long_data = raw[[temperature_col, bias_col, didv_col]].copy()
        long_data.columns = ["temperature_K", "bias_meV", "dI_dV_nS"]

        for col in long_data.columns:
            long_data[col] = pd.to_numeric(long_data[col], errors="coerce")

        long_data = long_data.replace([np.inf, -np.inf], np.nan).dropna()
        if long_data.empty:
            return pd.DataFrame(columns=["temperature_K", "bias_meV", "dI_dV_nS"])

        long_data = (
            long_data.groupby(["temperature_K", "bias_meV"], as_index=False)["dI_dV_nS"]
            .mean()
            .sort_values(["temperature_K", "bias_meV"])
            .reset_index(drop=True)
        )
        return long_data

    def _create_fallback_dataset(self) -> pd.DataFrame:
        """
        Create a deterministic synthetic dataset that mimics the expected behavior:
        decreasing overall conductance with temperature and a central bias-dependent
        feature that weakens toward higher temperatures.
        """
        temperatures = np.array([4.2, 5.0, 20.0, 40.0, 60.0, 80.0, 100.0], dtype=float)
        bias = np.linspace(-200.0, 200.0, 2001)

        rows: List[pd.DataFrame] = []
        for temp in temperatures:
            edge_conductance = np.interp(temp, [4.2, 100.0], [0.250, 0.145])
            background = edge_conductance + 0.012 * (bias / 200.0) ** 2
            asymmetry = 0.003 * np.tanh(bias / 80.0)

            if temp <= 80.0:
                amplitude = np.interp(temp, [4.2, 80.0], [0.085, 0.0])
            else:
                amplitude = 0.0

            width = 22.0 + 0.18 * temp
            feature = amplitude * np.exp(-((bias / width) ** 2))

            didv = background + asymmetry + feature

            rows.append(
                pd.DataFrame(
                    {
                        "temperature_K": temp,
                        "bias_meV": bias,
                        "dI_dV_nS": didv,
                    }
                )
            )

        long_data = pd.concat(rows, ignore_index=True)
        return long_data

    def _setup_interpolation(self) -> None:
        """
        Build 1D bias interpolators for each temperature.

        The general 2D virtual measurement dI/dV(T, V) is then obtained by:
            1. Interpolating along bias within each measured temperature trace
            2. Interpolating the resulting values along temperature
        """
        if self._data_long is None or self._data_long.empty:
            self._temperature_grid = np.array([4.2], dtype=float)
            self._temperature_bounds = (4.2, 4.2)
            self._bias_bounds = (-200.0, 200.0)
            self._default_temperature = 4.2
            self._default_bias = 0.0
            self._reference_bias_axis = np.array([0.0], dtype=float)
            return

        self._temperature_grid = np.sort(self._data_long["temperature_K"].unique().astype(float))
        self._temperature_bounds = (
            float(np.nanmin(self._temperature_grid)),
            float(np.nanmax(self._temperature_grid)),
        )

        all_bias = self._data_long["bias_meV"].to_numpy(dtype=float)
        self._bias_bounds = (float(np.nanmin(all_bias)), float(np.nanmax(all_bias)))

        self._default_temperature = float(self._temperature_grid[0])
        self._default_bias = (
            0.0
            if self._bias_bounds[0] <= 0.0 <= self._bias_bounds[1]
            else float(np.mean(self._bias_bounds))
        )

        self._bias_interpolators.clear()
        self._per_temperature_data.clear()
        self._temperature_suffix_map.clear()

        longest_trace_size = -1
        reference_bias_axis = None

        for temp in self._temperature_grid:
            temp_df = (
                self._data_long[self._data_long["temperature_K"] == temp]
                .sort_values("bias_meV")
                .reset_index(drop=True)
            )
            bias_vals, didv_vals = self._collapse_duplicate_x(
                temp_df["bias_meV"].to_numpy(dtype=float),
                temp_df["dI_dV_nS"].to_numpy(dtype=float),
            )

            collapsed_df = pd.DataFrame(
                {"temperature_K": float(temp), "bias_meV": bias_vals, "dI_dV_nS": didv_vals}
            )
            self._per_temperature_data[float(temp)] = collapsed_df
            self._temperature_suffix_map[float(temp)] = self._temperature_to_suffix(float(temp))

            if bias_vals.size > longest_trace_size:
                longest_trace_size = int(bias_vals.size)
                reference_bias_axis = bias_vals.copy()

            if bias_vals.size < 2:
                self._bias_interpolators[float(temp)] = None
                continue

            if HAS_SCIPY:
                self._bias_interpolators[float(temp)] = interp1d(
                    bias_vals,
                    didv_vals,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
            else:
                self._bias_interpolators[float(temp)] = (bias_vals, didv_vals)

        self._reference_bias_axis = (
            reference_bias_axis.copy()
            if reference_bias_axis is not None
            else np.array([self._default_bias], dtype=float)
        )

    def _evaluate_fixed_temperature_didv(self, temperature: float, bias: float) -> float:
        """
        Evaluate dI/dV at a fixed measured temperature and arbitrary bias.
        """
        temperature = float(temperature)
        bias = float(bias)

        interpolator = self._bias_interpolators.get(temperature, None)
        if interpolator is None:
            return float("nan")

        if HAS_SCIPY and callable(interpolator):
            value = interpolator(bias)
            value = np.asarray(value).squeeze()
            return float(value) if np.isfinite(value) else float("nan")

        x, y = interpolator
        if x.size < 2:
            return float("nan")
        value = np.interp(bias, x, y, left=np.nan, right=np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _evaluate_didv(self, temperature: float, bias: float) -> float:
        """
        Evaluate the general virtual dI/dV(T, V) measurement.

        Bias is first interpolated within each measured temperature trace, then the
        resulting values are interpolated along temperature.
        """
        temperature = float(temperature)
        bias = float(bias)

        if self._temperature_grid.size == 0:
            return float("nan")

        sampled_temperatures: List[float] = []
        sampled_values: List[float] = []

        for temp in self._temperature_grid:
            value = self._evaluate_fixed_temperature_didv(float(temp), bias)
            if np.isfinite(value):
                sampled_temperatures.append(float(temp))
                sampled_values.append(float(value))

        if not sampled_temperatures:
            return float("nan")

        temps = np.asarray(sampled_temperatures, dtype=float)
        vals = np.asarray(sampled_values, dtype=float)

        exact_match = np.where(np.isclose(temps, temperature, atol=1e-12, rtol=0.0))[0]
        if exact_match.size > 0:
            return float(vals[int(exact_match[0])])

        if temps.size == 1:
            return float("nan")

        if HAS_SCIPY:
            temp_interp = interp1d(
                temps,
                vals,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )
            out = temp_interp(temperature)
            out = np.asarray(out).squeeze()
            return float(out) if np.isfinite(out) else float("nan")

        out = np.interp(temperature, temps, vals, left=np.nan, right=np.nan)
        return float(out) if np.isfinite(out) else float("nan")

    @staticmethod
    def _fit_edge_baseline(
        bias: np.ndarray, conductance: np.ndarray, edge_mask: np.ndarray
    ) -> np.ndarray:
        """
        Fit a linear baseline using high-|bias| edge points.
        """
        xb = np.asarray(bias, dtype=float)[edge_mask]
        yb = np.asarray(conductance, dtype=float)[edge_mask]
        valid = np.isfinite(xb) & np.isfinite(yb)

        if np.count_nonzero(valid) >= 2 and np.unique(xb[valid]).size >= 2:
            coeffs = np.polyfit(xb[valid], yb[valid], deg=1)
            return coeffs[0] * np.asarray(bias, dtype=float) + coeffs[1]

        mean_level = float(np.nanmean(yb[valid])) if np.count_nonzero(valid) > 0 else 0.0
        return np.full_like(np.asarray(conductance, dtype=float), mean_level, dtype=float)

    def _analyze_temperature_dependence(self) -> None:
        """
        Extract simple temperature-dependent analysis metrics from the discrete traces.

        Metrics include:
            - zero_bias_dI_dV_nS
            - high_bias_dI_dV_nS
            - feature_strength_nS
            - feature_center_bias_meV
            - normalized feature strength
            - approximate interval over which the prominent feature becomes strongly
              reduced or disappears
        """
        if self._temperature_grid.size == 0:
            self._analysis = {}
            return

        temps = self._temperature_grid.astype(float)

        zero_bias_values: List[float] = []
        high_bias_values: List[float] = []
        feature_strengths: List[float] = []
        feature_centers: List[float] = []

        for temp in temps:
            trace = self._per_temperature_data.get(float(temp))
            if trace is None or trace.empty:
                zero_bias_values.append(float("nan"))
                high_bias_values.append(float("nan"))
                feature_strengths.append(float("nan"))
                feature_centers.append(float("nan"))
                continue

            bias = trace["bias_meV"].to_numpy(dtype=float)
            didv = trace["dI_dV_nS"].to_numpy(dtype=float)

            if bias.size == 0:
                zero_bias_values.append(float("nan"))
                high_bias_values.append(float("nan"))
                feature_strengths.append(float("nan"))
                feature_centers.append(float("nan"))
                continue

            max_abs_bias = float(np.nanmax(np.abs(bias)))
            edge_threshold = 0.65 * max_abs_bias
            center_half_width = min(50.0, 0.25 * max_abs_bias) if max_abs_bias > 0 else 50.0

            edge_mask = np.abs(bias) >= edge_threshold
            if np.count_nonzero(edge_mask) < 2:
                edge_mask = np.abs(bias) >= 0.5 * max_abs_bias

            center_mask = np.abs(bias) <= center_half_width
            if np.count_nonzero(center_mask) < 3:
                center_mask = np.abs(bias) <= 0.35 * max_abs_bias
            if np.count_nonzero(center_mask) < 1:
                center_mask = np.ones_like(bias, dtype=bool)

            zero_bias = self._evaluate_fixed_temperature_didv(float(temp), 0.0)
            high_bias = (
                float(np.nanmean(didv[edge_mask]))
                if np.count_nonzero(edge_mask) > 0
                else float("nan")
            )

            baseline = self._fit_edge_baseline(bias, didv, edge_mask)
            residual = didv - baseline

            center_indices = np.where(center_mask)[0]
            finite_center_indices = center_indices[np.isfinite(residual[center_indices])]

            if finite_center_indices.size > 0:
                dominant_idx = int(
                    finite_center_indices[np.argmax(np.abs(residual[finite_center_indices]))]
                )
                feature_strength = float(np.abs(residual[dominant_idx]))
                feature_center = float(bias[dominant_idx])
            else:
                feature_strength = float("nan")
                feature_center = float("nan")

            zero_bias_values.append(float(zero_bias))
            high_bias_values.append(float(high_bias))
            feature_strengths.append(float(feature_strength))
            feature_centers.append(float(feature_center))

        zero_bias_arr = np.asarray(zero_bias_values, dtype=float)
        high_bias_arr = np.asarray(high_bias_values, dtype=float)
        feature_strength_arr = np.asarray(feature_strengths, dtype=float)
        feature_center_arr = np.asarray(feature_centers, dtype=float)

        ref_strength = next(
            (float(v) for v in feature_strength_arr if np.isfinite(v) and v > 0), np.nan
        )
        if np.isfinite(ref_strength) and ref_strength > 0:
            feature_strength_normalized = feature_strength_arr / ref_strength
        else:
            feature_strength_normalized = np.full_like(feature_strength_arr, np.nan)

        # High-bias conductance slope versus temperature.
        high_bias_valid = np.isfinite(high_bias_arr)
        if np.count_nonzero(high_bias_valid) >= 2:
            high_bias_slope = float(
                np.polyfit(temps[high_bias_valid], high_bias_arr[high_bias_valid], deg=1)[0]
            )
        else:
            high_bias_slope = float("nan")

        # Zero-bias conductance slope versus temperature.
        zero_bias_valid = np.isfinite(zero_bias_arr)
        if np.count_nonzero(zero_bias_valid) >= 2:
            zero_bias_slope = float(
                np.polyfit(temps[zero_bias_valid], zero_bias_arr[zero_bias_valid], deg=1)[0]
            )
        else:
            zero_bias_slope = float("nan")

        def first_below(values: np.ndarray, threshold: float) -> Optional[int]:
            for idx, value in enumerate(values):
                if np.isfinite(value) and value <= threshold:
                    return idx
            return None

        reduced_idx = first_below(feature_strength_normalized, 0.5)
        disappeared_idx = first_below(feature_strength_normalized, 0.2)

        if reduced_idx is not None:
            reduction_temperature = float(temps[reduced_idx])
            reduction_interval_start = float(temps[max(reduced_idx - 1, 0)])
        else:
            reduction_temperature = float("nan")
            reduction_interval_start = float("nan")

        if disappeared_idx is not None:
            disappearance_temperature = float(temps[disappeared_idx])
            reduction_interval_end = float(temps[disappeared_idx])
        elif reduced_idx is not None:
            disappearance_temperature = float("nan")
            reduction_interval_end = float(temps[-1])
        else:
            disappearance_temperature = float("nan")
            reduction_interval_end = float("nan")

        self._analysis = {
            "temperatures_K": temps,
            "zero_bias_dI_dV_nS": zero_bias_arr,
            "high_bias_dI_dV_nS": high_bias_arr,
            "feature_strength_nS": feature_strength_arr,
            "feature_center_bias_meV": feature_center_arr,
            "feature_strength_normalized": feature_strength_normalized,
            "high_bias_slope_nS_per_K": high_bias_slope,
            "zero_bias_slope_nS_per_K": zero_bias_slope,
            "feature_reduction_temperature_K": reduction_temperature,
            "feature_disappearance_temperature_K": disappearance_temperature,
            "feature_reduction_interval_start_K": reduction_interval_start,
            "feature_reduction_interval_end_K": reduction_interval_end,
        }

    def _get_param_value(self, param_name: str) -> float:
        """
        Return the current value of a settable independent parameter.
        """
        return float(self._param_values[param_name])

    def _set_param(self, param_name: str, value: float) -> None:
        """
        Set a parameter value with optional sweep-rate validation.

        Sweep-rate limits are stored in self._param_rates in native parameter units
        per second. No limits are enforced unless a rate is explicitly defined.
        """
        value = float(value)

        if param_name in self._param_rates:
            current_time = time.time()
            previous_time = self._param_timestamps.get(param_name, current_time)
            previous_value = self._param_values.get(param_name, value)
            dt = current_time - previous_time

            if dt > 0:
                rate = abs(value - previous_value) / dt
                max_rate = float(self._param_rates[param_name])
                if rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {rate:.6g} exceeds allowed maximum {max_rate:.6g} "
                        f"for parameter '{param_name}'."
                    )

            self._param_timestamps[param_name] = current_time
        else:
            self._param_timestamps[param_name] = time.time()

        self._param_values[param_name] = value

    def _interpolate_analysis_metric(
        self, metric_name: str, temperature: Optional[float] = None
    ) -> float:
        """
        Interpolate a temperature-dependent analysis metric at the current or supplied
        temperature.
        """
        if not self._analysis:
            return float("nan")

        temps = np.asarray(self._analysis.get("temperatures_K", []), dtype=float)
        values = np.asarray(self._analysis.get(metric_name, []), dtype=float)

        if temps.size == 0 or values.size == 0:
            return float("nan")

        query_temperature = (
            float(self._param_values.get("temperature", self._default_temperature))
            if temperature is None
            else float(temperature)
        )

        valid = np.isfinite(temps) & np.isfinite(values)
        temps = temps[valid]
        values = values[valid]

        if temps.size == 0:
            return float("nan")

        exact_match = np.where(np.isclose(temps, query_temperature, atol=1e-12, rtol=0.0))[0]
        if exact_match.size > 0:
            return float(values[int(exact_match[0])])

        if temps.size == 1:
            return float("nan")

        if HAS_SCIPY:
            interp = interp1d(
                temps,
                values,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )
            out = interp(query_temperature)
            out = np.asarray(out).squeeze()
            return float(out) if np.isfinite(out) else float("nan")

        out = np.interp(query_temperature, temps, values, left=np.nan, right=np.nan)
        return float(out) if np.isfinite(out) else float("nan")

    def _get_constant_analysis_value(self, key: str) -> float:
        """
        Return a scalar analysis result stored in the analysis cache.
        """
        value = self._analysis.get(key, np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_general_didv(self) -> float:
        """
        Return dI/dV for the current general temperature and bias.
        """
        temperature = self._param_values.get("temperature", self._default_temperature)
        bias = self._param_values.get("bias", self._default_bias)
        return self._evaluate_didv(temperature, bias)

    def _get_zero_bias_didv(self) -> float:
        """
        Return zero-bias dI/dV at the current general temperature.
        """
        temperature = self._param_values.get("temperature", self._default_temperature)
        return self._evaluate_didv(temperature, 0.0)

    def _get_fixed_temperature_didv_param(self, temperature: float) -> float:
        """
        Return dI/dV for one of the fixed measured temperatures using its dedicated
        bias setpoint parameter.
        """
        suffix = self._temperature_suffix_map[float(temperature)]
        bias_param = f"bias_{suffix}"
        bias = self._param_values.get(bias_param, self._default_bias)
        return self._evaluate_fixed_temperature_didv(float(temperature), bias)

    def _setup_parameters(self) -> None:
        """
        Register QCoDeS parameters for the virtual device.
        """
        # General 2D transport controls.
        self._param_values["temperature"] = float(self._default_temperature)
        self._param_timestamps["temperature"] = time.time()

        self._param_values["bias"] = float(self._default_bias)
        self._param_timestamps["bias"] = time.time()

        self.add_parameter(
            "temperature",
            parameter_class=Parameter,
            label="Temperature",
            unit="K",
            get_cmd=partial(self._get_param_value, "temperature"),
            set_cmd=partial(self._set_param, "temperature"),
            vals=Numbers(self._temperature_bounds[0], self._temperature_bounds[1]),
        )

        self.add_parameter(
            "bias",
            parameter_class=Parameter,
            label="Bias",
            unit="meV",
            get_cmd=partial(self._get_param_value, "bias"),
            set_cmd=partial(self._set_param, "bias"),
            vals=Numbers(self._bias_bounds[0], self._bias_bounds[1]),
        )

        self.add_parameter(
            "dI_dV",
            parameter_class=Parameter,
            label="dI/dV",
            unit="nS",
            get_cmd=self._get_general_didv,
        )

        # Analysis parameters at the currently selected general temperature.
        self.add_parameter(
            "zero_bias_dI_dV",
            parameter_class=Parameter,
            label="Zero-bias dI/dV",
            unit="nS",
            get_cmd=self._get_zero_bias_didv,
        )

        self.add_parameter(
            "high_bias_dI_dV",
            parameter_class=Parameter,
            label="High-bias dI/dV",
            unit="nS",
            get_cmd=partial(self._interpolate_analysis_metric, "high_bias_dI_dV_nS"),
        )

        self.add_parameter(
            "feature_strength",
            parameter_class=Parameter,
            label="Prominent feature strength",
            unit="nS",
            get_cmd=partial(self._interpolate_analysis_metric, "feature_strength_nS"),
        )

        self.add_parameter(
            "feature_strength_normalized",
            parameter_class=Parameter,
            label="Normalized feature strength",
            unit="",
            get_cmd=partial(self._interpolate_analysis_metric, "feature_strength_normalized"),
        )

        self.add_parameter(
            "feature_center_bias",
            parameter_class=Parameter,
            label="Feature center bias",
            unit="meV",
            get_cmd=partial(self._interpolate_analysis_metric, "feature_center_bias_meV"),
        )

        self.add_parameter(
            "high_bias_conductance_slope",
            parameter_class=Parameter,
            label="High-bias conductance slope",
            unit="nS/K",
            get_cmd=partial(self._get_constant_analysis_value, "high_bias_slope_nS_per_K"),
        )

        self.add_parameter(
            "zero_bias_conductance_slope",
            parameter_class=Parameter,
            label="Zero-bias conductance slope",
            unit="nS/K",
            get_cmd=partial(self._get_constant_analysis_value, "zero_bias_slope_nS_per_K"),
        )

        self.add_parameter(
            "feature_reduction_temperature",
            parameter_class=Parameter,
            label="Feature reduction temperature",
            unit="K",
            get_cmd=partial(self._get_constant_analysis_value, "feature_reduction_temperature_K"),
        )

        self.add_parameter(
            "feature_disappearance_temperature",
            parameter_class=Parameter,
            label="Feature disappearance temperature",
            unit="K",
            get_cmd=partial(
                self._get_constant_analysis_value, "feature_disappearance_temperature_K"
            ),
        )

        self.add_parameter(
            "feature_reduction_interval_start",
            parameter_class=Parameter,
            label="Feature reduction interval start",
            unit="K",
            get_cmd=partial(
                self._get_constant_analysis_value, "feature_reduction_interval_start_K"
            ),
        )

        self.add_parameter(
            "feature_reduction_interval_end",
            parameter_class=Parameter,
            label="Feature reduction interval end",
            unit="K",
            get_cmd=partial(self._get_constant_analysis_value, "feature_reduction_interval_end_K"),
        )

        # Fixed-temperature sweep-style controls and readouts.
        for temp in self._temperature_grid:
            temp = float(temp)
            suffix = self._temperature_suffix_map[temp]
            bias_name = f"bias_{suffix}"
            didv_name = f"dI_dV_{suffix}"

            self._param_values[bias_name] = float(self._default_bias)
            self._param_timestamps[bias_name] = time.time()

            self.add_parameter(
                bias_name,
                parameter_class=Parameter,
                label=f"Bias ({temp:g} K sweep)",
                unit="meV",
                get_cmd=partial(self._get_param_value, bias_name),
                set_cmd=partial(self._set_param, bias_name),
                vals=Numbers(self._bias_bounds[0], self._bias_bounds[1]),
            )

            self.add_parameter(
                didv_name,
                parameter_class=Parameter,
                label=f"dI/dV ({temp:g} K)",
                unit="nS",
                get_cmd=partial(self._get_fixed_temperature_didv_param, temp),
            )

    def get_available_temperatures(self) -> np.ndarray:
        """
        Return the measured temperature setpoints available in the dataset.
        """
        return self._temperature_grid.copy()

    def get_trace(
        self,
        temperature: Optional[float] = None,
        bias_points: Optional[np.ndarray] = None,
        use_measured_if_available: bool = True,
    ) -> pd.DataFrame:
        """
        Return a full bias trace at a selected temperature.

        Args:
            temperature: Temperature in kelvin. If omitted, the current `temperature`
                parameter is used.
            bias_points: Bias points in meV. If omitted, the longest available measured
                bias axis is used.
            use_measured_if_available: If True and the requested temperature matches
                a measured temperature exactly, return the measured trace directly.

        Returns:
            DataFrame with columns:
                - temperature_K
                - bias_meV
                - dI_dV_nS
        """
        query_temperature = (
            float(self._param_values.get("temperature", self._default_temperature))
            if temperature is None
            else float(temperature)
        )

        if use_measured_if_available:
            exact_idx = np.where(
                np.isclose(self._temperature_grid, query_temperature, atol=1e-12, rtol=0.0)
            )[0]
            if exact_idx.size > 0:
                matched_temperature = float(self._temperature_grid[int(exact_idx[0])])
                trace = self._per_temperature_data.get(matched_temperature)
                if trace is not None:
                    return trace.copy()

        if bias_points is None:
            bias_axis = self._reference_bias_axis.copy()
        else:
            bias_axis = np.asarray(bias_points, dtype=float)

        didv = np.array([self._evaluate_didv(query_temperature, b) for b in bias_axis], dtype=float)
        return pd.DataFrame(
            {
                "temperature_K": np.full_like(bias_axis, query_temperature, dtype=float),
                "bias_meV": bias_axis,
                "dI_dV_nS": didv,
            }
        )

    def feature_reduction_interval(self) -> Tuple[float, float]:
        """
        Return the approximate temperature interval over which the prominent
        bias-dependent feature becomes strongly reduced or disappears.
        """
        return (
            self._get_constant_analysis_value("feature_reduction_interval_start_K"),
            self._get_constant_analysis_value("feature_reduction_interval_end_K"),
        )

    def summarize_temperature_evolution(self) -> str:
        """
        Summarize the systematic temperature evolution inferred from the dataset.
        """
        if not self._analysis:
            return "No data are available to summarize."

        high_bias_slope = self._analysis.get("high_bias_slope_nS_per_K", np.nan)
        feature_norm = np.asarray(
            self._analysis.get("feature_strength_normalized", []), dtype=float
        )
        interval_start = self._analysis.get("feature_reduction_interval_start_K", np.nan)
        interval_end = self._analysis.get("feature_reduction_interval_end_K", np.nan)

        if np.isfinite(high_bias_slope):
            if high_bias_slope < 0:
                background_statement = (
                    "the overall differential conductance decreases with increasing temperature"
                )
            elif high_bias_slope > 0:
                background_statement = (
                    "the overall differential conductance increases with increasing temperature"
                )
            else:
                background_statement = (
                    "the overall differential conductance remains nearly constant with temperature"
                )
        else:
            background_statement = "the overall differential conductance trend is not well defined"

        if feature_norm.size >= 2 and np.nanmean(np.diff(feature_norm)) < 0:
            feature_statement = "the prominent bias-dependent feature progressively weakens"
        else:
            feature_statement = (
                "the prominent bias-dependent feature does not show a clear monotonic weakening"
            )

        if np.isfinite(interval_start) and np.isfinite(interval_end):
            interval_statement = (
                f" It becomes strongly reduced or effectively disappears over approximately "
                f"{interval_start:g}–{interval_end:g} K."
            )
        elif np.isfinite(interval_start):
            interval_statement = f" Clear reduction starts above roughly {interval_start:g} K."
        else:
            interval_statement = ""

        return f"As temperature increases, {background_statement} and {feature_statement}.{interval_statement}"

    def get_idn(self) -> Dict[str, str]:
        """
        Return instrument identification metadata.
        """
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
        """
        Extend the default QCoDeS snapshot with dataset metadata.
        """
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data_long is not None and not self._data_long.empty
        snap["using_fallback_data"] = self._using_fallback_data
        snap["available_temperatures_K"] = self._temperature_grid.tolist()
        snap["bias_range_meV"] = [float(self._bias_bounds[0]), float(self._bias_bounds[1])]
        if self._data_long is not None:
            snap["data_shape"] = list(self._data_long.shape)
        return snap

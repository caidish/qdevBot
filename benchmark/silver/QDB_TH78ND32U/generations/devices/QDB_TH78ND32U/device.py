"""
Auto-generated QCoDeS virtual instrument for
QDB-TH78ND32U.

This dataset appears to contain a Figure 5 thermal-transport trace from a
bilayer-graphene quantum Hall experiment, with one measured thermal-conductance
curve and one fitted curve exported as four spreadsheet columns:

- x-data (T (K))
- y-data (pW/K)
- x-data (T (K))
- y-data (pW/K )(fitting)

The instrument exposes a physically meaningful single control parameter,
`temperature`, and interpolates both the measured and fitted thermal
conductance versus that temperature. It also provides derived parameters for
comparison to a configurable electronic baseline of `baseline_scale * kappa0 * T`
(defaulting to 8*kappa0*T), together with excess-conductance and detectability
flags.
"""

import re
import time
import warnings
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except ImportError:
    try:
        from qcodes.instrument.base import Instrument as DummyBase
    except ImportError as exc:
        raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

from qcodes.validators import Numbers

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_TH78ND32U(DummyBase):
    """
    Virtual QCoDeS instrument for a bilayer-graphene thermal-transport dataset.

    The source CSV appears to be a post-processed figure-export table containing
    a measured thermal-conductance trace and a fitted trace versus temperature.
    This instrument treats temperature as the single tunable axis and exposes:

    - thermal_conductance: interpolated measured conductance
    - thermal_conductance_fit: interpolated fitted conductance
    - electronic_baseline_conductance: baseline_scale * kappa0 * T
    - excess_thermal_conductance: measured conductance minus baseline
    - excess_thermal_conductance_fit: fitted conductance minus baseline
    - detectability flags comparing excess conductance to a threshold

    Units:
    - temperature: K
    - thermal conductance: pW/K
    - kappa0_prefactor: pW/K^2
    """

    CONTRIBUTION_ID = "QDB-TH78ND32U"
    DEFAULT_DATA_FILE = r".data\QDB-TH78ND32U_Sheet1.csv"

    # Fundamental constants for kappa0 = pi^2 k_B^2 / (3 h)
    K_B = 1.380649e-23
    H = 6.62607015e-34
    KAPPA0_PW_PER_K2 = float(np.pi**2 * K_B**2 / (3.0 * H) * 1e12)

    _NUMERIC_PATTERN = re.compile(r"^[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-]?\d+)?$")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default
                contribution path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None
        self._has_real_data: bool = False
        self._load_error: Optional[str] = None
        self._figure_label: Optional[str] = None
        self._original_headers = []

        # Generic state storage for settable parameters.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        # Two 1D traces, both evaluated against the same physical control:
        # temperature. The fit trace uses its own x-axis from the CSV internally.
        self._trace_metadata: Dict[str, Dict[str, Any]] = {
            "thermal_conductance": {
                "x_col": "temperature",
                "y_col": "thermal_conductance",
                "x_param": "temperature",
                "label": "Thermal conductance",
            },
            "thermal_conductance_fit": {
                "x_col": "temperature_fit",
                "y_col": "thermal_conductance_fit",
                "x_param": "temperature",
                "label": "Thermal conductance (fit)",
            },
        }
        self._interpolators: Dict[str, Callable[[float], float]] = {}
        self._interpolation_backend = "scipy" if HAS_SCIPY else "numpy"

        self._load_data()
        self._setup_interpolation()
        self._setup_parameters()

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the data file path.

        Windows-style absolute paths such as `D:\\...` are preserved as-is.
        Relative paths are resolved relative to this Python file.
        """
        file_str = str(data_file)
        if re.match(r"^[A-Za-z]:[\\/]", file_str):
            return Path(file_str)

        path = Path(file_str).expanduser()
        if path.is_absolute():
            return path

        module_dir = Path(__file__).resolve().parent
        for base in (module_dir, *module_dir.parents):
            if (base / "station.yaml").exists():
                return (base / path).resolve()

        return (module_dir / path).resolve()

    @staticmethod
    def _clean_cell(value: Any) -> str:
        """Convert a CSV cell to a stripped string, mapping empty/NaN to ''."""
        if value is None:
            return ""
        try:
            if pd.isna(value):
                return ""
        except Exception:
            pass
        text = str(value).strip()
        if text.lower() in {"nan", "none"}:
            return ""
        return text

    @classmethod
    def _to_float(cls, value: Any) -> float:
        """
        Convert a cell to float only if it is a clean numeric token.

        This intentionally avoids extracting numbers from strings like
        'Figure 5' or 'x-data (T (K))'.
        """
        text = cls._clean_cell(value)
        if not text:
            return float("nan")

        text = text.replace("−", "-").replace("–", "-").replace("—", "-").replace(" ", "")

        if cls._NUMERIC_PATTERN.fullmatch(text) is None:
            return float("nan")

        try:
            return float(text)
        except Exception:
            return float("nan")

    def _load_data(self) -> None:
        """
        Load and parse the CSV file.

        The supplementary export may include non-data rows such as:
        - "Figure 5"
        - an embedded x/y header row
        This method attempts to extract the first valid 4-column numeric block.
        If loading fails, a deterministic fallback dataset is generated so the
        instrument remains usable.
        """
        parsed = None

        try:
            raw = pd.read_csv(
                self.data_file,
                header=None,
                dtype=str,
                keep_default_na=False,
            )
            self._raw_data = raw
            parsed = self._parse_embedded_header_dataframe(raw)
        except FileNotFoundError:
            self._load_error = f"Data file not found: {self.data_file}"
        except Exception as exc:
            self._load_error = f"Error reading raw CSV: {exc}"

        if parsed is None:
            try:
                conventional = pd.read_csv(self.data_file)
                self._raw_data = conventional
                parsed = self._parse_numeric_four_column_dataframe(conventional)
            except FileNotFoundError:
                if self._load_error is None:
                    self._load_error = f"Data file not found: {self.data_file}"
            except Exception as exc:
                if self._load_error is None:
                    self._load_error = f"Error reading conventional CSV: {exc}"

        if parsed is None or parsed.empty:
            self._data = self._generate_fallback_data()
            self._has_real_data = False
            if self._load_error is None:
                self._load_error = "Could not parse CSV into numeric traces."
            warnings.warn(
                f"{self._load_error} Falling back to deterministic simulated data.",
                RuntimeWarning,
            )
        else:
            self._data = parsed
            self._has_real_data = True

        if not self._original_headers:
            self._original_headers = [
                "x-data (T (K))",
                "y-data (pW/K)",
                "x-data (T (K))",
                "y-data (pW/K) (fitting)",
            ]

    def _parse_embedded_header_dataframe(self, raw: pd.DataFrame) -> Optional[pd.DataFrame]:
        """
        Parse a CSV where the real axis labels appear as a row inside the table.

        Expected pattern:
            row N:   Figure 5
            row N+1: x-data..., y-data..., x-data..., y-data...
            rows ... numeric values
        """
        if raw.empty:
            return None

        ncols = min(int(raw.shape[1]), 4)
        if ncols < 2:
            return None

        header_idx = None
        headers = []
        figure_label = None

        for idx in range(len(raw)):
            vals = [self._clean_cell(raw.iat[idx, col]) for col in range(ncols)]
            figure_candidates = [v for v in vals if v.lower().startswith("figure")]
            if figure_candidates:
                figure_label = figure_candidates[0]

            has_x = any("x-data" in v.lower() for v in vals if v)
            has_y = any("y-data" in v.lower() for v in vals if v)
            if has_x and has_y:
                header_idx = idx
                headers = vals[:]
                break

        if header_idx is None:
            return None

        data_rows = []
        started = False

        for idx in range(header_idx + 1, len(raw)):
            vals = [self._clean_cell(raw.iat[idx, col]) for col in range(ncols)]

            if started:
                if any(v.lower().startswith("figure") for v in vals if v):
                    break
                if any("x-data" in v.lower() for v in vals if v):
                    break

            numeric_vals = [self._to_float(v) for v in vals]
            has_numeric = any(np.isfinite(v) for v in numeric_vals)

            if has_numeric:
                started = True
                row = [float("nan")] * 4
                for col in range(ncols):
                    row[col] = numeric_vals[col]
                data_rows.append(row)
            elif started:
                break

        if not data_rows:
            return None

        self._figure_label = figure_label
        self._original_headers = headers + [""] * (4 - len(headers))

        arr = np.asarray(data_rows, dtype=float)
        return pd.DataFrame(
            {
                "temperature": arr[:, 0] if arr.shape[1] > 0 else np.nan,
                "thermal_conductance": arr[:, 1] if arr.shape[1] > 1 else np.nan,
                "temperature_fit": arr[:, 2] if arr.shape[1] > 2 else np.nan,
                "thermal_conductance_fit": arr[:, 3] if arr.shape[1] > 3 else np.nan,
            }
        )

    def _parse_numeric_four_column_dataframe(self, df: pd.DataFrame) -> Optional[pd.DataFrame]:
        """
        Parse a more conventional numeric 4-column dataframe.

        The first four columns are interpreted as:
        temperature, thermal_conductance, temperature_fit, thermal_conductance_fit
        """
        if df.empty or df.shape[1] < 2:
            return None

        work = df.iloc[:, : min(4, df.shape[1])].copy()
        if not self._original_headers:
            self._original_headers = [str(c) for c in work.columns] + [""] * (4 - work.shape[1])

        for col in work.columns:
            work[col] = work[col].map(self._to_float)

        work = work.loc[work.notna().any(axis=1)].reset_index(drop=True)
        if work.empty:
            return None

        arr = np.full((len(work), 4), np.nan, dtype=float)
        arr[:, : work.shape[1]] = work.to_numpy(dtype=float)

        return pd.DataFrame(
            {
                "temperature": arr[:, 0],
                "thermal_conductance": arr[:, 1],
                "temperature_fit": arr[:, 2],
                "thermal_conductance_fit": arr[:, 3],
            }
        )

    def _generate_fallback_data(self) -> pd.DataFrame:
        """
        Generate a deterministic fallback dataset.

        The fallback is shaped to resemble the observed CSV structure:
        - measured trace starts near 0.08 K
        - fit trace includes a zero-temperature anchor point
        """
        temp_measured = np.linspace(0.08, 0.22, 71)
        temp_fit = np.linspace(0.0, 0.22, 111)

        # Chosen to roughly match the provided sample magnitude near T = 0.08 K.
        g_measured = 21.8 * temp_measured - 1.0 * temp_measured**2
        g_fit = 21.5 * temp_fit - 0.8 * temp_fit**2

        nrows = max(len(temp_measured), len(temp_fit))
        data = {
            "temperature": np.full(nrows, np.nan, dtype=float),
            "thermal_conductance": np.full(nrows, np.nan, dtype=float),
            "temperature_fit": np.full(nrows, np.nan, dtype=float),
            "thermal_conductance_fit": np.full(nrows, np.nan, dtype=float),
        }

        data["temperature"][: len(temp_measured)] = temp_measured
        data["thermal_conductance"][: len(g_measured)] = g_measured
        data["temperature_fit"][: len(temp_fit)] = temp_fit
        data["thermal_conductance_fit"][: len(g_fit)] = g_fit

        self._figure_label = "Figure 5 (fallback)"
        return pd.DataFrame(data)

    def _prepare_xy(self, x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """
        Clean x/y arrays for interpolation.

        - removes non-finite points
        - sorts by x
        - averages duplicate x values
        """
        x_arr = np.asarray(x, dtype=float)
        y_arr = np.asarray(y, dtype=float)

        mask = np.isfinite(x_arr) & np.isfinite(y_arr)
        x_arr = x_arr[mask]
        y_arr = y_arr[mask]

        if x_arr.size == 0:
            return x_arr, y_arr

        order = np.argsort(x_arr)
        x_arr = x_arr[order]
        y_arr = y_arr[order]

        unique_x, inverse = np.unique(x_arr, return_inverse=True)
        if unique_x.size != x_arr.size:
            sums = np.zeros(unique_x.size, dtype=float)
            counts = np.zeros(unique_x.size, dtype=float)
            np.add.at(sums, inverse, y_arr)
            np.add.at(counts, inverse, 1.0)
            x_arr = unique_x
            y_arr = sums / counts

        return x_arr, y_arr

    def _build_interpolator(self, x: np.ndarray, y: np.ndarray) -> Callable[[float], float]:
        """
        Build a 1D interpolator for a single trace.

        Outside the provided x-range, the interpolator returns NaN rather than
        extrapolating.
        """
        if x.size == 0:
            return lambda value: float("nan")

        if x.size == 1:
            x0 = float(x[0])
            y0 = float(y[0])

            def single_point_interpolator(value: float) -> float:
                try:
                    return y0 if np.isclose(float(value), x0) else float("nan")
                except Exception:
                    return float("nan")

            return single_point_interpolator

        if HAS_SCIPY:
            interpolator = interp1d(
                x,
                y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

            def scipy_interpolator(value: float) -> float:
                try:
                    result = interpolator(float(value))
                    return self._as_scalar_float(result)
                except Exception:
                    return float("nan")

            return scipy_interpolator

        def numpy_interpolator(value: float) -> float:
            try:
                return float(np.interp(float(value), x, y, left=np.nan, right=np.nan))
            except Exception:
                return float("nan")

        return numpy_interpolator

    @staticmethod
    def _as_scalar_float(value: Any) -> float:
        """Convert a scalar-like interpolation result to Python float."""
        try:
            arr = np.asarray(value, dtype=float).reshape(-1)
            if arr.size == 0:
                return float("nan")
            result = float(arr[0])
            return result if np.isfinite(result) else float("nan")
        except Exception:
            return float("nan")

    def _setup_interpolation(self) -> None:
        """Create interpolators for measured and fitted thermal-conductance traces."""
        if self._data is None:
            self._interpolators = {}
            return

        for trace_name, meta in self._trace_metadata.items():
            x = self._data[meta["x_col"]].to_numpy(dtype=float)
            y = self._data[meta["y_col"]].to_numpy(dtype=float)
            x_clean, y_clean = self._prepare_xy(x, y)

            meta["x_values"] = x_clean
            meta["y_values"] = y_clean
            self._interpolators[trace_name] = self._build_interpolator(x_clean, y_clean)

    def _validator_bounds(
        self, values: np.ndarray, nonnegative: bool = False
    ) -> Tuple[float, float]:
        """Return safe min/max bounds for a QCoDeS Numbers validator."""
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]

        if arr.size == 0:
            return (0.0, 1.0)

        lo = float(np.min(arr))
        hi = float(np.max(arr))

        if np.isclose(lo, hi):
            margin = max(0.05 * max(abs(lo), 1.0), 0.05)
        else:
            margin = 0.05 * (hi - lo)

        lo -= margin
        hi += margin

        if nonnegative:
            lo = max(0.0, lo)

        if not hi > lo:
            hi = lo + 1.0

        return (float(lo), float(hi))

    def _combined_temperature_axis(self) -> np.ndarray:
        """Return the union of available temperature axes from measured and fit traces."""
        arrays = []
        for trace_name in ("thermal_conductance", "thermal_conductance_fit"):
            x_vals = np.asarray(
                self._trace_metadata.get(trace_name, {}).get("x_values", []), dtype=float
            )
            x_vals = x_vals[np.isfinite(x_vals)]
            if x_vals.size:
                arrays.append(x_vals)

        if not arrays:
            return np.array([0.0, 1.0], dtype=float)

        return np.concatenate(arrays)

    def _observed_conductance_upper_bound(self) -> float:
        """Estimate a practical upper bound for conductance-based validator ranges."""
        arrays = []
        for trace_name in ("thermal_conductance", "thermal_conductance_fit"):
            y_vals = np.asarray(
                self._trace_metadata.get(trace_name, {}).get("y_values", []), dtype=float
            )
            y_vals = y_vals[np.isfinite(y_vals)]
            if y_vals.size:
                arrays.append(y_vals)

        if not arrays:
            return 10.0

        ymax = max(float(np.max(np.abs(arr))) for arr in arrays)
        return max(10.0, 10.0 * ymax)

    def _initial_temperature(self) -> float:
        """
        Choose a sensible default temperature.

        Prefer the first measured-data temperature so the default measured value
        is finite. If unavailable, fall back to the fit axis.
        """
        measured_x = np.asarray(
            self._trace_metadata["thermal_conductance"].get("x_values", []), dtype=float
        )
        measured_x = measured_x[np.isfinite(measured_x)]
        if measured_x.size:
            return float(measured_x[0])

        fit_x = np.asarray(
            self._trace_metadata["thermal_conductance_fit"].get("x_values", []),
            dtype=float,
        )
        fit_x = fit_x[np.isfinite(fit_x)]
        if fit_x.size:
            return float(fit_x[0])

        return 0.0

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for controls, interpolated outputs, and derived values."""
        temperature_bounds = self._validator_bounds(
            self._combined_temperature_axis(), nonnegative=True
        )
        conductance_upper = self._observed_conductance_upper_bound()

        self._param_values["temperature"] = self._initial_temperature()
        self._param_values["baseline_scale"] = 8.0
        self._param_values["detection_threshold"] = 0.0

        now = time.time()
        self._param_timestamps["temperature"] = now
        self._param_timestamps["baseline_scale"] = now
        self._param_timestamps["detection_threshold"] = now

        # Independent parameter: physical control axis
        self.add_parameter(
            "temperature",
            label="Temperature",
            unit="K",
            get_cmd=lambda: self._get_param_value("temperature"),
            set_cmd=lambda value: self._set_param("temperature", value),
            vals=Numbers(*temperature_bounds),
        )

        # Independent parameter: configurable baseline multiplier in units of kappa0*T.
        self.add_parameter(
            "baseline_scale",
            label="Baseline scale / kappa0*T",
            unit="",
            get_cmd=lambda: self._get_param_value("baseline_scale"),
            set_cmd=lambda value: self._set_param("baseline_scale", value),
            vals=Numbers(0.0, 1e4),
        )

        # Independent parameter: threshold for declaring an excess detectable.
        self.add_parameter(
            "detection_threshold",
            label="Detection threshold",
            unit="pW/K",
            get_cmd=lambda: self._get_param_value("detection_threshold"),
            set_cmd=lambda value: self._set_param("detection_threshold", value),
            vals=Numbers(0.0, conductance_upper),
        )

        # Primary interpolated outputs from the dataset.
        self.add_parameter(
            "thermal_conductance",
            label="Thermal conductance",
            unit="pW/K",
            get_cmd=lambda: self._get_trace_value("thermal_conductance"),
        )

        self.add_parameter(
            "thermal_conductance_fit",
            label="Thermal conductance (fit)",
            unit="pW/K",
            get_cmd=lambda: self._get_trace_value("thermal_conductance_fit"),
        )

        # Useful constant for the conductance quantum prefactor.
        self.add_parameter(
            "kappa0_prefactor",
            label="kappa0 prefactor",
            unit="pW/K^2",
            get_cmd=lambda: float(self.KAPPA0_PW_PER_K2),
        )

        # Derived baseline and excess parameters relevant to the device question.
        self.add_parameter(
            "electronic_baseline_conductance",
            label="Electronic baseline conductance",
            unit="pW/K",
            get_cmd=self._get_electronic_baseline_conductance,
        )

        self.add_parameter(
            "excess_thermal_conductance",
            label="Excess thermal conductance",
            unit="pW/K",
            get_cmd=lambda: self._get_excess_conductance("thermal_conductance"),
        )

        self.add_parameter(
            "excess_thermal_conductance_fit",
            label="Excess thermal conductance (fit)",
            unit="pW/K",
            get_cmd=lambda: self._get_excess_conductance("thermal_conductance_fit"),
        )

        # Binary-style outputs represented as 1.0 / 0.0 / NaN.
        self.add_parameter(
            "measured_exceeds_baseline",
            label="Measured exceeds baseline",
            unit="",
            get_cmd=lambda: self._get_exceeds_baseline_flag("thermal_conductance"),
        )

        self.add_parameter(
            "fit_exceeds_baseline",
            label="Fit exceeds baseline",
            unit="",
            get_cmd=lambda: self._get_exceeds_baseline_flag("thermal_conductance_fit"),
        )

        self.add_parameter(
            "detectable_additional_bulk_channel",
            label="Detectable additional bulk channel",
            unit="",
            get_cmd=self._get_detectable_additional_bulk_channel,
        )

    def _get_param_value(self, param_name: str) -> float:
        """Return the current stored value of an independent parameter."""
        return float(self._param_values[param_name])

    def _set_param(self, param_name: str, value: float) -> None:
        """
        Set an independent parameter value.

        Optional sweep-rate limiting is supported through self._param_rates, but
        no limits are enabled by default for this instrument.
        """
        new_value = float(value)
        current_time = time.time()

        if param_name in self._param_rates:
            previous_time = self._param_timestamps.get(param_name, current_time)
            previous_value = self._param_values.get(param_name, new_value)
            dt = current_time - previous_time
            if dt > 0:
                rate = abs(new_value - previous_value) / dt
                max_rate = float(self._param_rates[param_name])
                if rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {rate:.6g}/s exceeds maximum allowed "
                        f"{max_rate:.6g}/s for parameter '{param_name}'."
                    )

        self._param_values[param_name] = new_value
        self._param_timestamps[param_name] = current_time

    def _get_trace_value(self, trace_name: str) -> float:
        """
        Get an interpolated trace value at the currently selected temperature.

        Both the measured and fitted traces are exposed versus the same physical
        control parameter, `temperature`, even though the fit trace may have its
        own exported x-axis in the CSV.
        """
        meta = self._trace_metadata.get(trace_name, {})
        x_param = meta.get("x_param", "temperature")
        x_value = self._param_values.get(x_param, float("nan"))

        if not np.isfinite(x_value):
            return float("nan")

        interpolator = self._interpolators.get(trace_name)
        if interpolator is None:
            return float("nan")

        return self._as_scalar_float(interpolator(float(x_value)))

    def _get_electronic_baseline_conductance(self) -> float:
        """
        Return the configurable electronic baseline conductance.

        baseline = baseline_scale * kappa0 * T
        with kappa0 reported in pW/K^2, yielding pW/K.
        """
        temperature = float(self._param_values.get("temperature", float("nan")))
        baseline_scale = float(self._param_values.get("baseline_scale", 8.0))

        if not np.isfinite(temperature) or not np.isfinite(baseline_scale):
            return float("nan")

        return float(baseline_scale * self.KAPPA0_PW_PER_K2 * temperature)

    def _get_excess_conductance(self, trace_name: str) -> float:
        """Return trace conductance minus the configured electronic baseline."""
        trace_value = self._get_trace_value(trace_name)
        baseline = self._get_electronic_baseline_conductance()

        if not np.isfinite(trace_value) or not np.isfinite(baseline):
            return float("nan")

        return float(trace_value - baseline)

    def _get_exceeds_baseline_flag(self, trace_name: str) -> float:
        """
        Return 1.0 if the excess conductance exceeds detection_threshold, else 0.0.

        If the comparison cannot be made because of missing data, returns NaN.
        """
        excess = self._get_excess_conductance(trace_name)
        threshold = float(self._param_values.get("detection_threshold", 0.0))

        if not np.isfinite(excess) or not np.isfinite(threshold):
            return float("nan")

        return 1.0 if excess > threshold else 0.0

    def _get_detectable_additional_bulk_channel(self) -> float:
        """
        Return a combined detectability flag.

        The result is 1.0 if either the measured trace or the fit trace exceeds
        the configured electronic baseline by more than detection_threshold.
        """
        measured_flag = self._get_exceeds_baseline_flag("thermal_conductance")
        fit_flag = self._get_exceeds_baseline_flag("thermal_conductance_fit")

        finite_flags = [flag for flag in (measured_flag, fit_flag) if np.isfinite(flag)]
        if not finite_flags:
            return float("nan")

        return 1.0 if any(flag > 0.5 for flag in finite_flags) else 0.0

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
        snap["has_real_data"] = self._has_real_data
        snap["load_error"] = self._load_error
        snap["figure_label"] = self._figure_label
        snap["original_headers"] = self._original_headers
        snap["interpolation_backend"] = self._interpolation_backend

        measured_x = np.asarray(
            self._trace_metadata["thermal_conductance"].get("x_values", []), dtype=float
        )
        fit_x = np.asarray(
            self._trace_metadata["thermal_conductance_fit"].get("x_values", []),
            dtype=float,
        )

        snap["measured_points"] = int(np.isfinite(measured_x).sum())
        snap["fit_points"] = int(np.isfinite(fit_x).sum())

        if np.isfinite(measured_x).any():
            snap["measured_temperature_range_K"] = [
                float(np.nanmin(measured_x)),
                float(np.nanmax(measured_x)),
            ]

        if np.isfinite(fit_x).any():
            snap["fit_temperature_range_K"] = [
                float(np.nanmin(fit_x)),
                float(np.nanmax(fit_x)),
            ]

        return snap

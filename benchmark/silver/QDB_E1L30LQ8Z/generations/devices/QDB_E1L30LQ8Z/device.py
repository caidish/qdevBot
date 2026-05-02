"""
Auto-generated QCoDeS virtual instrument for
QDB-E1L30LQ8Z.

The source CSV is interpreted as three alternating field/response column pairs
corresponding to multiple magnetic-field-dependent transport traces. Because the
published export appears to be headerless (or to contain numeric first-row
entries that were interpreted as headers), this driver detects that case and
renames the columns to:

    field_trace_1, response_trace_1,
    field_trace_2, response_trace_2,
    field_trace_3, response_trace_3

A common magnetic-field query parameter is also provided for convenience, along
with derived periodicity-analysis parameters that estimate whether each trace
shows recurring structure in the field axis and what approximate field periods
can be extracted from the file alone.
"""

from __future__ import annotations

import time
import warnings
from functools import partial
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_E1L30LQ8Z(DummyBase):
    """
    Virtual QCoDeS instrument for the selected Fig. 1d transport dataset.

    The dataset is treated as a published tabular export of multiple 1D
    magnetic-field-response traces rather than a raw acquisition log. Each
    trace is exposed as an independent field query parameter plus an
    interpolated response parameter.

    Additional analysis parameters estimate:
    - a dominant oscillation period in magnetic field for each trace,
    - a dimensionless periodicity score for each trace,
    - whether recurring structure is detected in each trace,
    - a common period estimate and spread across traces.

    Parameters
    ----------
    name:
        QCoDeS instrument name.
    data_file:
        Optional path to the CSV file. Defaults to the supplied benchmark path.
    max_field_sweep_rate:
        Optional maximum allowed field set rate in T/s for settable field
        parameters. If None, no sweep-rate check is applied.
    **kwargs:
        Additional keyword arguments forwarded to DummyBase.
    """

    DEFAULT_DATA_FILE = r".data\QDB-E1L30LQ8Z_Fig1d.csv"
    DEFAULT_TRACE_COUNT = 3
    DEFAULT_FIELD_LIMITS = (-20.0, 20.0)

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        max_field_sweep_rate: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(name, **kwargs)

        self.max_field_sweep_rate = max_field_sweep_rate
        self.data_file = self._resolve_data_path(
            data_file if data_file is not None else self.DEFAULT_DATA_FILE
        )

        self._data: Optional[pd.DataFrame] = None
        self._headerless_detected: bool = False
        self._original_columns: list[str] = []
        self._column_mapping: Dict[str, str] = {}

        self._trace_keys = [f"trace_{idx}" for idx in range(1, self.DEFAULT_TRACE_COUNT + 1)]
        self._traces: Dict[str, Dict[str, Any]] = {}
        self._interpolators: Dict[str, Optional[Callable[[float], float]]] = {}
        self._analysis: Dict[str, Dict[str, Any]] = {}
        self._global_analysis: Dict[str, Any] = {}

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._selected_trace_index: int = 1

        self._initialise_trace_containers()
        self._load_data()
        self._setup_traces()
        self._setup_interpolators()
        self._analyze_all_traces()
        self._setup_parameters()

    @staticmethod
    def _resolve_data_path(path_like: str) -> Path:
        """
        Resolve the requested path. On non-Windows systems, also try a version
        with forward slashes if a Windows-style path was provided.
        """
        path = Path(path_like)
        if path.exists():
            return path

        alt = Path(str(path_like).replace("\\", "/"))
        if alt.exists():
            return alt

        return path

    def _initialise_trace_containers(self) -> None:
        """Create empty containers for the expected traces."""
        for idx, trace_key in enumerate(self._trace_keys, start=1):
            self._traces[trace_key] = {
                "field_param": f"field_trace_{idx}",
                "response_param": f"response_trace_{idx}",
                "x": np.array([], dtype=float),
                "y": np.array([], dtype=float),
                "field_limits": self.DEFAULT_FIELD_LIMITS,
                "initial_field": 0.0,
            }

    def _read_csv_with_fallback(self, header: Optional[int | str]) -> pd.DataFrame:
        """
        Read the CSV file. If the default parser fails, retry with separator
        autodetection.
        """
        try:
            return pd.read_csv(self.data_file, header=header)
        except Exception:
            return pd.read_csv(self.data_file, header=header, sep=None, engine="python")

    @staticmethod
    def _looks_numeric(columns: Sequence[Any]) -> bool:
        """Return True if all column labels can be interpreted as numeric."""
        if len(columns) == 0:
            return False

        for col in columns:
            text = str(col).strip()
            try:
                float(text)
            except Exception:
                return False
        return True

    def _load_data(self) -> None:
        """
        Load the CSV data.

        If the file appears headerless, re-read it with header=None so the first
        row is retained as data.
        """
        if not self.data_file.exists():
            warnings.warn(
                f"Data file '{self.data_file}' not found. Instrument will operate "
                "in deterministic simulation mode."
            )
            self._data = None
            return

        try:
            probe = self._read_csv_with_fallback(header="infer")
            probe = probe.dropna(axis=1, how="all").dropna(axis=0, how="all")

            lower_columns = {str(col).strip().lower() for col in probe.columns}
            if {"trace_index", "magnetic_field", "response"}.issubset(lower_columns):
                self._data = self._load_longform_data(probe)
                self._headerless_detected = False
                self._original_columns = [str(col) for col in self._data.columns]
                self._column_mapping = {
                    "trace_index": "trace_index",
                    "magnetic_field": "magnetic_field",
                    "response": "response",
                }
                return

            probe_columns = [str(col) for col in probe.columns]
            self._headerless_detected = self._looks_numeric(probe.columns) or all(
                str(col).startswith("Unnamed") for col in probe.columns
            )

            if self._headerless_detected:
                # Preserve the numeric-looking pseudo-headers that actually came
                # from the first data row.
                self._original_columns = probe_columns
                df = self._read_csv_with_fallback(header=None)
            else:
                df = probe
                self._original_columns = probe_columns

            df = df.dropna(axis=1, how="all").dropna(axis=0, how="all").reset_index(drop=True)
            df = df.apply(pd.to_numeric, errors="coerce")

            renamed_columns: Dict[Any, str] = {}
            column_mapping: Dict[str, str] = {}
            cols = list(df.columns)
            pair_count = min(len(cols) // 2, self.DEFAULT_TRACE_COUNT)

            for idx in range(pair_count):
                field_old = cols[2 * idx]
                response_old = cols[2 * idx + 1]
                field_new = f"field_trace_{idx + 1}"
                response_new = f"response_trace_{idx + 1}"

                renamed_columns[field_old] = field_new
                renamed_columns[response_old] = response_new

                if self._headerless_detected and len(self._original_columns) >= 2 * idx + 2:
                    src_field = self._original_columns[2 * idx]
                    src_response = self._original_columns[2 * idx + 1]
                else:
                    src_field = str(field_old)
                    src_response = str(response_old)

                column_mapping[src_field] = field_new
                column_mapping[src_response] = response_new

            for extra_idx, old_col in enumerate(cols[2 * pair_count :], start=2 * pair_count + 1):
                extra_name = f"extra_column_{extra_idx}"
                renamed_columns[old_col] = extra_name
                column_mapping[str(old_col)] = extra_name

            df = df.rename(columns=renamed_columns)

            self._data = df
            self._column_mapping = column_mapping

        except Exception as exc:
            warnings.warn(
                f"Failed to load CSV data from '{self.data_file}'. "
                f"Instrument will operate in deterministic simulation mode. "
                f"Original error: {exc}"
            )
            self._data = None

    def _load_longform_data(self, df: pd.DataFrame) -> pd.DataFrame:
        """Convert an explicit long-form trace table into the internal wide layout."""
        out = df.rename(columns={str(col): str(col).strip().lower() for col in df.columns}).copy()
        out = out.rename(
            columns={
                "trace_index": "trace_index",
                "magnetic_field": "magnetic_field",
                "response": "response",
            }
        )
        out = out[["trace_index", "magnetic_field", "response"]].copy()
        out["trace_index"] = pd.to_numeric(out["trace_index"], errors="coerce")
        out["magnetic_field"] = pd.to_numeric(out["magnetic_field"], errors="coerce")
        out["response"] = pd.to_numeric(out["response"], errors="coerce")
        out = out.dropna(subset=["trace_index", "magnetic_field", "response"])
        out = out[
            np.isfinite(out["trace_index"])
            & np.isfinite(out["magnetic_field"])
            & np.isfinite(out["response"])
        ].copy()
        out["trace_index"] = out["trace_index"].round().astype(int)
        out = out[out["trace_index"].between(1, self.DEFAULT_TRACE_COUNT)].copy()

        grouped = (
            out.groupby(["trace_index", "magnetic_field"], as_index=False)["response"]
            .mean()
            .sort_values(["trace_index", "magnetic_field"], kind="mergesort")
            .reset_index(drop=True)
        )

        columns: Dict[str, pd.Series] = {}
        max_len = 0
        for idx in range(1, self.DEFAULT_TRACE_COUNT + 1):
            sub = grouped[grouped["trace_index"] == idx].reset_index(drop=True)
            max_len = max(max_len, len(sub))
            columns[f"field_trace_{idx}"] = sub["magnetic_field"]
            columns[f"response_trace_{idx}"] = sub["response"]

        wide = pd.DataFrame(index=range(max_len))
        for key, series in columns.items():
            wide[key] = series.reindex(wide.index)
        return wide

    @staticmethod
    def _clean_xy(x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """
        Clean a 1D trace by removing non-finite points, sorting by x, and
        averaging duplicate x values.
        """
        mask = np.isfinite(x) & np.isfinite(y)
        x = np.asarray(x[mask], dtype=float)
        y = np.asarray(y[mask], dtype=float)

        if x.size == 0:
            return x, y

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        unique_x, inverse = np.unique(x, return_inverse=True)
        if unique_x.size != x.size:
            y_sum = np.zeros(unique_x.size, dtype=float)
            counts = np.zeros(unique_x.size, dtype=float)
            np.add.at(y_sum, inverse, y)
            np.add.at(counts, inverse, 1.0)
            x = unique_x
            y = y_sum / counts

        return x, y

    @staticmethod
    def _initial_field_value(x: np.ndarray) -> float:
        """Choose an initial field query value near zero when possible."""
        if x.size == 0:
            return 0.0
        idx = int(np.argmin(np.abs(x)))
        return float(x[idx])

    def _setup_traces(self) -> None:
        """Populate internal trace structures from the loaded table."""
        available_limits = []

        for idx, trace_key in enumerate(self._trace_keys, start=1):
            field_param = f"field_trace_{idx}"
            response_param = f"response_trace_{idx}"

            x = np.array([], dtype=float)
            y = np.array([], dtype=float)

            if (
                self._data is not None
                and field_param in self._data.columns
                and response_param in self._data.columns
            ):
                x_raw = self._data[field_param].to_numpy(dtype=float)
                y_raw = self._data[response_param].to_numpy(dtype=float)
                x, y = self._clean_xy(x_raw, y_raw)

            if x.size >= 2:
                field_limits = (float(np.min(x)), float(np.max(x)))
                initial_field = self._initial_field_value(x)
                available_limits.append(field_limits)
            else:
                field_limits = self.DEFAULT_FIELD_LIMITS
                initial_field = 0.0

            self._traces[trace_key] = {
                "field_param": field_param,
                "response_param": response_param,
                "x": x,
                "y": y,
                "field_limits": field_limits,
                "initial_field": initial_field,
            }

            self._param_values[field_param] = initial_field
            self._param_timestamps[field_param] = time.time()

        if available_limits:
            common_min = min(lim[0] for lim in available_limits)
            common_max = max(lim[1] for lim in available_limits)
        else:
            common_min, common_max = self.DEFAULT_FIELD_LIMITS

        self._common_field_limits = (float(common_min), float(common_max))
        self._param_values["magnetic_field"] = float(
            np.mean([self._traces[trace_key]["initial_field"] for trace_key in self._trace_keys])
        )
        self._param_timestamps["magnetic_field"] = time.time()
        self._selected_trace_index = 1

    def _make_interpolator(
        self, x: np.ndarray, y: np.ndarray
    ) -> Optional[Callable[[float], float]]:
        """
        Build a 1D interpolator for a trace. Returns None if there are not enough
        points.
        """
        if x.size < 2:
            return None

        if HAS_SCIPY:
            scipy_interp = interp1d(
                x,
                y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

            def _interp(value: float) -> float:
                result = scipy_interp(float(value))
                return self._safe_float(result)

            return _interp

        def _interp(value: float) -> float:
            return float(np.interp(float(value), x, y, left=np.nan, right=np.nan))

        return _interp

    def _setup_interpolators(self) -> None:
        """Create an interpolator for each trace."""
        self._interpolators = {}
        for trace_key in self._trace_keys:
            x = self._traces[trace_key]["x"]
            y = self._traces[trace_key]["y"]
            self._interpolators[trace_key] = self._make_interpolator(x, y)

    @staticmethod
    def _safe_float(value: Any) -> float:
        """Convert scalar-like values to float."""
        arr = np.asarray(value)
        if arr.size == 0:
            return float("nan")
        return float(arr.reshape(-1)[0])

    @staticmethod
    def _default_analysis_result(x: np.ndarray) -> Dict[str, Any]:
        """Return an empty analysis result for missing or unsuitable traces."""
        if x.size > 0:
            field_min = float(np.min(x))
            field_max = float(np.max(x))
            field_span = float(field_max - field_min)
        else:
            field_min = float("nan")
            field_max = float("nan")
            field_span = float("nan")

        return {
            "n_points": int(x.size),
            "field_min": field_min,
            "field_max": field_max,
            "field_span": field_span,
            "dominant_frequency": float("nan"),
            "fft_period": float("nan"),
            "acf_period": float("nan"),
            "extracted_period": float("nan"),
            "periodicity_score": 0.0,
            "acf_score": 0.0,
            "peak_snr": 0.0,
            "recurring_structure": 0.0,
        }

    def _analyze_trace(self, x: np.ndarray, y: np.ndarray) -> Dict[str, Any]:
        """
        Estimate an approximate oscillation period from a single field-response
        trace using FFT and autocorrelation on a uniformly resampled copy.
        """
        result = self._default_analysis_result(x)

        if x.size < 16 or y.size < 16:
            return result

        span = float(x[-1] - x[0])
        if not np.isfinite(span) or span <= 0.0:
            return result

        n_uniform = int(min(4096, max(256, 4 * x.size)))
        xu = np.linspace(float(x[0]), float(x[-1]), n_uniform)
        yu = np.interp(xu, x, y)

        if not np.all(np.isfinite(yu)):
            return result

        # Detrend with a low-order polynomial before spectral analysis.
        x_center = xu - np.mean(xu)
        poly_degree = 2 if x.size >= 25 else 1
        try:
            coeffs = np.polyfit(x_center, yu, deg=poly_degree)
            trend = np.polyval(coeffs, x_center)
        except Exception:
            coeffs = np.polyfit(x_center, yu, deg=1)
            trend = np.polyval(coeffs, x_center)

        yd = yu - trend
        yd = yd - np.mean(yd)

        std_yd = float(np.std(yd))
        if not np.isfinite(std_yd) or std_yd <= 0.0:
            return result

        dx = float(xu[1] - xu[0])
        if dx <= 0.0:
            return result

        window = np.hanning(n_uniform)
        spectrum = np.fft.rfft(yd * window)
        freqs = np.fft.rfftfreq(n_uniform, d=dx)
        power = np.abs(spectrum) ** 2

        median_dx = float(np.median(np.diff(x)))
        if not np.isfinite(median_dx) or median_dx <= 0.0:
            median_dx = dx

        min_freq = max(2.0 / span, np.finfo(float).eps)
        max_freq = 1.0 / max(4.0 * median_dx, dx)

        valid = (freqs > 0.0) & (freqs >= min_freq) & (freqs <= max_freq)
        if not np.any(valid):
            return result

        valid_indices = np.flatnonzero(valid)
        peak_local_idx = int(np.argmax(power[valid]))
        peak_idx = int(valid_indices[peak_local_idx])

        dom_freq = float(freqs[peak_idx])
        fft_period = float(1.0 / dom_freq) if dom_freq > 0.0 else float("nan")

        valid_power = power[valid]
        peak_power = float(power[peak_idx])
        total_power = float(np.sum(valid_power))
        median_power = float(np.median(valid_power)) if valid_power.size else 0.0

        periodicity_score = peak_power / total_power if total_power > 0.0 else 0.0
        peak_snr = peak_power / (median_power + 1e-30)

        # Autocorrelation-based period estimate.
        sig = yd / (std_yd + 1e-30)
        acf = np.correlate(sig, sig, mode="full")[n_uniform - 1 :]
        acf0 = float(acf[0]) if acf.size else 0.0
        if acf0 > 0.0:
            acf = acf / acf0

        min_period = max(2.0 * median_dx, 1.0 / max_freq if max_freq > 0.0 else 2.0 * dx)
        max_period = span / 2.0

        min_lag = max(1, int(np.ceil(min_period / dx)))
        max_lag = min(acf.size - 2, int(np.floor(max_period / dx)))

        acf_period = float("nan")
        acf_score = 0.0

        if max_lag > min_lag + 1:
            search = acf[min_lag : max_lag + 1]
            peak_mask = np.zeros_like(search, dtype=bool)
            if search.size >= 3:
                peak_mask[1:-1] = (search[1:-1] > search[:-2]) & (search[1:-1] >= search[2:])

            if np.any(peak_mask):
                local_peaks = np.flatnonzero(peak_mask) + min_lag
                best_peak = int(local_peaks[np.argmax(acf[local_peaks])])
            else:
                best_peak = int(min_lag + np.argmax(search))

            acf_period = float(best_peak * dx)
            acf_score = float(acf[best_peak])

        if np.isfinite(acf_period) and np.isfinite(fft_period) and fft_period > 0.0:
            relative_mismatch = abs(acf_period - fft_period) / fft_period
            if relative_mismatch < 0.35:
                extracted_period = 0.5 * (acf_period + fft_period)
            else:
                extracted_period = fft_period
        else:
            extracted_period = fft_period

        recurring_structure = float(
            (periodicity_score >= 0.08 and peak_snr >= 3.0)
            or (periodicity_score >= 0.05 and acf_score >= 0.15)
        )

        result.update(
            {
                "dominant_frequency": dom_freq,
                "fft_period": fft_period,
                "acf_period": acf_period,
                "extracted_period": float(extracted_period),
                "periodicity_score": float(periodicity_score),
                "acf_score": float(acf_score),
                "peak_snr": float(peak_snr),
                "recurring_structure": recurring_structure,
            }
        )
        return result

    def _analyze_all_traces(self) -> None:
        """Analyze periodicity for every trace and build global comparison data."""
        self._analysis = {}

        for trace_key in self._trace_keys:
            x = self._traces[trace_key]["x"]
            y = self._traces[trace_key]["y"]
            if x.size >= 2 and y.size >= 2:
                self._analysis[trace_key] = self._analyze_trace(x, y)
            else:
                self._analysis[trace_key] = self._default_analysis_result(x)

        loaded_trace_count = int(
            sum(self._traces[trace_key]["x"].size >= 2 for trace_key in self._trace_keys)
        )

        periodic_periods = [
            self._analysis[trace_key]["extracted_period"]
            for trace_key in self._trace_keys
            if np.isfinite(self._analysis[trace_key]["extracted_period"])
            and self._analysis[trace_key]["recurring_structure"] >= 0.5
        ]
        all_finite_periods = [
            self._analysis[trace_key]["extracted_period"]
            for trace_key in self._trace_keys
            if np.isfinite(self._analysis[trace_key]["extracted_period"])
        ]

        candidate_periods = periodic_periods if periodic_periods else all_finite_periods

        if candidate_periods:
            common_period = float(np.median(candidate_periods))
            period_spread = float(np.std(candidate_periods, ddof=0))
            if common_period != 0.0:
                relative_spread = float(abs(period_spread / common_period))
            else:
                relative_spread = float("nan")
        else:
            common_period = float("nan")
            period_spread = float("nan")
            relative_spread = float("nan")

        periodic_trace_count = int(len(periodic_periods))
        recurring_structure_global = float(periodic_trace_count >= 2)

        self._global_analysis = {
            "loaded_trace_count": loaded_trace_count,
            "periodic_trace_count": periodic_trace_count,
            "common_extracted_period": common_period,
            "common_period_spread": period_spread,
            "common_period_relative_spread": relative_spread,
            "recurring_structure_global": recurring_structure_global,
        }

    @staticmethod
    def _make_validator(min_val: float, max_val: float) -> Numbers:
        """Create a robust numeric validator even if limits collapse."""
        if not np.isfinite(min_val) or not np.isfinite(max_val):
            return Numbers(
                *Device_QDB_E1L30LQ8Z.DEFAULT_FIELD_LIMITS
            )

        if max_val < min_val:
            min_val, max_val = max_val, min_val

        if np.isclose(min_val, max_val):
            delta = 1.0 if np.isclose(min_val, 0.0) else abs(min_val) * 0.1
            delta = max(delta, 1e-6)
            return Numbers(float(min_val - delta), float(max_val + delta))

        return Numbers(float(min_val), float(max_val))

    def _check_sweep_rate(self, param_name: str, new_value: float) -> None:
        """
        Enforce an optional maximum sweep rate in T/s. This is implemented in
        Python because QCoDeS Parameter does not support a max_rate argument.
        """
        if self.max_field_sweep_rate is None:
            return

        old_value = self._param_values.get(param_name, None)
        old_time = self._param_timestamps.get(param_name, None)
        if old_value is None or old_time is None:
            return

        now = time.time()
        dt = now - old_time
        if dt <= 0:
            return

        actual_rate = abs(float(new_value) - float(old_value)) / dt
        if actual_rate > float(self.max_field_sweep_rate):
            raise ValueError(
                f"Sweep rate {actual_rate:.6g} T/s exceeds maximum allowed "
                f"{self.max_field_sweep_rate:.6g} T/s for parameter '{param_name}'."
            )

    def _set_numeric_param(self, param_name: str, value: float) -> None:
        """Store a numeric parameter value with optional sweep-rate checking."""
        value = float(value)
        if not np.isfinite(value):
            raise ValueError(f"Non-finite value {value!r} is not allowed for '{param_name}'.")

        self._check_sweep_rate(param_name, value)
        self._param_values[param_name] = value
        self._param_timestamps[param_name] = time.time()

    def _get_common_field(self) -> float:
        """
        Return the common magnetic field value. If the three per-trace field
        queries differ, return their mean.
        """
        values = []
        for trace_key in self._trace_keys:
            field_param = self._traces[trace_key]["field_param"]
            values.append(float(self._param_values.get(field_param, 0.0)))

        if len(values) == 0:
            return float(self._param_values.get("magnetic_field", 0.0))

        if np.allclose(values, values[0], rtol=0.0, atol=1e-12):
            return float(values[0])

        return float(np.mean(values))

    def _get_trace_index(self) -> int:
        """Return the currently selected generic trace index."""
        return int(self._selected_trace_index)

    def _set_trace_index(self, value: float) -> None:
        """Set the currently selected generic trace index."""
        trace_index = int(round(float(value)))
        if trace_index < 1 or trace_index > self.DEFAULT_TRACE_COUNT:
            raise ValueError(
                f"trace_index must be between 1 and {self.DEFAULT_TRACE_COUNT}, got {value!r}."
            )
        self._selected_trace_index = trace_index

    def _set_common_field(self, value: float) -> None:
        """
        Set a common magnetic-field query value for all traces. Individual trace
        interpolations may still return NaN if the requested field lies outside
        that trace's measured range.
        """
        value = float(value)
        self._set_numeric_param("magnetic_field", value)

        timestamp = self._param_timestamps["magnetic_field"]
        for trace_key in self._trace_keys:
            field_param = self._traces[trace_key]["field_param"]
            self._param_values[field_param] = value
            self._param_timestamps[field_param] = timestamp

    def _get_field_value(self, trace_key: str) -> float:
        """Get the current field query value for a specific trace."""
        field_param = self._traces[trace_key]["field_param"]
        return float(self._param_values.get(field_param, 0.0))

    def _set_field_value(self, trace_key: str, value: float) -> None:
        """Set the field query value for a specific trace."""
        field_param = self._traces[trace_key]["field_param"]
        self._set_numeric_param(field_param, float(value))
        self._param_values["magnetic_field"] = self._get_common_field()
        self._param_timestamps["magnetic_field"] = time.time()

    def _simulate_response(self, trace_key: str, field_value: float) -> float:
        """
        Deterministic fallback response used when no data file is available.
        """
        trace_index = int(trace_key.split("_")[-1])

        baselines = {1: 5.0e-5, 2: -9.9e-3, 3: 9.16e-1}
        amplitudes = {1: 8.0e-6, 2: 2.5e-4, 3: 8.0e-3}
        periods = {1: 0.72, 2: 0.79, 3: 0.75}

        baseline = baselines.get(trace_index, 0.0)
        amplitude = amplitudes.get(trace_index, 1.0e-3)
        period = periods.get(trace_index, 0.8)

        return float(
            baseline
            + amplitude
            * np.cos(2.0 * np.pi * field_value / period)
            * np.exp(-abs(field_value) / 40.0)
        )

    def _get_response_value(self, trace_key: str) -> float:
        """
        Get the interpolated response for a trace at its current field query
        value. Returns NaN outside the measured field range.
        """
        field_param = self._traces[trace_key]["field_param"]
        field_value = float(self._param_values.get(field_param, 0.0))
        interpolator = self._interpolators.get(trace_key)

        if interpolator is None:
            return self._simulate_response(trace_key, field_value)

        value = interpolator(field_value)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_selected_trace_response(self) -> float:
        """Return the response for the selected trace at the current common field."""
        trace_key = f"trace_{self._selected_trace_index}"
        return self._get_response_value(trace_key)

    def _get_trace_analysis(self, trace_key: str, key: str) -> float:
        """Return one analysis value for a given trace."""
        value = self._analysis.get(trace_key, {}).get(key, float("nan"))
        return float(value) if np.isscalar(value) else self._safe_float(value)

    def _get_global_analysis(self, key: str) -> float:
        """Return one global analysis value."""
        value = self._global_analysis.get(key, float("nan"))
        if isinstance(value, (int, np.integer)):
            return int(value)
        return float(value)

    def _setup_parameters(self) -> None:
        """Register all QCoDeS parameters for the instrument."""
        self.add_parameter(
            "trace_index",
            label="Selected trace index",
            unit="",
            get_cmd=self._get_trace_index,
            set_cmd=self._set_trace_index,
            vals=Numbers(1, self.DEFAULT_TRACE_COUNT),
        )

        common_validator = self._make_validator(*self._common_field_limits)
        self.add_parameter(
            "magnetic_field",
            label="Common magnetic field query",
            unit="T",
            get_cmd=self._get_common_field,
            set_cmd=self._set_common_field,
            vals=common_validator,
        )

        self.add_parameter(
            "response",
            label="Interpolated response for selected trace",
            unit="arb. u.",
            get_cmd=self._get_selected_trace_response,
        )

        for idx, trace_key in enumerate(self._trace_keys, start=1):
            field_param = self._traces[trace_key]["field_param"]
            response_param = self._traces[trace_key]["response_param"]
            field_min, field_max = self._traces[trace_key]["field_limits"]

            self.add_parameter(
                field_param,
                label=f"Field query for trace {idx}",
                unit="T",
                get_cmd=partial(self._get_field_value, trace_key),
                set_cmd=partial(self._set_field_value, trace_key),
                vals=self._make_validator(field_min, field_max),
            )

            self.add_parameter(
                response_param,
                label=f"Interpolated response for trace {idx}",
                unit="arb. u.",
                get_cmd=partial(self._get_response_value, trace_key),
            )

            self.add_parameter(
                f"dominant_period_trace_{idx}",
                label=f"Dominant field period for trace {idx}",
                unit="T",
                get_cmd=partial(self._get_trace_analysis, trace_key, "extracted_period"),
            )

            self.add_parameter(
                f"dominant_frequency_trace_{idx}",
                label=f"Dominant field frequency for trace {idx}",
                unit="1/T",
                get_cmd=partial(self._get_trace_analysis, trace_key, "dominant_frequency"),
            )

            self.add_parameter(
                f"periodicity_score_trace_{idx}",
                label=f"Periodicity score for trace {idx}",
                unit="",
                get_cmd=partial(self._get_trace_analysis, trace_key, "periodicity_score"),
            )

            self.add_parameter(
                f"recurring_structure_trace_{idx}",
                label=f"Recurring structure detected for trace {idx}",
                unit="",
                get_cmd=partial(self._get_trace_analysis, trace_key, "recurring_structure"),
            )

        self.add_parameter(
            "trace_count",
            label="Loaded trace count",
            unit="",
            get_cmd=partial(self._get_global_analysis, "loaded_trace_count"),
        )

        self.add_parameter(
            "periodic_trace_count",
            label="Periodic trace count",
            unit="",
            get_cmd=partial(self._get_global_analysis, "periodic_trace_count"),
        )

        self.add_parameter(
            "common_extracted_period",
            label="Common extracted field period across traces",
            unit="T",
            get_cmd=partial(self._get_global_analysis, "common_extracted_period"),
        )

        self.add_parameter(
            "common_period_spread",
            label="Spread of extracted field periods across traces",
            unit="T",
            get_cmd=partial(self._get_global_analysis, "common_period_spread"),
        )

        self.add_parameter(
            "common_period_relative_spread",
            label="Relative spread of extracted field periods across traces",
            unit="",
            get_cmd=partial(self._get_global_analysis, "common_period_relative_spread"),
        )

        self.add_parameter(
            "recurring_structure_global",
            label="Recurring structure detected across multiple traces",
            unit="",
            get_cmd=partial(self._get_global_analysis, "recurring_structure_global"),
        )

    @staticmethod
    def _to_builtin(value: Any) -> Any:
        """Recursively convert numpy/pandas scalars to Python builtins."""
        if isinstance(value, dict):
            return {
                str(k): Device_QDB_E1L30LQ8Z._to_builtin(
                    v
                )
                for k, v in value.items()
            }
        if isinstance(value, (list, tuple)):
            return [
                Device_QDB_E1L30LQ8Z._to_builtin(v)
                for v in value
            ]
        if isinstance(value, np.generic):
            value = value.item()
        if isinstance(value, float) and not np.isfinite(value):
            return None
        return value

    def get_trace_data(self, trace_index: int) -> pd.DataFrame:
        """
        Return the cleaned raw data for a specific trace as a DataFrame.
        """
        trace_key = f"trace_{int(trace_index)}"
        if trace_key not in self._traces:
            raise ValueError(f"Trace {trace_index} is not available.")

        field_param = self._traces[trace_key]["field_param"]
        response_param = self._traces[trace_key]["response_param"]
        x = self._traces[trace_key]["x"]
        y = self._traces[trace_key]["y"]

        return pd.DataFrame({field_param: x, response_param: y})

    def compare_periods(self) -> pd.DataFrame:
        """
        Return a table comparing the extracted periods and periodicity metrics
        across the available traces.
        """
        rows = []
        for idx, trace_key in enumerate(self._trace_keys, start=1):
            analysis = self._analysis.get(trace_key, {})
            rows.append(
                {
                    "trace": idx,
                    "dominant_period_T": analysis.get("extracted_period", np.nan),
                    "dominant_frequency_1_per_T": analysis.get("dominant_frequency", np.nan),
                    "periodicity_score": analysis.get("periodicity_score", np.nan),
                    "recurring_structure": analysis.get("recurring_structure", np.nan),
                    "field_min_T": analysis.get("field_min", np.nan),
                    "field_max_T": analysis.get("field_max", np.nan),
                    "n_points": analysis.get("n_points", 0),
                }
            )

        return pd.DataFrame(rows)

    def analyze_periodicity(self) -> Dict[str, Any]:
        """
        Re-run the periodicity analysis and return a structured report.
        """
        self._analyze_all_traces()
        return self.periodicity_report()

    def periodicity_report(self) -> Dict[str, Any]:
        """
        Return a JSON-serializable summary of per-trace and global periodicity
        analysis results.
        """
        report = {
            "contribution_id": "QDB-E1L30LQ8Z",
            "data_file": str(self.data_file),
            "headerless_detected": self._headerless_detected,
            "column_mapping": self._column_mapping,
            "global": self._global_analysis,
            "traces": {
                f"trace_{idx}": self._analysis.get(f"trace_{idx}", {})
                for idx in range(1, self.DEFAULT_TRACE_COUNT + 1)
            },
        }
        return self._to_builtin(report)

    def get_idn(self) -> Dict[str, str]:
        """Return standard instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_E1L30LQ8Z",
            "serial": "QDB-E1L30LQ8Z",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with dataset metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_loaded"] = self._data is not None
        snap["headerless_detected"] = self._headerless_detected
        snap["original_columns"] = list(self._original_columns)
        snap["column_mapping"] = dict(self._column_mapping)
        snap["trace_summary"] = self._to_builtin(self._global_analysis)
        snap["selected_trace_index"] = int(self._selected_trace_index)
        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
        return snap


__all__ = ["Device_QDB_E1L30LQ8Z"]

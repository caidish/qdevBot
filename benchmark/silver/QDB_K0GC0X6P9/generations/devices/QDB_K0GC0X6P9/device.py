from __future__ import annotations

"""
Field-indexed virtual QCoDeS instrument for supplementary CSV data.

Contribution ID:
QDB-K0GC0X6P9

This instrument exposes:
- Field: independent magnetic-field control parameter
- Freud_R: interpolated resistance-like trace versus field
- Guacamole_R: interpolated resistance-like trace versus field

Additional read-only helper parameters are included for local slope and local
region classification:
- Freud_dR_dField / Guacamole_dR_dField
- Freud_region_code / Guacamole_region_code

Region code convention:
-1.0 -> transition-like
 0.0 -> intermediate / unclassified
 1.0 -> plateau-like
"""

import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


__all__ = [
    "Device_QDB_K0GC0X6P9"
]


class Device_QDB_K0GC0X6P9(
    DummyBase
):
    """
    Virtual QCoDeS instrument backed by a 1D field sweep dataset.

    The CSV is treated as a post-processed tabular dataset with one independent
    variable (`Field`) and two dependent traces (`Freud_R`, `Guacamole_R`).
    Setting `Field` updates the virtual operating point, and reading the trace
    parameters returns values interpolated from the loaded dataset.

    Parameters
    ----------
    name:
        Instrument name.
    data_file:
        Optional path to the CSV file. If omitted, the default contribution path
        is used.
    field_sweep_rate_limit:
        Optional maximum allowed field sweep rate in T/s. If provided, the
        setter enforces the limit by comparing the new value with the previous
        value and timestamp.
    **kwargs:
        Passed to DummyBase.
    """

    DEFAULT_DATA_FILE = r".data\QDB-K0GC0X6P9_Fig1B.csv"
    CONTRIBUTION_ID = (
        'QDB-K0GC0X6P9'
    )

    REQUIRED_COLUMNS: Tuple[str, ...] = ("Field", "Freud_R", "Guacamole_R")
    TRACE_COLUMNS: Tuple[str, ...] = ("Freud_R", "Guacamole_R")

    LOW_SLOPE_PERCENTILE = 35.0
    HIGH_SLOPE_PERCENTILE = 80.0
    SMOOTHING_FRACTION = 0.05
    MIN_REGION_FRACTION = 0.04
    MAX_REPORTED_INTERVALS = 4

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        field_sweep_rate_limit: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(name, **kwargs)

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, Optional[float]] = {}

        self._data: Optional[pd.DataFrame] = None
        self._data_load_error: Optional[str] = None

        self._field_min: float = -100.0
        self._field_max: float = 100.0
        self._field_span: float = 200.0

        self._interpolation_data: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self._slope_data: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self._analysis: Dict[str, Dict[str, Any]] = {
            trace_name: self._empty_analysis(trace_name) for trace_name in self.TRACE_COLUMNS
        }

        self._field_sweep_rate_limit = field_sweep_rate_limit

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._load_data()
        self._setup_interpolation_and_analysis()

        initial_field = self._field_min if self._data is not None else 0.0
        self._param_values["Field"] = float(initial_field)
        self._param_timestamps["Field"] = None

        self._setup_parameters()

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve a user-supplied data-file path.

        Windows absolute paths are preserved as given. Relative paths are first
        checked against the current working directory, then against the directory
        containing this Python file.
        """
        if re.match(r"^[A-Za-z]:[\\/]", str(data_file)):
            return Path(data_file)

        path = Path(data_file).expanduser()
        if path.is_absolute():
            return path

        cwd_candidate = (Path.cwd() / path)
        if cwd_candidate.exists():
            return cwd_candidate.resolve()

        module_candidate = (Path(__file__).resolve().parent / path)
        return module_candidate.resolve()

    def _read_csv_with_fallbacks(self, path: Path) -> pd.DataFrame:
        """
        Read the CSV with a few separator fallbacks.

        This helps when supplementary data are exported with different delimiters.
        """
        last_error: Optional[Exception] = None
        for read_kwargs in ({}, {"sep": ";"}, {"sep": "\t"}):
            try:
                df = pd.read_csv(path, **read_kwargs)
            except Exception as exc:  # pragma: no cover - depends on file system/data
                last_error = exc
                continue

            df.columns = [
                str(col).replace("\ufeff", "").strip() for col in df.columns
            ]
            if all(col in df.columns for col in self.REQUIRED_COLUMNS):
                return df

        if last_error is not None:
            raise last_error
        raise ValueError(
            f"Could not load required columns {self.REQUIRED_COLUMNS} from {path}"
        )

    def _load_data(self) -> None:
        """
        Load and clean the dataset.

        The loader:
        - reads the CSV
        - verifies required columns
        - converts columns to numeric
        - drops rows without valid field values
        - averages duplicate field entries
        - sorts by field
        """
        try:
            raw = self._read_csv_with_fallbacks(self.data_file)

            missing = [col for col in self.REQUIRED_COLUMNS if col not in raw.columns]
            if missing:
                raise ValueError(f"Missing required columns: {missing}")

            df = raw.loc[:, list(self.REQUIRED_COLUMNS)].copy()

            for col in self.REQUIRED_COLUMNS:
                df[col] = pd.to_numeric(df[col], errors="coerce")

            df = df.dropna(subset=["Field"]).reset_index(drop=True)
            if df.empty:
                raise ValueError("No valid numeric rows found in the Field column.")

            df = (
                df.groupby("Field", as_index=False)
                .agg({"Freud_R": "mean", "Guacamole_R": "mean"})
                .sort_values("Field")
                .reset_index(drop=True)
            )

            valid_trace_mask = np.isfinite(df["Freud_R"].to_numpy()) | np.isfinite(
                df["Guacamole_R"].to_numpy()
            )
            df = df.loc[valid_trace_mask].reset_index(drop=True)

            if df.empty:
                raise ValueError("No valid dependent-trace values remain after cleaning.")

            self._data = df

            self._field_min = float(df["Field"].min())
            self._field_max = float(df["Field"].max())
            self._field_span = max(abs(self._field_max - self._field_min), 1e-12)
            self._data_load_error = None

        except FileNotFoundError:
            self._data = None
            self._data_load_error = f"Data file not found: {self.data_file}"
        except Exception as exc:
            self._data = None
            self._data_load_error = f"Failed to load data: {exc}"

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters."""
        if self._data is not None:
            if np.isclose(self._field_min, self._field_max):
                field_vals = Numbers(self._field_min - 1e-12, self._field_max + 1e-12)
            else:
                field_vals = Numbers(self._field_min, self._field_max)
        else:
            field_vals = Numbers(-100.0, 100.0)

        self.add_parameter(
            "Field",
            label="Magnetic field",
            unit="T",
            get_cmd=self._get_field,
            set_cmd=self._set_field,
            vals=field_vals,
        )

        self.add_parameter(
            "Freud_R",
            label="Freud resistance-like signal",
            unit="Ohm",
            get_cmd=lambda trace_name="Freud_R": self._get_measurement(trace_name),
        )

        self.add_parameter(
            "Guacamole_R",
            label="Guacamole resistance-like signal",
            unit="Ohm",
            get_cmd=lambda trace_name="Guacamole_R": self._get_measurement(trace_name),
        )

        self.add_parameter(
            "Freud_dR_dField",
            label="d(Freud_R)/dField",
            unit="Ohm/T",
            get_cmd=lambda trace_name="Freud_R": self._get_slope(trace_name),
        )

        self.add_parameter(
            "Guacamole_dR_dField",
            label="d(Guacamole_R)/dField",
            unit="Ohm/T",
            get_cmd=lambda trace_name="Guacamole_R": self._get_slope(trace_name),
        )

        self.add_parameter(
            "Freud_region_code",
            label="Freud local region code",
            unit="",
            get_cmd=lambda trace_name="Freud_R": self._get_region_code(trace_name),
        )

        self.add_parameter(
            "Guacamole_region_code",
            label="Guacamole local region code",
            unit="",
            get_cmd=lambda trace_name="Guacamole_R": self._get_region_code(trace_name),
        )

    def _setup_interpolation_and_analysis(self) -> None:
        """
        Prepare 1D interpolation arrays and derivative-based trace analysis.
        """
        self._interpolation_data = {}
        self._slope_data = {}
        self._analysis = {
            trace_name: self._empty_analysis(trace_name) for trace_name in self.TRACE_COLUMNS
        }

        if self._data is None:
            return

        field = self._data["Field"].to_numpy(dtype=float)

        for trace_name in self.TRACE_COLUMNS:
            values = self._data[trace_name].to_numpy(dtype=float)
            mask = np.isfinite(field) & np.isfinite(values)

            x = field[mask]
            y = values[mask]

            if x.size == 0:
                self._analysis[trace_name] = self._empty_analysis(trace_name)
                continue

            self._interpolation_data[trace_name] = (x, y)

            if x.size == 1:
                slope = np.array([np.nan], dtype=float)
                y_for_analysis = y.copy()
            else:
                y_for_analysis = self._smooth_array(y)
                slope = np.gradient(y_for_analysis, x)

            self._slope_data[trace_name] = (x, slope)
            self._analysis[trace_name] = self._analyze_trace_regions(
                trace_name=trace_name,
                field=x,
                values=y_for_analysis,
                slope=slope,
            )

    def _get_field(self) -> float:
        """Return the current field setpoint."""
        return float(self._param_values.get("Field", 0.0))

    def _set_field(self, value: float) -> None:
        """
        Set the magnetic field setpoint.

        If `field_sweep_rate_limit` was supplied at construction time, enforce
        the rate limit in T/s.
        """
        new_value = float(value)
        now = time.time()

        previous_value = float(self._param_values.get("Field", new_value))
        previous_time = self._param_timestamps.get("Field")

        if (
            self._field_sweep_rate_limit is not None
            and self._field_sweep_rate_limit > 0
            and previous_time is not None
        ):
            dt = now - previous_time
            if dt > 0:
                rate = abs(new_value - previous_value) / dt
                if rate > self._field_sweep_rate_limit:
                    raise ValueError(
                        f"Requested Field sweep rate {rate:.6g} T/s exceeds the "
                        f"configured limit of {self._field_sweep_rate_limit:.6g} T/s."
                    )

        self._param_values["Field"] = new_value
        self._param_timestamps["Field"] = now

    def _get_measurement(self, trace_name: str) -> float:
        """Return an interpolated trace value at the current field."""
        trace_name = self._validate_trace_name(trace_name)

        if trace_name not in self._interpolation_data:
            return float("nan")

        field_value = self._get_field()
        x, y = self._interpolation_data[trace_name]
        return self._interpolate_1d(field_value, x, y)

    def _get_slope(self, trace_name: str) -> float:
        """Return the local derivative d(trace)/dField at the current field."""
        trace_name = self._validate_trace_name(trace_name)

        if trace_name not in self._slope_data:
            return float("nan")

        field_value = self._get_field()
        x, y = self._slope_data[trace_name]
        return self._interpolate_1d(field_value, x, y)

    def _get_region_code(self, trace_name: str) -> float:
        """
        Return the local region code at the current field.

        Codes:
        -1.0: transition-like
         0.0: intermediate
         1.0: plateau-like
        """
        label = self.get_local_region_label(trace_name)
        if label == "transition-like":
            return -1.0
        if label == "plateau-like":
            return 1.0
        return 0.0

    @staticmethod
    def _interpolate_1d(x_query: float, x_data: np.ndarray, y_data: np.ndarray) -> float:
        """
        Linearly interpolate a 1D trace.

        Returns NaN outside the tabulated field range.
        """
        if not np.isfinite(x_query):
            return float("nan")

        if x_data.size == 0 or y_data.size == 0:
            return float("nan")

        if x_data.size == 1:
            return float(y_data[0])

        if x_query < x_data[0] or x_query > x_data[-1]:
            return float("nan")

        return float(np.interp(x_query, x_data, y_data))

    @classmethod
    def _smooth_array(cls, values: np.ndarray, window: Optional[int] = None) -> np.ndarray:
        """
        Apply a simple moving-average smoother for derivative estimation.
        """
        arr = np.asarray(values, dtype=float)
        n_points = arr.size

        if n_points < 3:
            return arr.copy()

        if window is None:
            window = max(3, int(round(cls.SMOOTHING_FRACTION * n_points)))

        if window % 2 == 0:
            window += 1

        max_window = n_points if n_points % 2 == 1 else n_points - 1
        window = min(window, max_window)

        if window < 3:
            return arr.copy()

        kernel = np.ones(window, dtype=float) / float(window)
        pad = window // 2
        padded = np.pad(arr, pad_width=pad, mode="edge")
        return np.convolve(padded, kernel, mode="valid")

    def _analyze_trace_regions(
        self,
        trace_name: str,
        field: np.ndarray,
        values: np.ndarray,
        slope: np.ndarray,
    ) -> Dict[str, Any]:
        """
        Identify approximate plateau-like and transition-like field intervals.

        The classification is derivative-based:
        - low absolute slope -> plateau-like
        - high absolute slope -> transition-like

        Thresholds are chosen from percentiles of |dR/dField| after smoothing.
        """
        result = self._empty_analysis(trace_name)

        if field.size == 0:
            return result

        field = np.asarray(field, dtype=float)
        values = np.asarray(values, dtype=float)
        slope = np.asarray(slope, dtype=float)

        result["field_start"] = float(field[0])
        result["field_stop"] = float(field[-1])

        finite_slope = slope[np.isfinite(slope)]
        abs_slope = np.abs(finite_slope)

        tiny = 1e-15
        if abs_slope.size == 0:
            plateau_regions = [(float(field[0]), float(field[-1]))] if field.size > 1 else []
            summary = (
                f"{trace_name} could not be differentiated reliably. "
                f"Plateau-like field regions: {self._format_intervals(plateau_regions)}. "
                f"Transition-like field regions: none identified."
            )
            result.update(
                {
                    "plateau_regions": plateau_regions,
                    "transition_regions": [],
                    "summary": summary,
                    "low_slope_threshold": np.nan,
                    "high_slope_threshold": np.nan,
                    "overall_change": float(values[-1] - values[0]) if values.size > 0 else np.nan,
                    "dynamic_range": float(np.nanmax(values) - np.nanmin(values))
                    if values.size > 0
                    else np.nan,
                    "sign_changes": 0,
                }
            )
            return result

        max_abs_slope = float(np.nanmax(abs_slope))
        if max_abs_slope <= tiny:
            plateau_regions = [(float(field[0]), float(field[-1]))] if field.size > 1 else []
            summary = (
                f"{trace_name} is approximately constant with magnetic field. "
                f"Plateau-like field regions: {self._format_intervals(plateau_regions)}. "
                f"Transition-like field regions: none identified."
            )
            result.update(
                {
                    "plateau_regions": plateau_regions,
                    "transition_regions": [],
                    "summary": summary,
                    "low_slope_threshold": 0.0,
                    "high_slope_threshold": 0.0,
                    "overall_change": float(values[-1] - values[0]) if values.size > 0 else np.nan,
                    "dynamic_range": float(np.nanmax(values) - np.nanmin(values))
                    if values.size > 0
                    else np.nan,
                    "sign_changes": 0,
                }
            )
            return result

        low_thr = float(np.nanpercentile(abs_slope, self.LOW_SLOPE_PERCENTILE))
        high_thr = float(np.nanpercentile(abs_slope, self.HIGH_SLOPE_PERCENTILE))

        if not np.isfinite(low_thr):
            low_thr = float(np.nanmedian(abs_slope))
        if not np.isfinite(high_thr):
            high_thr = float(np.nanmax(abs_slope))

        if high_thr <= low_thr:
            high_thr = low_thr + max(float(np.nanstd(abs_slope)), tiny)

        plateau_mask = np.abs(slope) <= low_thr
        transition_mask = np.abs(slope) >= high_thr

        gap_points = max(1, int(round(0.01 * field.size)))
        min_points = max(3, int(round(self.MIN_REGION_FRACTION * field.size)))

        plateau_mask = self._fill_short_gaps(plateau_mask, gap_points)
        transition_mask = self._fill_short_gaps(transition_mask, gap_points)

        plateau_regions = self._mask_to_intervals(field, plateau_mask, min_points)
        transition_regions = self._mask_to_intervals(field, transition_mask, min_points)

        plateau_regions = self._select_dominant_intervals(plateau_regions, self.MAX_REPORTED_INTERVALS)
        transition_regions = self._select_dominant_intervals(
            transition_regions, self.MAX_REPORTED_INTERVALS
        )

        overall_change = float(values[-1] - values[0]) if values.size > 0 else np.nan
        dynamic_range = (
            float(np.nanmax(values) - np.nanmin(values)) if values.size > 0 else np.nan
        )
        sign_changes = self._count_sign_changes(slope)

        evolution_text = self._summarize_evolution(
            overall_change=overall_change,
            dynamic_range=dynamic_range,
            sign_changes=sign_changes,
        )

        summary = (
            f"{trace_name} {evolution_text}. "
            f"Plateau-like field regions: {self._format_intervals(plateau_regions)}. "
            f"Transition-like field regions: {self._format_intervals(transition_regions)}."
        )

        result.update(
            {
                "plateau_regions": plateau_regions,
                "transition_regions": transition_regions,
                "summary": summary,
                "low_slope_threshold": low_thr,
                "high_slope_threshold": high_thr,
                "overall_change": overall_change,
                "dynamic_range": dynamic_range,
                "sign_changes": sign_changes,
            }
        )
        return result

    @staticmethod
    def _fill_short_gaps(mask: np.ndarray, max_gap: int) -> np.ndarray:
        """
        Fill short False runs between True regions to reduce over-fragmentation.
        """
        result = np.asarray(mask, dtype=bool).copy()
        if result.size == 0 or max_gap <= 0:
            return result

        idx = 0
        n = result.size
        while idx < n:
            if result[idx]:
                idx += 1
                continue

            start = idx
            while idx < n and not result[idx]:
                idx += 1
            end = idx - 1

            left_true = start > 0 and result[start - 1]
            right_true = idx < n and result[idx]

            if left_true and right_true and (end - start + 1) <= max_gap:
                result[start : end + 1] = True

        return result

    @staticmethod
    def _mask_to_intervals(
        field: np.ndarray, mask: np.ndarray, min_points: int
    ) -> List[Tuple[float, float]]:
        """
        Convert a boolean mask into contiguous field intervals.
        """
        intervals: List[Tuple[float, float]] = []
        if field.size == 0 or mask.size == 0:
            return intervals

        idx = 0
        n = mask.size
        while idx < n:
            if not mask[idx]:
                idx += 1
                continue

            start = idx
            while idx + 1 < n and mask[idx + 1]:
                idx += 1
            end = idx

            if (end - start + 1) >= min_points:
                intervals.append((float(field[start]), float(field[end])))

            idx += 1

        return intervals

    @staticmethod
    def _select_dominant_intervals(
        intervals: List[Tuple[float, float]], max_intervals: int
    ) -> List[Tuple[float, float]]:
        """
        Keep the widest intervals when too many are detected.
        """
        if len(intervals) <= max_intervals:
            return intervals

        widest = sorted(intervals, key=lambda item: (item[1] - item[0]), reverse=True)[
            :max_intervals
        ]
        return sorted(widest, key=lambda item: item[0])

    @staticmethod
    def _count_sign_changes(slope: np.ndarray) -> int:
        """
        Count sign changes in the slope after removing near-zero segments.
        """
        slope = np.asarray(slope, dtype=float)
        finite = slope[np.isfinite(slope)]
        if finite.size < 2:
            return 0

        threshold = max(1e-15, 0.05 * float(np.nanmedian(np.abs(finite))))
        sign = np.sign(finite)
        sign[np.abs(finite) <= threshold] = 0.0
        sign = sign[sign != 0.0]

        if sign.size < 2:
            return 0

        return int(np.sum(sign[1:] * sign[:-1] < 0))

    @staticmethod
    def _summarize_evolution(
        overall_change: float, dynamic_range: float, sign_changes: int
    ) -> str:
        """
        Build a short text description of how a trace evolves with field.
        """
        if not np.isfinite(dynamic_range) or dynamic_range <= 0:
            return "is approximately constant with magnetic field"

        if not np.isfinite(overall_change):
            return "has an unavailable overall trend"

        if abs(overall_change) <= 0.02 * dynamic_range:
            if sign_changes >= 3:
                return "is non-monotonic with little net change across the field range"
            return "changes only weakly across the field range"

        if sign_changes == 0:
            if overall_change > 0:
                return "increases with magnetic field"
            return "decreases with magnetic field"

        if sign_changes <= 2:
            if overall_change > 0:
                return "shows mild non-monotonicity but overall increases with magnetic field"
            return "shows mild non-monotonicity but overall decreases with magnetic field"

        if overall_change > 0:
            return "is non-monotonic and overall increases with magnetic field"
        return "is non-monotonic and overall decreases with magnetic field"

    @staticmethod
    def _format_intervals(intervals: List[Tuple[float, float]]) -> str:
        """
        Format field intervals as a concise string.
        """
        if not intervals:
            return "none identified"
        return "; ".join(f"{start:.6g} to {stop:.6g} T" for start, stop in intervals)

    @staticmethod
    def _intervals_to_snapshot(intervals: List[Tuple[float, float]]) -> List[Dict[str, float]]:
        """
        Convert intervals into a snapshot-friendly list of dictionaries.
        """
        return [{"start_T": float(start), "stop_T": float(stop)} for start, stop in intervals]

    def _empty_analysis(self, trace_name: str) -> Dict[str, Any]:
        """Return a default analysis record for a trace."""
        return {
            "trace_name": trace_name,
            "summary": f"No data available for {trace_name}.",
            "plateau_regions": [],
            "transition_regions": [],
            "low_slope_threshold": np.nan,
            "high_slope_threshold": np.nan,
            "overall_change": np.nan,
            "dynamic_range": np.nan,
            "sign_changes": 0,
            "field_start": np.nan,
            "field_stop": np.nan,
        }

    def _validate_trace_name(self, trace_name: str) -> str:
        """Validate a public trace-name argument."""
        if trace_name not in self.TRACE_COLUMNS:
            raise ValueError(
                f"Unknown trace '{trace_name}'. Expected one of {self.TRACE_COLUMNS}."
            )
        return trace_name

    def get_plateau_regions(self, trace_name: str) -> List[Tuple[float, float]]:
        """
        Return approximate plateau-like field intervals for a trace.
        """
        trace_name = self._validate_trace_name(trace_name)
        return list(self._analysis.get(trace_name, {}).get("plateau_regions", []))

    def get_transition_regions(self, trace_name: str) -> List[Tuple[float, float]]:
        """
        Return approximate transition-like field intervals for a trace.
        """
        trace_name = self._validate_trace_name(trace_name)
        return list(self._analysis.get(trace_name, {}).get("transition_regions", []))

    def get_trace_summary(self, trace_name: str) -> str:
        """
        Return a human-readable summary of how a trace evolves with field.
        """
        trace_name = self._validate_trace_name(trace_name)
        return str(self._analysis.get(trace_name, {}).get("summary", ""))

    def get_local_region_label(self, trace_name: str, field_value: Optional[float] = None) -> str:
        """
        Classify the current field position for a given trace.

        Returns one of:
        - 'transition-like'
        - 'plateau-like'
        - 'intermediate'
        """
        trace_name = self._validate_trace_name(trace_name)
        if field_value is None:
            field_value = self._get_field()

        analysis = self._analysis.get(trace_name, self._empty_analysis(trace_name))
        epsilon = max(1e-12, 1e-9 * self._field_span)

        for start, stop in analysis.get("transition_regions", []):
            if (start - epsilon) <= field_value <= (stop + epsilon):
                return "transition-like"

        for start, stop in analysis.get("plateau_regions", []):
            if (start - epsilon) <= field_value <= (stop + epsilon):
                return "plateau-like"

        return "intermediate"

    def get_analysis(self) -> Dict[str, Dict[str, Any]]:
        """
        Return a snapshot-friendly analysis dictionary for both traces.
        """
        analysis_dict: Dict[str, Dict[str, Any]] = {}
        for trace_name in self.TRACE_COLUMNS:
            trace_analysis = self._analysis.get(trace_name, self._empty_analysis(trace_name))
            low_thr = trace_analysis.get("low_slope_threshold", np.nan)
            high_thr = trace_analysis.get("high_slope_threshold", np.nan)

            analysis_dict[trace_name] = {
                "summary": str(trace_analysis.get("summary", "")),
                "plateau_regions": self._intervals_to_snapshot(
                    trace_analysis.get("plateau_regions", [])
                ),
                "transition_regions": self._intervals_to_snapshot(
                    trace_analysis.get("transition_regions", [])
                ),
                "local_region_label": self.get_local_region_label(trace_name),
                "low_slope_threshold_Ohm_per_T": (
                    float(low_thr) if np.isfinite(low_thr) else None
                ),
                "high_slope_threshold_Ohm_per_T": (
                    float(high_thr) if np.isfinite(high_thr) else None
                ),
                "overall_change_Ohm": (
                    float(trace_analysis["overall_change"])
                    if np.isfinite(trace_analysis.get("overall_change", np.nan))
                    else None
                ),
                "dynamic_range_Ohm": (
                    float(trace_analysis["dynamic_range"])
                    if np.isfinite(trace_analysis.get("dynamic_range", np.nan))
                    else None
                ),
                "sign_changes": int(trace_analysis.get("sign_changes", 0)),
            }
        return analysis_dict

    def get_data(self) -> Optional[pd.DataFrame]:
        """
        Return a copy of the loaded dataframe, or None if no data are loaded.
        """
        if self._data is None:
            return None
        return self._data.copy()

    def describe_device(self) -> str:
        """
        Return a combined summary covering both traces.
        """
        return "\n".join(self.get_trace_summary(trace_name) for trace_name in self.TRACE_COLUMNS)

    def get_idn(self) -> Dict[str, str]:
        """Return standard instrument identification."""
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
        Extend the base snapshot with data provenance and trace analysis.
        """
        snapshot = super().snapshot_base(
            update=update, params_to_skip_update=params_to_skip_update
        )
        snapshot["data_file"] = str(self.data_file)
        snapshot["has_data"] = self._data is not None
        snapshot["data_load_error"] = self._data_load_error
        snapshot["field_range_T"] = [float(self._field_min), float(self._field_max)]
        snapshot["field_sweep_rate_limit_T_per_s"] = (
            float(self._field_sweep_rate_limit)
            if self._field_sweep_rate_limit is not None
            else None
        )

        if self._data is not None:
            snapshot["data_shape"] = [int(self._data.shape[0]), int(self._data.shape[1])]
            snapshot["columns"] = list(self._data.columns)

        snapshot["trace_analysis"] = self.get_analysis()
        return snapshot
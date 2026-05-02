"""
Auto-generated QCoDeS virtual instrument for
QDB-NTJV748VJ.

This device models a 1D line-cut dataset with:
- one independent axis column
- two dependent signal traces
- derived comparison metrics and interpolated quantities

The original CSV metadata do not specify physical units, channel identities,
or acquisition settings, so parameters are exposed with empty unit strings.
"""

from __future__ import annotations

import re
import warnings
from functools import partial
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
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_NTJV748VJ(DummyBase):
    """
    Virtual QCoDeS instrument backed by a CSV line-cut dataset.

    Dataset interpretation:
    - Column 1: independent swept axis
    - Column 2: first signal trace
    - Column 3: second signal trace

    The instrument exposes:
    - a controllable independent axis parameter
    - interpolated signal parameters for both traces
    - derived pointwise comparison parameters
    - global comparison metrics computed from the loaded dataset
    """

    DEFAULT_DATA_FILE = r".data\QDB-NTJV748VJ_Fig.5Q linecut.csv"
    DEFAULT_RAW_COLUMNS = ("axis", "trace_1", "trace_2")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional override for the CSV file path.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = str(data_file or self.DEFAULT_DATA_FILE)

        self._data: Optional[pd.DataFrame] = None
        self._data_origin: str = "unknown"

        self._axis_column: str = self.DEFAULT_RAW_COLUMNS[0]
        self._trace_1_column: str = self.DEFAULT_RAW_COLUMNS[1]
        self._trace_2_column: str = self.DEFAULT_RAW_COLUMNS[2]

        self._x = np.array([], dtype=float)
        self._trace_1 = np.array([], dtype=float)
        self._trace_2 = np.array([], dtype=float)

        self._axis_min: float = 0.0
        self._axis_max: float = 1.0
        self._n_points: int = 0
        self._axis_value: float = 0.0

        self._series_data: Dict[str, np.ndarray] = {}
        self._interpolators: Dict[str, Any] = {}
        self._trend_summary_cache: Dict[str, Any] = {}

        try:
            self._load_data()
            self._prepare_dataset()
        except Exception as exc:
            warnings.warn(
                f"Could not load/prepare CSV data from {self.data_file!r}: {exc}. "
                "Falling back to a deterministic synthetic dataset."
            )
            self._data = self._build_synthetic_dataset()
            self._data_origin = f"synthetic_fallback:{exc.__class__.__name__}"
            self._prepare_dataset()

        self._setup_interpolation()
        self._trend_summary_cache = self._compute_trend_summary()

        self._axis_value = float(self._axis_min)

        self._axis_alias_name = self._sanitize_parameter_name(
            f"axis_{self._axis_column}", prefix="axis"
        )
        self._trace_1_alias_name = self._sanitize_parameter_name(
            f"trace_{self._trace_1_column}", prefix="trace"
        )
        self._trace_2_alias_name = self._sanitize_parameter_name(
            f"trace_{self._trace_2_column}", prefix="trace"
        )

        self._setup_parameters()

    @staticmethod
    def _sanitize_parameter_name(raw_name: str, prefix: str = "param") -> str:
        """
        Convert an arbitrary column-derived string into a safe parameter name.
        """
        sanitized = re.sub(r"[^0-9a-zA-Z_]+", "_", str(raw_name)).strip("_")
        sanitized = re.sub(r"_+", "_", sanitized)
        if not sanitized:
            sanitized = prefix
        if sanitized[0].isdigit():
            sanitized = f"{prefix}_{sanitized}"
        return sanitized

    def _load_data(self) -> None:
        """
        Load the CSV file into a pandas DataFrame.

        The loader uses delimiter auto-detection for robustness.
        """
        csv_path = Path(self.data_file).expanduser()
        self._data = pd.read_csv(csv_path, sep=None, engine="python")
        self._data_origin = "csv"

    def _build_synthetic_dataset(self) -> pd.DataFrame:
        """
        Build a deterministic synthetic fallback dataset.

        This is only used when the requested CSV file cannot be loaded.
        """
        x = np.linspace(11.1, 30.0, 200)
        y1 = 0.014 + 0.0040 * np.sin(0.45 * x) - 0.0015 * (x - np.mean(x)) / (x.max() - x.min())
        y2 = (
            0.020
            + 0.0070 * np.sin(0.43 * x + 0.8)
            + 0.0010 * (x - np.mean(x)) / (x.max() - x.min())
        )

        return pd.DataFrame(
            {
                self.DEFAULT_RAW_COLUMNS[0]: x,
                self.DEFAULT_RAW_COLUMNS[1]: y1,
                self.DEFAULT_RAW_COLUMNS[2]: y2,
            }
        )

    def _prepare_dataset(self) -> None:
        """
        Clean, validate, and prepare the dataset for interpolation.
        """
        if self._data is None:
            raise ValueError("No dataset is available.")

        df = self._data.copy()
        df.columns = [str(col).strip() for col in df.columns]

        unnamed_cols = [col for col in df.columns if col.lower().startswith("unnamed")]
        if unnamed_cols:
            df = df.drop(columns=unnamed_cols)

        if df.shape[1] < 3:
            raise ValueError(
                f"Expected at least 3 columns, found {df.shape[1]} columns: {list(df.columns)}"
            )

        # Keep the first three columns as the primary line-cut representation.
        df = df.iloc[:, :3].copy()
        self._axis_column, self._trace_1_column, self._trace_2_column = list(df.columns)

        for col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        df = df.dropna(how="all")
        df = df.dropna(subset=[self._axis_column])

        if df.empty:
            raise ValueError("No valid numeric rows remain after cleaning.")

        # Average duplicate x values if they exist and sort by the axis.
        df = (
            df.groupby(self._axis_column, as_index=False)
            .mean(numeric_only=True)
            .sort_values(self._axis_column)
            .reset_index(drop=True)
        )

        if len(df) < 2:
            raise ValueError("At least two valid axis points are required for interpolation.")

        self._data = df

        self._x = df[self._axis_column].to_numpy(dtype=float)
        self._trace_1 = df[self._trace_1_column].to_numpy(dtype=float)
        self._trace_2 = df[self._trace_2_column].to_numpy(dtype=float)

        self._axis_min = float(np.nanmin(self._x))
        self._axis_max = float(np.nanmax(self._x))
        self._n_points = int(len(df))

        trace_diff = self._trace_1 - self._trace_2
        with np.errstate(divide="ignore", invalid="ignore"):
            trace_ratio = self._trace_1 / self._trace_2
        trace_ratio[~np.isfinite(trace_ratio)] = np.nan

        trace_1_slope = self._compute_gradient(self._x, self._trace_1)
        trace_2_slope = self._compute_gradient(self._x, self._trace_2)

        self._series_data = {
            "trace_1": self._trace_1,
            "trace_2": self._trace_2,
            "trace_diff": trace_diff,
            "trace_ratio": trace_ratio,
            "trace_1_slope": trace_1_slope,
            "trace_2_slope": trace_2_slope,
        }

    @staticmethod
    def _compute_gradient(x: np.ndarray, y: np.ndarray) -> np.ndarray:
        """
        Compute dy/dx on the valid portion of the data.
        """
        grad = np.full_like(y, np.nan, dtype=float)
        mask = np.isfinite(x) & np.isfinite(y)
        valid_count = int(np.count_nonzero(mask))

        if valid_count < 2:
            return grad

        edge_order = 1 if valid_count < 3 else 2
        grad_valid = np.gradient(y[mask], x[mask], edge_order=edge_order)
        grad[mask] = grad_valid
        return grad

    def _setup_interpolation(self) -> None:
        """
        Create 1D interpolators for all pointwise series.
        """
        self._interpolators = {}

        for series_name, y in self._series_data.items():
            mask = np.isfinite(self._x) & np.isfinite(y)
            if np.count_nonzero(mask) < 2:
                continue

            x_valid = self._x[mask]
            y_valid = y[mask]

            order = np.argsort(x_valid)
            x_valid = x_valid[order]
            y_valid = y_valid[order]

            if HAS_SCIPY:
                self._interpolators[series_name] = interp1d(
                    x_valid,
                    y_valid,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
            else:
                self._interpolators[series_name] = (x_valid, y_valid)

    def _interp_series(self, series_name: str, x_value: float) -> float:
        """
        Evaluate a series at the requested axis value.
        """
        if series_name not in self._interpolators:
            return float("nan")

        interpolator = self._interpolators[series_name]

        if HAS_SCIPY and callable(interpolator):
            value = interpolator(float(x_value))
            return float(np.asarray(value).squeeze())

        x_valid, y_valid = interpolator
        if float(x_value) < x_valid[0] or float(x_value) > x_valid[-1]:
            return float("nan")
        return float(np.interp(float(x_value), x_valid, y_valid))

    def _compute_trend_summary(self) -> Dict[str, Any]:
        """
        Compute global comparison metrics directly from the dataset.
        """
        summary: Dict[str, Any] = {
            "axis_min": float(self._axis_min),
            "axis_max": float(self._axis_max),
            "n_points": int(self._n_points),
            "trace_1_start": float("nan"),
            "trace_1_end": float("nan"),
            "trace_1_net_change": float("nan"),
            "trace_1_min": float("nan"),
            "trace_1_max": float("nan"),
            "trace_1_axis_at_min": float("nan"),
            "trace_1_axis_at_max": float("nan"),
            "trace_2_start": float("nan"),
            "trace_2_end": float("nan"),
            "trace_2_net_change": float("nan"),
            "trace_2_min": float("nan"),
            "trace_2_max": float("nan"),
            "trace_2_axis_at_min": float("nan"),
            "trace_2_axis_at_max": float("nan"),
            "trace_correlation": float("nan"),
            "crossover_count": 0,
            "mean_difference": float("nan"),
            "max_abs_difference": float("nan"),
            "axis_at_max_abs_difference": float("nan"),
            "trace_1_above_fraction": float("nan"),
            "trace_2_above_fraction": float("nan"),
            "dominant_trace": "unknown",
        }

        def _single_trace_stats(x: np.ndarray, y: np.ndarray, prefix: str) -> None:
            mask = np.isfinite(x) & np.isfinite(y)
            if not np.any(mask):
                return

            xv = x[mask]
            yv = y[mask]

            idx_min = int(np.nanargmin(yv))
            idx_max = int(np.nanargmax(yv))

            summary[f"{prefix}_start"] = float(yv[0])
            summary[f"{prefix}_end"] = float(yv[-1])
            summary[f"{prefix}_net_change"] = float(yv[-1] - yv[0])
            summary[f"{prefix}_min"] = float(np.nanmin(yv))
            summary[f"{prefix}_max"] = float(np.nanmax(yv))
            summary[f"{prefix}_axis_at_min"] = float(xv[idx_min])
            summary[f"{prefix}_axis_at_max"] = float(xv[idx_max])

        _single_trace_stats(self._x, self._trace_1, "trace_1")
        _single_trace_stats(self._x, self._trace_2, "trace_2")

        common_mask = np.isfinite(self._x) & np.isfinite(self._trace_1) & np.isfinite(self._trace_2)
        if not np.any(common_mask):
            return summary

        x_common = self._x[common_mask]
        y1_common = self._trace_1[common_mask]
        y2_common = self._trace_2[common_mask]
        diff = y1_common - y2_common

        summary["mean_difference"] = float(np.nanmean(diff))
        summary["trace_1_above_fraction"] = float(np.mean(diff > 0))
        summary["trace_2_above_fraction"] = float(np.mean(diff < 0))

        if summary["trace_1_above_fraction"] > summary["trace_2_above_fraction"]:
            summary["dominant_trace"] = "trace_1"
        elif summary["trace_2_above_fraction"] > summary["trace_1_above_fraction"]:
            summary["dominant_trace"] = "trace_2"
        else:
            summary["dominant_trace"] = "tie"

        if len(diff) >= 1:
            idx_abs = int(np.nanargmax(np.abs(diff)))
            summary["max_abs_difference"] = float(np.abs(diff[idx_abs]))
            summary["axis_at_max_abs_difference"] = float(x_common[idx_abs])

        if len(diff) >= 2:
            signs = np.sign(diff)
            signs = signs[signs != 0]
            if len(signs) >= 2:
                summary["crossover_count"] = int(np.sum(signs[1:] != signs[:-1]))

        if len(y1_common) >= 2:
            with np.errstate(invalid="ignore"):
                corr = np.corrcoef(y1_common, y2_common)[0, 1]
            if np.isfinite(corr):
                summary["trace_correlation"] = float(corr)

        return summary

    def _get_axis(self) -> float:
        """
        Return the current independent axis setpoint.
        """
        return float(self._axis_value)

    def _set_axis(self, value: float) -> None:
        """
        Set the independent axis setpoint.
        """
        value = float(value)
        if not np.isfinite(value):
            raise ValueError("Axis value must be finite.")
        if value < self._axis_min or value > self._axis_max:
            raise ValueError(
                f"Axis value {value} is outside the loaded data range "
                f"[{self._axis_min}, {self._axis_max}]."
            )
        self._axis_value = value

    def _get_series(self, series_name: str) -> float:
        """
        Return the interpolated value for a named series at the current axis setpoint.
        """
        return self._interp_series(series_name, self._axis_value)

    def _get_metric(self, metric_name: str) -> Any:
        """
        Return a cached global metric derived from the full dataset.
        """
        return self._trend_summary_cache.get(metric_name)

    def _setup_parameters(self) -> None:
        """
        Register QCoDeS parameters.
        """
        axis_label = f"Independent axis [{self._axis_column}]"
        trace_1_label = f"Trace 1 [{self._trace_1_column}]"
        trace_2_label = f"Trace 2 [{self._trace_2_column}]"

        self.add_parameter(
            "axis",
            label=axis_label,
            unit="",
            get_cmd=self._get_axis,
            set_cmd=self._set_axis,
            vals=Numbers(float(self._axis_min), float(self._axis_max)),
        )

        self.add_parameter(
            self._axis_alias_name,
            label=f"Alias of axis column [{self._axis_column}]",
            unit="",
            get_cmd=self._get_axis,
            set_cmd=self._set_axis,
            vals=Numbers(float(self._axis_min), float(self._axis_max)),
        )

        self.add_parameter(
            "trace_1",
            label=trace_1_label,
            unit="",
            get_cmd=partial(self._get_series, "trace_1"),
        )

        self.add_parameter(
            self._trace_1_alias_name,
            label=f"Alias of trace 1 column [{self._trace_1_column}]",
            unit="",
            get_cmd=partial(self._get_series, "trace_1"),
        )

        self.add_parameter(
            "trace_2",
            label=trace_2_label,
            unit="",
            get_cmd=partial(self._get_series, "trace_2"),
        )

        self.add_parameter(
            self._trace_2_alias_name,
            label=f"Alias of trace 2 column [{self._trace_2_column}]",
            unit="",
            get_cmd=partial(self._get_series, "trace_2"),
        )

        self.add_parameter(
            "trace_diff",
            label="Trace 1 minus Trace 2",
            unit="",
            get_cmd=partial(self._get_series, "trace_diff"),
        )

        self.add_parameter(
            "trace_ratio",
            label="Trace 1 divided by Trace 2",
            unit="",
            get_cmd=partial(self._get_series, "trace_ratio"),
        )

        self.add_parameter(
            "trace_1_slope",
            label="Local slope of Trace 1 versus axis",
            unit="",
            get_cmd=partial(self._get_series, "trace_1_slope"),
        )

        self.add_parameter(
            "trace_2_slope",
            label="Local slope of Trace 2 versus axis",
            unit="",
            get_cmd=partial(self._get_series, "trace_2_slope"),
        )

        self.add_parameter(
            "axis_min",
            label="Minimum axis value in dataset",
            unit="",
            get_cmd=partial(self._get_metric, "axis_min"),
        )

        self.add_parameter(
            "axis_max",
            label="Maximum axis value in dataset",
            unit="",
            get_cmd=partial(self._get_metric, "axis_max"),
        )

        self.add_parameter(
            "n_points",
            label="Number of points in dataset",
            unit="",
            get_cmd=partial(self._get_metric, "n_points"),
        )

        self.add_parameter(
            "trace_1_net_change",
            label="Net change of Trace 1 across the measured axis range",
            unit="",
            get_cmd=partial(self._get_metric, "trace_1_net_change"),
        )

        self.add_parameter(
            "trace_2_net_change",
            label="Net change of Trace 2 across the measured axis range",
            unit="",
            get_cmd=partial(self._get_metric, "trace_2_net_change"),
        )

        self.add_parameter(
            "trace_correlation",
            label="Pearson correlation between the two traces",
            unit="",
            get_cmd=partial(self._get_metric, "trace_correlation"),
        )

        self.add_parameter(
            "crossover_count",
            label="Number of sign changes in Trace 1 - Trace 2 across the dataset",
            unit="",
            get_cmd=partial(self._get_metric, "crossover_count"),
        )

        self.add_parameter(
            "max_abs_difference",
            label="Maximum absolute separation between the two traces",
            unit="",
            get_cmd=partial(self._get_metric, "max_abs_difference"),
        )

        self.add_parameter(
            "axis_at_max_abs_difference",
            label="Axis value at maximum absolute trace separation",
            unit="",
            get_cmd=partial(self._get_metric, "axis_at_max_abs_difference"),
        )

    def current_point(self) -> Dict[str, float]:
        """
        Return the current interpolated point for all pointwise series.
        """
        return {
            "axis": float(self._axis_value),
            "trace_1": float(self._get_series("trace_1")),
            "trace_2": float(self._get_series("trace_2")),
            "trace_diff": float(self._get_series("trace_diff")),
            "trace_ratio": float(self._get_series("trace_ratio")),
            "trace_1_slope": float(self._get_series("trace_1_slope")),
            "trace_2_slope": float(self._get_series("trace_2_slope")),
        }

    def get_raw_data(self) -> pd.DataFrame:
        """
        Return a copy of the prepared dataset.
        """
        if self._data is None:
            return pd.DataFrame()
        return self._data.copy()

    def compare_traces(self) -> Dict[str, Any]:
        """
        Return a summary of direct comparison features supported by the dataset.
        """
        return dict(self._trend_summary_cache)

    def get_idn(self) -> Dict[str, str]:
        """
        Return instrument identification metadata.
        """
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-NTJV748VJ",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard QCoDeS snapshot with data provenance and trend metadata.
        """
        try:
            snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        except TypeError:
            snap = super().snapshot_base(update=update)

        snap["data_file"] = self.data_file
        snap["data_origin"] = self._data_origin
        snap["raw_columns"] = [
            self._axis_column,
            self._trace_1_column,
            self._trace_2_column,
        ]
        snap["parameter_aliases"] = {
            "axis": self._axis_alias_name,
            "trace_1": self._trace_1_alias_name,
            "trace_2": self._trace_2_alias_name,
        }
        snap["data_shape"] = list(self._data.shape) if self._data is not None else [0, 0]
        snap["trend_summary"] = self.compare_traces()
        snap["current_point"] = self.current_point()
        return snap

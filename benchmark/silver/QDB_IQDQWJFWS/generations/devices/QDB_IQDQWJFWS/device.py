"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-IQDQWJFWS.

The CSV is interpreted as two separate voltage-dependent spectroscopy traces:
    - 'V(V)'   vs 'undoped'
    - 'V(V).1' vs 'doped'

The intermediate column 'Unnamed: 2' is treated as an auxiliary/separator
column unless it contains usable numeric data.
"""

from functools import partial
from pathlib import Path
import time
import warnings
from typing import Optional, Dict, Any, Tuple, List

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers, Enum
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


class Device_QDB_IQDQWJFWS(DummyBase):
    """
    Virtual QCoDeS instrument for a two-condition STM/STS spectroscopy dataset.

    This instrument exposes:
        - Separate bias controls for the undoped and doped traces
        - A common comparison bias for direct trace-to-trace comparison
        - Interpolated spectroscopy signals for each condition
        - A selectable-condition signal channel and a difference channel

    Data source mapping:
        bias_undoped  -> CSV column 'V(V)'
        undoped       -> CSV column 'undoped'
        bias_doped    -> CSV column 'V(V).1'
        doped         -> CSV column 'doped'

    Notes:
        - The CSV appears to be figure-source / processed plot data rather than a
          raw acquisition log.
        - The single sheet contains only voltage-dependent traces; by itself it is
          not phase-sensitive enough to distinguish simple s-wave from chiral
          sign-changing pairing.
    """

    DEFAULT_DATA_FILE = r".data\QDB-IQDQWJFWS_Fig.1c.csv"
    CONTRIBUTION_ID = "QDB-IQDQWJFWS"
    RAW_COLUMN_MAP = {
        "bias_undoped": "bias_undoped",
        "undoped": "undoped",
        "bias_doped": "bias_doped",
        "doped": "doped",
        "auxiliary": "bias",
    }

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        simulate_on_missing: bool = True,
        **kwargs: Any,
    ):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional override for the CSV file path.
            simulate_on_missing: If True, create synthetic traces when the CSV
                cannot be loaded so the instrument remains usable.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(data_file or self.DEFAULT_DATA_FILE)
        self.simulate_on_missing = simulate_on_missing

        self._raw_data: Optional[pd.DataFrame] = None
        self._raw_columns: List[str] = []
        self._source_mode: str = "missing"

        self._traces: Dict[str, Dict[str, np.ndarray]] = {
            "undoped": self._empty_trace(),
            "doped": self._empty_trace(),
        }

        self._aux_column_name: str = self.RAW_COLUMN_MAP["auxiliary"]
        self._aux_column_values: np.ndarray = np.array([], dtype=float)

        self._param_values: Dict[str, Any] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        self._load_data()
        self._setup_parameters()

    @staticmethod
    def _empty_trace() -> Dict[str, np.ndarray]:
        """Return an empty trace container."""
        return {
            "x": np.array([], dtype=float),
            "y": np.array([], dtype=float),
        }

    def _load_data(self) -> None:
        """
        Load the CSV data and extract the undoped/doped traces.

        If loading fails and simulation is enabled, synthetic traces are created.
        """
        data_path = self.data_file.expanduser()

        if not data_path.exists():
            warnings.warn(
                f"Data file not found: {data_path}. "
                f"{'Using synthetic fallback data.' if self.simulate_on_missing else 'Instrument will return NaN values.'}",
                RuntimeWarning,
            )
            if self.simulate_on_missing:
                self._load_synthetic_data()
            return

        try:
            df = pd.read_csv(data_path)
        except Exception as exc:
            warnings.warn(
                f"Failed to load CSV data from {data_path}: {exc}. "
                f"{'Using synthetic fallback data.' if self.simulate_on_missing else 'Instrument will return NaN values.'}",
                RuntimeWarning,
            )
            if self.simulate_on_missing:
                self._load_synthetic_data()
            return

        self._raw_data = df.copy()
        self._raw_columns = [str(col).strip() for col in df.columns]
        df.columns = self._raw_columns

        self._extract_auxiliary_column(df)
        self._traces["undoped"] = self._prepare_trace(
            df,
            self.RAW_COLUMN_MAP["bias_undoped"],
            self.RAW_COLUMN_MAP["undoped"],
        )
        self._traces["doped"] = self._prepare_trace(
            df,
            self.RAW_COLUMN_MAP["bias_doped"],
            self.RAW_COLUMN_MAP["doped"],
        )

        if self._trace_length("undoped") == 0 and self._trace_length("doped") == 0:
            warnings.warn(
                "CSV loaded but no valid numeric trace data were found. "
                f"{'Using synthetic fallback data.' if self.simulate_on_missing else 'Instrument will return NaN values.'}",
                RuntimeWarning,
            )
            if self.simulate_on_missing:
                self._load_synthetic_data()
                return

        self._source_mode = "csv"

    def _extract_auxiliary_column(self, df: pd.DataFrame) -> None:
        """
        Extract numeric values from the auxiliary column if present.

        The 'Unnamed: 2' column is common in exported figure-source spreadsheets
        and often acts as a separator. Numeric values are retained as metadata.
        """
        if self._aux_column_name not in df.columns:
            self._aux_column_values = np.array([], dtype=float)
            return

        aux = pd.to_numeric(df[self._aux_column_name], errors="coerce")
        aux = aux.replace([np.inf, -np.inf], np.nan).dropna()
        self._aux_column_values = aux.to_numpy(dtype=float)

    def _prepare_trace(self, df: pd.DataFrame, x_col: str, y_col: str) -> Dict[str, np.ndarray]:
        """
        Convert two CSV columns into a clean 1D interpolation trace.

        Steps:
            - Coerce both columns to numeric
            - Drop NaN/inf rows
            - Average duplicate x values
            - Sort by x

        Args:
            df: Source dataframe.
            x_col: Name of the bias column.
            y_col: Name of the signal column.

        Returns:
            Dictionary with sorted numpy arrays 'x' and 'y'.
        """
        if x_col not in df.columns or y_col not in df.columns:
            return self._empty_trace()

        x = pd.to_numeric(df[x_col], errors="coerce")
        y = pd.to_numeric(df[y_col], errors="coerce")

        clean = pd.DataFrame({"x": x, "y": y})
        clean = clean.replace([np.inf, -np.inf], np.nan).dropna()

        if clean.empty:
            return self._empty_trace()

        clean = clean.groupby("x", as_index=False)["y"].mean()
        clean = clean.sort_values("x").reset_index(drop=True)

        return {
            "x": clean["x"].to_numpy(dtype=float),
            "y": clean["y"].to_numpy(dtype=float),
        }

    def _load_synthetic_data(self) -> None:
        """
        Load simple synthetic spectroscopy traces.

        This keeps the instrument operational when the original CSV is not
        available.
        """
        x = np.linspace(-2.0, 2.0, 801)

        undoped = 1.00 - 0.60 * np.exp(-((x / 0.22) ** 2)) + 0.03 * np.cos(8.0 * x)

        doped = (
            0.96
            - 0.36 * np.exp(-(((x - 0.03) / 0.34) ** 2))
            + 0.02 * np.cos(8.0 * x + 0.45)
            + 0.04 * x
        )

        self._traces["undoped"] = {"x": x.copy(), "y": undoped.astype(float)}
        self._traces["doped"] = {"x": x.copy(), "y": doped.astype(float)}
        self._raw_data = None
        self._raw_columns = []
        self._source_mode = "synthetic"

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for the virtual instrument."""
        undoped_limits = self._trace_limits("undoped")
        doped_limits = self._trace_limits("doped")
        comparison_limits = self._comparison_bias_limits()

        self._register_numeric_parameter(
            name="bias_undoped",
            label="Undoped bias",
            unit="V",
            limits=undoped_limits,
        )
        self._register_numeric_parameter(
            name="bias_doped",
            label="Doped bias",
            unit="V",
            limits=doped_limits,
        )
        self._register_numeric_parameter(
            name="bias",
            label="Common comparison bias",
            unit="V",
            limits=comparison_limits,
        )

        self._register_choice_parameter(
            name="sample_condition",
            label="Selected sample condition",
            choices=("undoped", "doped"),
            initial_value="undoped",
        )

        self.add_parameter(
            "undoped",
            label="Undoped spectroscopy signal",
            unit="a.u.",
            get_cmd=partial(self._get_trace_signal, "undoped", "bias_undoped"),
        )

        self.add_parameter(
            "doped",
            label="Doped spectroscopy signal",
            unit="a.u.",
            get_cmd=partial(self._get_trace_signal, "doped", "bias_doped"),
        )

        self.add_parameter(
            "signal",
            label="Selected-condition spectroscopy signal",
            unit="a.u.",
            get_cmd=self._get_selected_signal,
        )

        self.add_parameter(
            "undoped_at_bias",
            label="Undoped spectroscopy signal at common bias",
            unit="a.u.",
            get_cmd=partial(self._get_trace_signal, "undoped", "bias"),
        )

        self.add_parameter(
            "doped_at_bias",
            label="Doped spectroscopy signal at common bias",
            unit="a.u.",
            get_cmd=partial(self._get_trace_signal, "doped", "bias"),
        )

        self.add_parameter(
            "trace_difference",
            label="Doped minus undoped at common bias",
            unit="a.u.",
            get_cmd=self._get_trace_difference,
        )

    def _register_numeric_parameter(
        self,
        name: str,
        label: str,
        unit: str,
        limits: Tuple[float, float],
        initial_value: Optional[float] = None,
    ) -> None:
        """
        Add a numeric independent parameter with validation.

        Args:
            name: Parameter name.
            label: Human-readable label.
            unit: Parameter unit.
            limits: (min, max) validation range.
            initial_value: Optional initial value. If None, a reasonable default
                is chosen from the range.
        """
        low, high = self._sanitize_limits(*limits)

        if initial_value is None:
            initial_value = self._choose_default_value(low, high)

        initial_value = float(np.clip(float(initial_value), low, high))

        self._param_values[name] = initial_value
        self._param_timestamps[name] = time.time()

        self.add_parameter(
            name,
            label=label,
            unit=unit,
            get_cmd=partial(self._get_state, name),
            set_cmd=partial(self._set_numeric_param, name),
            vals=Numbers(low, high),
        )

    def _register_choice_parameter(
        self,
        name: str,
        label: str,
        choices: Tuple[str, ...],
        initial_value: str,
    ) -> None:
        """
        Add a categorical independent parameter.

        Args:
            name: Parameter name.
            label: Human-readable label.
            choices: Allowed string choices.
            initial_value: Initial selected choice.
        """
        self._param_values[name] = initial_value

        self.add_parameter(
            name,
            label=label,
            get_cmd=partial(self._get_state, name),
            set_cmd=partial(self._set_choice_param, name),
            vals=Enum(*choices),
        )

    def _get_state(self, name: str) -> Any:
        """Return the stored state value for a parameter."""
        return self._param_values[name]

    def _set_numeric_param(self, name: str, value: float) -> None:
        """
        Set a numeric independent parameter.

        Sweep-rate limiting hooks are implemented here if a limit is present in
        self._param_rates. No rate limits are imposed by default.
        """
        value = float(value)
        if not np.isfinite(value):
            raise ValueError(f"Parameter {name} must be finite, got {value!r}")

        current_time = time.time()

        if name in self._param_rates:
            previous_time = self._param_timestamps.get(name)
            previous_value = self._param_values.get(name)

            if previous_time is not None and previous_value is not None:
                dt = current_time - previous_time
                if dt > 0:
                    rate = abs(value - float(previous_value)) / dt
                    max_rate = float(self._param_rates[name])
                    if rate > max_rate:
                        raise ValueError(
                            f"Sweep rate for {name} is {rate:.6g} {self.parameters[name].unit}/s, "
                            f"which exceeds the limit of {max_rate:.6g} {self.parameters[name].unit}/s"
                        )

        self._param_values[name] = value
        self._param_timestamps[name] = current_time

    def _set_choice_param(self, name: str, value: str) -> None:
        """Set a categorical independent parameter."""
        self._param_values[name] = str(value)

    def _get_trace_signal(self, trace_name: str, bias_param_name: str) -> float:
        """
        Get an interpolated trace value using the specified bias parameter.

        Args:
            trace_name: 'undoped' or 'doped'.
            bias_param_name: Name of the bias parameter to query.
        """
        bias = float(self._param_values.get(bias_param_name, 0.0))
        return self._interpolate_trace(trace_name, bias)

    def _get_selected_signal(self) -> float:
        """
        Get the spectroscopy signal for the selected condition at the common bias.
        """
        condition = str(self._param_values.get("sample_condition", "undoped"))
        bias = float(self._param_values.get("bias", 0.0))
        return self._interpolate_trace(condition, bias)

    def _get_trace_difference(self) -> float:
        """
        Return doped - undoped at the common comparison bias.
        """
        bias = float(self._param_values.get("bias", 0.0))
        undoped_val = self._interpolate_trace("undoped", bias)
        doped_val = self._interpolate_trace("doped", bias)

        if not np.isfinite(undoped_val) or not np.isfinite(doped_val):
            return float("nan")

        return float(doped_val - undoped_val)

    def _interpolate_trace(self, trace_name: str, bias: float) -> float:
        """
        Linearly interpolate a trace at a scalar bias value.

        Values outside the available bias range return NaN rather than extrapolate.
        """
        trace = self._traces.get(trace_name, self._empty_trace())
        x = trace["x"]
        y = trace["y"]

        if x.size == 0 or y.size == 0 or not np.isfinite(bias):
            return float("nan")

        if x.size == 1:
            tol = max(1e-12, 1e-9 * max(1.0, abs(float(x[0]))))
            return float(y[0]) if abs(float(bias) - float(x[0])) <= tol else float("nan")

        if bias < x[0] or bias > x[-1]:
            return float("nan")

        return float(np.interp(bias, x, y))

    def _interpolate_trace_array(self, trace_name: str, bias_values: np.ndarray) -> np.ndarray:
        """
        Vectorized linear interpolation for comparison/analysis utilities.

        Out-of-range values are filled with NaN.
        """
        trace = self._traces.get(trace_name, self._empty_trace())
        x = trace["x"]
        y = trace["y"]

        bias_values = np.asarray(bias_values, dtype=float)
        result = np.full(bias_values.shape, np.nan, dtype=float)

        if x.size == 0 or y.size == 0:
            return result

        finite_mask = np.isfinite(bias_values)

        if x.size == 1:
            tol = max(1e-12, 1e-9 * max(1.0, abs(float(x[0]))))
            match_mask = finite_mask & (np.abs(bias_values - float(x[0])) <= tol)
            result[match_mask] = float(y[0])
            return result

        inside_mask = finite_mask & (bias_values >= x[0]) & (bias_values <= x[-1])
        if np.any(inside_mask):
            result[inside_mask] = np.interp(bias_values[inside_mask], x, y)

        return result

    def _trace_length(self, trace_name: str) -> int:
        """Return the number of points in a trace."""
        trace = self._traces.get(trace_name, self._empty_trace())
        return int(trace["x"].size)

    def _trace_limits(self, trace_name: str) -> Tuple[float, float]:
        """Return the x-range for a trace, or a fallback range if unavailable."""
        trace = self._traces.get(trace_name, self._empty_trace())
        if trace["x"].size == 0:
            return -2.0, 2.0
        return float(np.nanmin(trace["x"])), float(np.nanmax(trace["x"]))

    def _comparison_bias_limits(self) -> Tuple[float, float]:
        """
        Return the preferred range for common-bias comparison.

        If both traces overlap, the overlap range is used.
        Otherwise, the union of available ranges is used.
        """
        overlap = self._overlap_range()
        if overlap is not None:
            return overlap

        limits = []
        for trace_name in ("undoped", "doped"):
            if self._trace_length(trace_name) > 0:
                limits.append(self._trace_limits(trace_name))

        if not limits:
            return -2.0, 2.0

        low = min(l[0] for l in limits)
        high = max(l[1] for l in limits)
        return low, high

    def _overlap_range(self) -> Optional[Tuple[float, float]]:
        """
        Return the common x-range shared by the undoped and doped traces.

        Returns:
            (min_overlap, max_overlap) if both traces exist and overlap,
            otherwise None.
        """
        if self._trace_length("undoped") == 0 or self._trace_length("doped") == 0:
            return None

        undoped_low, undoped_high = self._trace_limits("undoped")
        doped_low, doped_high = self._trace_limits("doped")

        low = max(undoped_low, doped_low)
        high = min(undoped_high, doped_high)

        if high < low:
            return None

        return low, high

    @staticmethod
    def _sanitize_limits(low: float, high: float) -> Tuple[float, float]:
        """
        Ensure parameter limits are finite and non-degenerate.
        """
        if not np.isfinite(low) or not np.isfinite(high):
            return -2.0, 2.0

        if high < low:
            low, high = high, low

        if np.isclose(low, high):
            center = float(low)
            return center - 1.0, center + 1.0

        return float(low), float(high)

    @staticmethod
    def _choose_default_value(low: float, high: float) -> float:
        """
        Choose a practical default value inside a parameter range.

        Preference is given to zero bias if it lies within the range.
        """
        if np.isfinite(low) and np.isfinite(high) and low <= 0.0 <= high:
            return 0.0
        return float(0.5 * (low + high))

    def compare_traces(self, points: int = 1001) -> Dict[str, Any]:
        """
        Compare the undoped and doped traces over their shared bias range.

        Returns a dictionary of simple comparison metrics. This is a helper
        analysis method and is not required for normal QCoDeS parameter access.
        """
        result: Dict[str, Any] = {
            "source_mode": self._source_mode,
            "undoped_points": self._trace_length("undoped"),
            "doped_points": self._trace_length("doped"),
            "can_discriminate_pairing_from_sheet_alone": False,
            "interpretation_note": (
                "This sheet contains only voltage-dependent traces and is not, by itself, "
                "phase-sensitive enough to distinguish simple s-wave from chiral "
                "sign-changing pairing."
            ),
        }

        overlap = self._overlap_range()
        if overlap is None:
            result["comparison_available"] = False
            result["comparison_note"] = (
                "No common bias range is available for direct trace comparison."
            )
            return result

        low, high = overlap
        result["comparison_available"] = True
        result["overlap_bias_min"] = float(low)
        result["overlap_bias_max"] = float(high)

        npts = max(2, int(points))
        bias = np.linspace(low, high, npts)
        undoped_vals = self._interpolate_trace_array("undoped", bias)
        doped_vals = self._interpolate_trace_array("doped", bias)

        valid = np.isfinite(undoped_vals) & np.isfinite(doped_vals)
        if not np.any(valid):
            result["comparison_available"] = False
            result["comparison_note"] = (
                "Overlap range exists, but interpolated values are not finite."
            )
            return result

        bias_valid = bias[valid]
        undoped_valid = undoped_vals[valid]
        doped_valid = doped_vals[valid]
        diff_valid = doped_valid - undoped_valid

        result["mean_difference"] = float(np.mean(diff_valid))
        result["rms_difference"] = float(np.sqrt(np.mean(diff_valid**2)))
        result["max_abs_difference"] = float(np.max(np.abs(diff_valid)))

        max_idx = int(np.argmax(np.abs(diff_valid)))
        result["max_abs_difference_bias"] = float(bias_valid[max_idx])
        result["undoped_at_max_abs_difference"] = float(undoped_valid[max_idx])
        result["doped_at_max_abs_difference"] = float(doped_valid[max_idx])

        if low <= 0.0 <= high:
            undoped_zero = self._interpolate_trace("undoped", 0.0)
            doped_zero = self._interpolate_trace("doped", 0.0)
            result["undoped_zero_bias"] = float(undoped_zero)
            result["doped_zero_bias"] = float(doped_zero)
            result["zero_bias_difference"] = float(doped_zero - undoped_zero)

        return result

    def scientific_context(self) -> Dict[str, Any]:
        """
        Return static contextual notes about the dataset.

        This is metadata, not a measured parameter.
        """
        return {
            "dataset_type": "voltage-dependent spectroscopy traces for undoped and doped conditions",
            "directly_visible_changes_note": (
                "Directly visible changes can include shifts in peak/dip positions, "
                "changes in spectral weight, broadening, asymmetry, or partial gap filling. "
                "Use compare_traces() for simple quantitative differences."
            ),
            "pairing_symmetry_note": (
                "This figure-source sheet alone cannot discriminate simple s-wave from "
                "chiral sign-changing pairing because it contains only two bias-dependent "
                "spectra and no phase-sensitive or complementary control dimension."
            ),
        }

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification."""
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
        Extend the default QCoDeS snapshot with data-source metadata.
        """
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["source_mode"] = self._source_mode
        snap["raw_columns"] = list(self._raw_columns)
        snap["column_mapping"] = dict(self.RAW_COLUMN_MAP)
        snap["trace_lengths"] = {
            "undoped": self._trace_length("undoped"),
            "doped": self._trace_length("doped"),
        }
        snap["has_auxiliary_numeric_column"] = bool(self._aux_column_values.size > 0)
        snap["auxiliary_numeric_points"] = int(self._aux_column_values.size)

        if self._aux_column_values.size > 0:
            snap["auxiliary_numeric_range"] = [
                float(np.min(self._aux_column_values)),
                float(np.max(self._aux_column_values)),
            ]

        overlap = self._overlap_range()
        snap["comparison_overlap_range"] = (
            [float(overlap[0]), float(overlap[1])] if overlap is not None else None
        )

        return snap

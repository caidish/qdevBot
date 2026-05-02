"""
Auto-generated QCoDeS virtual instrument for:

Contribution ID:
QDB-6XMRWUKU5

This instrument is built from a two-column CSV figure export with columns:
    - x_value
    - measured_value

Operational interpretation used here:
    - x_value -> swept magnetic-field-like control coordinate [T]
    - measured_value -> transport observable / resistance-like response [Ohm]

Because the source file is a figure-level export rather than raw acquisition output,
the trace may contain repeated x-values and branch-dependent hysteresis. To represent
that behavior in a single-valued virtual instrument, a discrete `sweep_branch`
parameter is exposed in addition to the continuous `x_value`.
"""

import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers

    try:
        from qcodes.validators import Ints
    except ImportError:
        Ints = Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


__all__ = [
    "Device_QDB_6XMRWUKU5"
]


class _LinearInterpolator1D:
    """
    Lightweight 1D linear interpolator.

    - Uses scipy.interpolate.interp1d when available.
    - Falls back to numpy.interp otherwise.
    - Sorts input x values and averages duplicate x entries.
    """

    def __init__(self, x: np.ndarray, y: np.ndarray):
        x_arr = np.asarray(x, dtype=float).reshape(-1)
        y_arr = np.asarray(y, dtype=float).reshape(-1)

        finite = np.isfinite(x_arr) & np.isfinite(y_arr)
        x_arr = x_arr[finite]
        y_arr = y_arr[finite]

        if x_arr.size == 0:
            self.x = np.array([], dtype=float)
            self.y = np.array([], dtype=float)
            self.x_min = float("nan")
            self.x_max = float("nan")
            self._constant = None
            self._interp = None
            return

        order = np.argsort(x_arr)
        x_arr = x_arr[order]
        y_arr = y_arr[order]

        if x_arr.size > 1:
            unique_x, inverse = np.unique(x_arr, return_inverse=True)
            if unique_x.size != x_arr.size:
                sums = np.zeros(unique_x.size, dtype=float)
                counts = np.zeros(unique_x.size, dtype=float)
                np.add.at(sums, inverse, y_arr)
                np.add.at(counts, inverse, 1.0)
                y_arr = sums / np.maximum(counts, 1.0)
                x_arr = unique_x

        self.x = x_arr
        self.y = y_arr
        self.x_min = float(self.x[0])
        self.x_max = float(self.x[-1])

        self._constant = None
        self._interp = None

        if self.x.size == 1:
            self._constant = float(self.y[0])
        elif HAS_SCIPY:
            self._interp = interp1d(
                self.x,
                self.y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

    def __call__(self, x_new: Any) -> Any:
        arr = np.asarray(x_new, dtype=float)
        scalar_input = arr.ndim == 0
        arr_1d = np.atleast_1d(arr)

        if self.x.size == 0:
            out = np.full(arr_1d.shape, np.nan, dtype=float)
        elif self._constant is not None:
            out = np.full(arr_1d.shape, self._constant, dtype=float)
        elif self._interp is not None:
            out = np.asarray(self._interp(arr_1d), dtype=float)
        else:
            out = np.interp(arr_1d, self.x, self.y, left=np.nan, right=np.nan)

        if scalar_input:
            return float(out.reshape(-1)[0])
        return out

    def contains(self, x_value: float) -> bool:
        if self.x.size == 0:
            return False
        x_value = float(x_value)
        return self.x_min <= x_value <= self.x_max


class Device_QDB_6XMRWUKU5(
    DummyBase
):
    """
    Virtual QCoDeS instrument for a figure-level magneto-transport trace.

    Exposed independent parameters:
        - x_value [T]
        - sweep_branch [index]

    Exposed dependent/analysis parameters:
        - measured_value [Ohm]
        - measured_value_average [Ohm]
        - branch_spread [Ohm]
        - branch_count
        - selected_branch_direction
        - x_center [T]
        - hysteresis_present
        - hysteresis_span [Ohm]
        - hysteresis_score
        - multistep_present
        - central_step_count
        - qualitative_summary
        - data_source

    Notes
    -----
    The CSV is interpreted as a reduced, plotting-ready export. Since explicit sweep
    direction labels are not present in the file, branch segmentation is inferred
    from monotonic segments in the original row order.
    """

    CONTRIBUTION_ID = (
        'QDB-6XMRWUKU5'
    )
    DEFAULT_DATA_FILE = (
        r".data\QDB-6XMRWUKU5_Fig3_a.csv"
    )
    X_COLUMN = "x_value"
    Y_COLUMN = "measured_value"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, uses the
                contribution-specific default path.
            **kwargs: Forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._data_source = "uninitialized"
        self._load_error = ""
        self._data: Optional[pd.DataFrame] = None
        self._raw_data: Optional[pd.DataFrame] = None

        self._average_curve: Dict[str, np.ndarray] = {
            "x": np.array([], dtype=float),
            "y": np.array([], dtype=float),
        }
        self._average_interpolator = _LinearInterpolator1D([], [])
        self._branch_curves: List[Dict[str, Any]] = []
        self._n_branches = 0

        self._analysis: Dict[str, Any] = {}

        self._current_values: Dict[str, Any] = {}
        self._last_set_timestamps: Dict[str, float] = {}

        self._x_min = -1.0
        self._x_max = 1.0
        self._y_min = 0.0
        self._y_max = 1.0

        self._load_data()
        self._prepare_trace_models()
        self._analyze_trace()
        self._initialize_parameter_state()
        self._setup_parameters()

    # ---------------------------------------------------------------------
    # Data loading and preparation
    # ---------------------------------------------------------------------

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the data file path.

        Windows absolute paths are preserved as given. Relative paths are resolved
        relative to the directory containing this Python file.
        """
        data_str = str(data_file)

        if re.match(r"^[A-Za-z]:[\\/]", data_str) or data_str.startswith("\\\\"):
            return Path(data_str)

        path = Path(data_str)
        if path.is_absolute():
            return path

        candidates = [Path.cwd() / path]
        if "__file__" in globals():
            candidates.append(Path(__file__).resolve().parent / path)

        for candidate in candidates:
            if candidate.exists():
                return candidate.resolve()

        return candidates[0].resolve()

    def _load_data(self) -> None:
        """Load the CSV data, or fall back to a deterministic synthetic trace."""
        try:
            df = pd.read_csv(self.data_file)
            if df.empty:
                raise ValueError("CSV file is empty.")

            normalized_cols = {str(c).strip().lower(): c for c in df.columns}
            x_col = normalized_cols.get(self.X_COLUMN.lower())
            y_col = normalized_cols.get(self.Y_COLUMN.lower())

            # Fallback: if exact names are not found, use the first two columns.
            if x_col is None or y_col is None:
                if len(df.columns) < 2:
                    raise ValueError("CSV must contain at least two columns.")
                x_col, y_col = df.columns[:2]

            selected = df[[x_col, y_col]].copy()
            selected.columns = [self.X_COLUMN, self.Y_COLUMN]
            selected[self.X_COLUMN] = pd.to_numeric(selected[self.X_COLUMN], errors="coerce")
            selected[self.Y_COLUMN] = pd.to_numeric(selected[self.Y_COLUMN], errors="coerce")
            selected = selected.replace([np.inf, -np.inf], np.nan).dropna().reset_index(drop=True)

            if len(selected) < 2:
                raise ValueError("CSV does not contain enough valid numeric rows.")

            self._raw_data = selected
            self._data = selected.copy()
            self._data_source = "csv"
            self._load_error = ""
        except Exception as exc:
            self._load_error = str(exc)
            self._raw_data = self._generate_synthetic_data()
            self._data = self._raw_data.copy()
            self._data_source = "synthetic"

    def _generate_synthetic_data(self) -> pd.DataFrame:
        """
        Generate a deterministic multistep hysteretic fallback trace.

        This keeps the instrument functional when the source CSV is unavailable.
        """
        x_up = np.linspace(-0.60, 0.60, 500)
        y_up = (
            7925.0
            + 38.0 * np.tanh((x_up + 0.22) / 0.022)
            + 52.0 * np.tanh((x_up + 0.04) / 0.018)
            + 41.0 * np.tanh((x_up - 0.12) / 0.020)
        )

        x_down = np.linspace(0.60, -0.60, 500)
        y_down = (
            7920.0
            + 40.0 * np.tanh((x_down + 0.27) / 0.024)
            + 49.0 * np.tanh((x_down - 0.01) / 0.019)
            + 43.0 * np.tanh((x_down - 0.17) / 0.021)
        )

        x_all = np.concatenate([x_up, x_down])
        y_all = np.concatenate([y_up, y_down])

        return pd.DataFrame(
            {
                self.X_COLUMN: x_all.astype(float),
                self.Y_COLUMN: y_all.astype(float),
            }
        )

    def _prepare_trace_models(self) -> None:
        """Prepare average and branch-specific interpolation models."""
        if self._raw_data is None or self._raw_data.empty:
            self._raw_data = self._generate_synthetic_data()
            self._data = self._raw_data.copy()
            self._data_source = "synthetic"

        x = self._raw_data[self.X_COLUMN].to_numpy(dtype=float)
        y = self._raw_data[self.Y_COLUMN].to_numpy(dtype=float)

        finite = np.isfinite(x) & np.isfinite(y)
        x = x[finite]
        y = y[finite]

        if x.size < 2:
            synthetic = self._generate_synthetic_data()
            x = synthetic[self.X_COLUMN].to_numpy(dtype=float)
            y = synthetic[self.Y_COLUMN].to_numpy(dtype=float)
            self._raw_data = synthetic
            self._data = synthetic.copy()
            self._data_source = "synthetic"

        self._x_min = float(np.nanmin(x))
        self._x_max = float(np.nanmax(x))
        self._y_min = float(np.nanmin(y))
        self._y_max = float(np.nanmax(y))

        if (
            not np.isfinite(self._x_min)
            or not np.isfinite(self._x_max)
            or self._x_min == self._x_max
        ):
            x0 = float(np.nanmean(x)) if x.size else 0.0
            self._x_min = x0 - 1.0
            self._x_max = x0 + 1.0

        if (
            not np.isfinite(self._y_min)
            or not np.isfinite(self._y_max)
            or self._y_min == self._y_max
        ):
            y0 = float(np.nanmean(y)) if y.size else 0.0
            self._y_min = y0 - 0.5
            self._y_max = y0 + 0.5

        avg_x, avg_y = self._make_unique_curve(x, y)
        if avg_x.size < 2:
            x0 = float(avg_x[0]) if avg_x.size else 0.0
            y0 = float(avg_y[0]) if avg_y.size else 0.0
            avg_x = np.array([x0 - 1e-6, x0 + 1e-6], dtype=float)
            avg_y = np.array([y0, y0], dtype=float)

        self._average_curve = {"x": avg_x, "y": avg_y}
        self._average_interpolator = _LinearInterpolator1D(avg_x, avg_y)

        detected_branches = self._detect_branches(x, y)
        if not detected_branches:
            detected_branches = [self._make_curve_record(avg_x, avg_y, "unknown", 0)]

        self._branch_curves = detected_branches
        self._n_branches = len(self._branch_curves)

    def _make_unique_curve(self, x: np.ndarray, y: np.ndarray) -> Any:
        """Return sorted unique x-values with duplicate x-values averaged in y."""
        interp = _LinearInterpolator1D(x, y)
        return interp.x.copy(), interp.y.copy()

    def _make_curve_record(
        self, x: np.ndarray, y: np.ndarray, direction: str, index: int
    ) -> Dict[str, Any]:
        """Build a branch record with an attached interpolator."""
        interp = _LinearInterpolator1D(x, y)
        return {
            "index": int(index),
            "direction": str(direction),
            "x": interp.x.copy(),
            "y": interp.y.copy(),
            "interp": interp,
            "x_min": float(interp.x_min) if interp.x.size else float("nan"),
            "x_max": float(interp.x_max) if interp.x.size else float("nan"),
            "point_count": int(interp.x.size),
        }

    def _detect_branches(self, x: np.ndarray, y: np.ndarray) -> List[Dict[str, Any]]:
        """
        Detect sweep branches from monotonic segments in the original row order.

        Sign changes in dx are treated as branch turnarounds. Duplicate x-values are
        tolerated and ignored for the purpose of sign detection.
        """
        x = np.asarray(x, dtype=float).reshape(-1)
        y = np.asarray(y, dtype=float).reshape(-1)

        if x.size < 4:
            return []

        x_range = float(np.nanmax(x) - np.nanmin(x))
        if not np.isfinite(x_range) or x_range <= 0:
            return []

        dx = np.diff(x)
        tol = max(1e-12 * x_range, np.finfo(float).eps * 100)

        signs = np.zeros(dx.shape, dtype=int)
        signs[dx > tol] = 1
        signs[dx < -tol] = -1

        if np.all(signs == 0):
            return []

        # Forward fill zeros
        last_sign = 0
        for i in range(signs.size):
            if signs[i] != 0:
                last_sign = signs[i]
            elif last_sign != 0:
                signs[i] = last_sign

        # Backward fill any remaining leading zeros
        last_sign = 0
        for i in range(signs.size - 1, -1, -1):
            if signs[i] != 0:
                last_sign = signs[i]
            elif last_sign != 0:
                signs[i] = last_sign

        if np.all(signs == 0):
            return []

        boundaries = [0]
        for i in range(1, signs.size):
            if signs[i] != signs[i - 1]:
                boundaries.append(i)
        boundaries.append(x.size - 1)

        raw_segments: List[Dict[str, Any]] = []
        for start, end in zip(boundaries[:-1], boundaries[1:]):
            seg_x = x[start : end + 1]
            seg_y = y[start : end + 1]

            if seg_x.size < 3:
                continue

            unique_x, unique_y = self._make_unique_curve(seg_x, seg_y)
            if unique_x.size < 2:
                continue

            seg_span = float(unique_x[-1] - unique_x[0])
            if seg_span <= tol:
                continue

            direction = "up" if seg_x[-1] >= seg_x[0] else "down"
            raw_segments.append(
                {
                    "x": unique_x,
                    "y": unique_y,
                    "direction": direction,
                    "point_count": int(unique_x.size),
                    "x_span": seg_span,
                }
            )

        if not raw_segments:
            return []

        # Reduce over-segmentation if many tiny segments appear.
        if len(raw_segments) > 4:
            min_points = max(3, int(0.05 * x.size))
            min_span = 0.05 * x_range
            filtered = [
                seg
                for seg in raw_segments
                if seg["point_count"] >= min_points and seg["x_span"] >= min_span
            ]
            if filtered:
                raw_segments = filtered

        curves = [
            self._make_curve_record(seg["x"], seg["y"], seg["direction"], idx)
            for idx, seg in enumerate(raw_segments)
        ]
        return curves

    # ---------------------------------------------------------------------
    # Trace analysis
    # ---------------------------------------------------------------------

    def _analyze_trace(self) -> None:
        """Analyze the trace for branch separation and multistep switching."""
        x_span = max(self._x_max - self._x_min, np.finfo(float).eps)
        x_center = 0.0 if self._x_min <= 0.0 <= self._x_max else 0.5 * (self._x_min + self._x_max)

        step_counts_by_branch: List[int] = []
        for curve in self._branch_curves:
            step_counts_by_branch.append(
                self._estimate_central_step_count(curve["x"], curve["y"], x_center, x_span)
            )

        if not step_counts_by_branch:
            step_counts_by_branch = [
                self._estimate_central_step_count(
                    self._average_curve["x"], self._average_curve["y"], x_center, x_span
                )
            ]

        central_step_count = int(max(step_counts_by_branch)) if step_counts_by_branch else 0
        multistep_present = 1 if central_step_count >= 2 else 0

        hysteresis_span, hysteresis_score, hysteresis_present = self._compute_hysteresis_metrics()

        self._analysis = {
            "branch_count": int(self._n_branches),
            "x_center": float(x_center),
            "step_counts_by_branch": [int(v) for v in step_counts_by_branch],
            "central_step_count": int(central_step_count),
            "multistep_present": int(multistep_present),
            "hysteresis_span": float(hysteresis_span),
            "hysteresis_score": float(hysteresis_score),
            "hysteresis_present": int(hysteresis_present),
            "qualitative_summary": self._build_qualitative_summary(
                central_step_count=central_step_count,
                hysteresis_present=hysteresis_present,
            ),
        }

    def _moving_average(self, y: np.ndarray, window: int) -> np.ndarray:
        """Simple edge-padded moving average."""
        y = np.asarray(y, dtype=float)
        if y.size == 0:
            return y

        window = max(1, int(window))
        if window % 2 == 0:
            window += 1

        if y.size < 3 or window <= 1:
            return y.copy()

        if window > y.size:
            window = y.size if y.size % 2 == 1 else y.size - 1

        if window <= 1:
            return y.copy()

        kernel = np.ones(window, dtype=float) / float(window)
        pad = window // 2
        padded = np.pad(y, pad_width=pad, mode="edge")
        return np.convolve(padded, kernel, mode="valid")

    def _count_true_regions(self, mask: np.ndarray, min_run: int = 1) -> int:
        """Count contiguous True regions of at least `min_run` samples."""
        mask = np.asarray(mask, dtype=bool)
        min_run = max(1, int(min_run))

        count = 0
        run = 0
        for flag in mask:
            if flag:
                run += 1
            else:
                if run >= min_run:
                    count += 1
                run = 0

        if run >= min_run:
            count += 1

        return int(count)

    def _estimate_central_step_count(
        self, x: np.ndarray, y: np.ndarray, x_center: float, x_span_global: float
    ) -> int:
        """
        Estimate how many significant switching steps appear near the central x region.

        The estimate is based on thresholded peaks in |dy/dx| after light smoothing.
        """
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)

        if x.size < 5 or y.size < 5:
            return 0

        smooth_window = max(3, x.size // 25)
        smooth_y = self._moving_average(y, smooth_window)

        try:
            dydx = np.gradient(smooth_y, x)
        except Exception:
            return 0

        if not np.any(np.isfinite(dydx)):
            return 0

        half_width = 0.20 * x_span_global
        center_mask = np.abs(x - x_center) <= half_width

        if np.count_nonzero(center_mask) < 5:
            center_mask = np.abs(x - x_center) <= 0.35 * x_span_global

        if np.count_nonzero(center_mask) < 3:
            center_mask = np.ones_like(x, dtype=bool)

        abs_dydx = np.abs(dydx)
        central_abs = abs_dydx[center_mask]

        if central_abs.size == 0 or not np.any(np.isfinite(central_abs)):
            return 0

        baseline = float(np.nanmedian(abs_dydx))
        mad = float(np.nanmedian(np.abs(abs_dydx - baseline)))
        peak = float(np.nanmax(central_abs))

        if not np.isfinite(peak) or peak <= 0:
            return 0

        threshold = max(baseline + 3.0 * mad, 0.30 * peak)
        high = np.isfinite(central_abs) & (central_abs >= threshold)

        min_run = max(1, int(np.ceil(high.size / 30.0)))
        return int(self._count_true_regions(high, min_run=min_run))

    def _compute_hysteresis_metrics(self) -> Any:
        """
        Compute hysteresis metrics from branch-to-branch spread on a common x grid.

        Returns:
            hysteresis_span [Ohm], hysteresis_score [dimensionless], hysteresis_present [0/1]
        """
        if len(self._branch_curves) < 2:
            return 0.0, 0.0, 0

        grid = np.linspace(self._x_min, self._x_max, 401, dtype=float)
        branch_values = []
        for curve in self._branch_curves:
            vals = np.asarray(curve["interp"](grid), dtype=float)
            branch_values.append(vals)

        if not branch_values:
            return 0.0, 0.0, 0

        mat = np.vstack(branch_values)
        finite_count = np.sum(np.isfinite(mat), axis=0)
        valid = finite_count >= 2

        if not np.any(valid):
            return 0.0, 0.0, 0

        valid_mat = mat[:, valid]
        spread = np.nanmax(valid_mat, axis=0) - np.nanmin(valid_mat, axis=0)

        if spread.size == 0 or not np.any(np.isfinite(spread)):
            return 0.0, 0.0, 0

        hysteresis_span = float(np.nanmax(spread))
        y_span = max(self._y_max - self._y_min, np.finfo(float).eps)
        hysteresis_score = float(np.nanmean(spread) / y_span)
        hysteresis_present = (
            1 if (hysteresis_score >= 0.03 or hysteresis_span >= 0.05 * y_span) else 0
        )

        return hysteresis_span, hysteresis_score, hysteresis_present

    def _build_qualitative_summary(self, central_step_count: int, hysteresis_present: int) -> str:
        """Build a short human-readable summary of the trace features."""
        if central_step_count >= 2:
            step_text = (
                f"multistep switching near the central x region "
                f"(estimated {central_step_count} distinct steps)"
            )
        elif central_step_count == 1:
            step_text = "a single pronounced switching step near the central x region"
        else:
            step_text = "no sharply resolved central switching step"

        if hysteresis_present:
            hyst_text = "clear branch-dependent hysteresis"
        elif self._n_branches >= 2:
            hyst_text = "weak or unresolved branch separation"
        else:
            hyst_text = "no separately resolved hysteresis branches"

        return f"The trace shows {step_text} with {hyst_text}."

    # ---------------------------------------------------------------------
    # Parameter state and setup
    # ---------------------------------------------------------------------

    def _initialize_parameter_state(self) -> None:
        """Initialize cached values for controllable parameters."""
        x_center = float(self._analysis.get("x_center", 0.5 * (self._x_min + self._x_max)))
        if not np.isfinite(x_center):
            x_center = 0.5 * (self._x_min + self._x_max)

        x_initial = float(np.clip(x_center, self._x_min, self._x_max))
        now = time.time()

        self._current_values["x_value"] = x_initial
        self._current_values["sweep_branch"] = 0

        self._last_set_timestamps["x_value"] = now
        self._last_set_timestamps["sweep_branch"] = now

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "x_value",
            label="Swept coordinate",
            unit="T",
            get_cmd=self._get_x_value,
            set_cmd=self._set_x_value,
            vals=Numbers(self._x_min, self._x_max),
        )

        self.add_parameter(
            "sweep_branch",
            label="Sweep branch index",
            unit="",
            get_cmd=self._get_sweep_branch,
            set_cmd=self._set_sweep_branch,
            vals=Numbers(0, max(1, self._n_branches - 1)),
        )

        self.add_parameter(
            "measured_value",
            label="Transport observable",
            unit="Ohm",
            get_cmd=self._get_measured_value,
        )

        self.add_parameter(
            "measured_value_average",
            label="Branch-averaged transport observable",
            unit="Ohm",
            get_cmd=self._get_measured_value_average,
        )

        self.add_parameter(
            "branch_spread",
            label="Branch spread at current x",
            unit="Ohm",
            get_cmd=self._get_branch_spread,
        )

        self.add_parameter(
            "branch_count",
            label="Resolved branch count",
            unit="",
            get_cmd=self._get_branch_count,
        )

        self.add_parameter(
            "selected_branch_direction",
            label="Selected branch direction",
            unit="",
            get_cmd=self._get_selected_branch_direction,
        )

        self.add_parameter(
            "x_center",
            label="Central x region center",
            unit="T",
            get_cmd=self._get_x_center,
        )

        self.add_parameter(
            "hysteresis_present",
            label="Hysteresis detected",
            unit="",
            get_cmd=self._get_hysteresis_present,
        )

        self.add_parameter(
            "hysteresis_span",
            label="Maximum hysteresis span",
            unit="Ohm",
            get_cmd=self._get_hysteresis_span,
        )

        self.add_parameter(
            "hysteresis_score",
            label="Normalized hysteresis score",
            unit="",
            get_cmd=self._get_hysteresis_score,
        )

        self.add_parameter(
            "multistep_present",
            label="Multistep switching detected",
            unit="",
            get_cmd=self._get_multistep_present,
        )

        self.add_parameter(
            "central_step_count",
            label="Estimated central step count",
            unit="",
            get_cmd=self._get_central_step_count,
        )

        self.add_parameter(
            "qualitative_summary",
            label="Qualitative trace summary",
            unit="",
            get_cmd=self._get_qualitative_summary,
        )

        self.add_parameter(
            "data_source",
            label="Loaded data source",
            unit="",
            get_cmd=self._get_data_source,
        )

    # ---------------------------------------------------------------------
    # Internal helpers for parameter values
    # ---------------------------------------------------------------------

    def _evaluate_interpolator(self, interpolator: _LinearInterpolator1D, x_value: float) -> float:
        """Evaluate an interpolator at a scalar x and return a Python float or NaN."""
        val = interpolator(float(x_value))
        arr = np.asarray(val, dtype=float).reshape(-1)
        if arr.size == 0:
            return float("nan")
        out = float(arr[0])
        return out if np.isfinite(out) else float("nan")

    def _get_selected_branch_index_internal(self) -> int:
        """Return the currently selected branch index, clipped to valid range."""
        if self._n_branches <= 0:
            return 0
        idx = int(self._current_values.get("sweep_branch", 0))
        return max(0, min(idx, self._n_branches - 1))

    def _get_selected_branch_curve(self) -> Dict[str, Any]:
        """Return the selected branch curve record."""
        if not self._branch_curves:
            return self._make_curve_record(
                self._average_curve["x"], self._average_curve["y"], "unknown", 0
            )
        return self._branch_curves[self._get_selected_branch_index_internal()]

    def _get_all_branch_values_at_x(self, x_value: float) -> List[float]:
        """Evaluate all branches at the given x and return finite values only."""
        values: List[float] = []
        for curve in self._branch_curves:
            val = self._evaluate_interpolator(curve["interp"], x_value)
            if np.isfinite(val):
                values.append(float(val))
        return values

    # ---------------------------------------------------------------------
    # Independent parameter getters/setters
    # ---------------------------------------------------------------------

    def _get_x_value(self) -> float:
        """Get the current x_value setpoint."""
        return float(self._current_values["x_value"])

    def _set_x_value(self, value: float) -> None:
        """Set x_value."""
        value = float(value)
        if not np.isfinite(value):
            raise ValueError("x_value must be finite.")
        self._current_values["x_value"] = value
        self._last_set_timestamps["x_value"] = time.time()

    def _get_sweep_branch(self) -> int:
        """Get the selected sweep branch index."""
        return int(self._current_values["sweep_branch"])

    def _set_sweep_branch(self, value: int) -> None:
        """Set the selected sweep branch index."""
        if self._n_branches <= 0:
            self._current_values["sweep_branch"] = 0
            self._last_set_timestamps["sweep_branch"] = time.time()
            return

        branch_idx = int(value)
        if branch_idx < 0 or branch_idx > (self._n_branches - 1):
            raise ValueError(
                f"sweep_branch must be between 0 and {self._n_branches - 1}, got {branch_idx}."
            )

        self._current_values["sweep_branch"] = branch_idx
        self._last_set_timestamps["sweep_branch"] = time.time()

    # ---------------------------------------------------------------------
    # Dependent parameter getters
    # ---------------------------------------------------------------------

    def _get_measured_value(self) -> float:
        """Get the branch-resolved measured value at the current x_value."""
        x_value = self._get_x_value()
        curve = self._get_selected_branch_curve()
        val = self._evaluate_interpolator(curve["interp"], x_value)

        if np.isfinite(val):
            return float(val)

        # Fallback to branch-averaged value if current branch is not defined at x_value.
        return float(self._get_measured_value_average())

    def _get_measured_value_average(self) -> float:
        """Get the average of all branch values available at the current x_value."""
        x_value = self._get_x_value()
        vals = self._get_all_branch_values_at_x(x_value)
        if vals:
            return float(np.mean(vals))

        val = self._evaluate_interpolator(self._average_interpolator, x_value)
        if np.isfinite(val):
            return float(val)

        # Final fallback: nearest point on the average curve.
        if self._average_curve["x"].size == 0:
            return float("nan")

        idx = int(np.argmin(np.abs(self._average_curve["x"] - x_value)))
        return float(self._average_curve["y"][idx])

    def _get_branch_spread(self) -> float:
        """Get the branch-to-branch spread at the current x_value."""
        vals = self._get_all_branch_values_at_x(self._get_x_value())
        if len(vals) < 2:
            return 0.0
        return float(np.max(vals) - np.min(vals))

    def _get_branch_count(self) -> int:
        """Get the number of resolved branches."""
        return int(self._analysis.get("branch_count", self._n_branches))

    def _get_selected_branch_direction(self) -> str:
        """Get the direction label of the selected branch."""
        curve = self._get_selected_branch_curve()
        return str(curve.get("direction", "unknown"))

    def _get_x_center(self) -> float:
        """Get the center of the analyzed central x region."""
        return float(self._analysis.get("x_center", 0.5 * (self._x_min + self._x_max)))

    def _get_hysteresis_present(self) -> int:
        """Return 1 if hysteresis is detected, else 0."""
        return int(self._analysis.get("hysteresis_present", 0))

    def _get_hysteresis_span(self) -> float:
        """Get the maximum branch separation across x."""
        return float(self._analysis.get("hysteresis_span", 0.0))

    def _get_hysteresis_score(self) -> float:
        """Get the normalized hysteresis score."""
        return float(self._analysis.get("hysteresis_score", 0.0))

    def _get_multistep_present(self) -> int:
        """Return 1 if multistep switching is detected near the center, else 0."""
        return int(self._analysis.get("multistep_present", 0))

    def _get_central_step_count(self) -> int:
        """Get the estimated number of central switching steps."""
        return int(self._analysis.get("central_step_count", 0))

    def _get_qualitative_summary(self) -> str:
        """Get a human-readable qualitative description of the trace."""
        return str(self._analysis.get("qualitative_summary", ""))

    def _get_data_source(self) -> str:
        """Get the current data source type."""
        return str(self._data_source)

    # ---------------------------------------------------------------------
    # Standard QCoDeS helpers
    # ---------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return identification information."""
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
        """Extend the standard QCoDeS snapshot with data and analysis metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_source"] = self._data_source
        snap["load_error"] = self._load_error
        snap["has_data"] = self._data is not None
        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
            snap["data_columns"] = list(self._data.columns)
        snap["branch_metadata"] = [
            {
                "index": int(curve["index"]),
                "direction": str(curve["direction"]),
                "x_min": float(curve["x_min"]),
                "x_max": float(curve["x_max"]),
                "point_count": int(curve["point_count"]),
            }
            for curve in self._branch_curves
        ]
        snap["analysis"] = dict(self._analysis)
        return snap

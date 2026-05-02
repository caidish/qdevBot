"""
Auto-generated QCoDeS virtual instrument for
QDB-RT4DFPI8O.

This instrument represents a derived figure-source dataset associated with the
"Figure 2c (2-Quantum Peak)" export. The CSV is treated as processed spectral
data rather than a raw hardware-acquisition file. Directly available information
is limited to tabulated axis coordinates and signal values that can be parsed
from the export itself.
"""

from __future__ import annotations

import re
import time
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional, Sequence

import numpy as np
import pandas as pd

try:
    from qcodes.validators import Numbers
    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        from qcodes.instrument import Instrument as DummyBase
except Exception as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import RegularGridInterpolator, interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_RT4DFPI8O(DummyBase):
    """
    Virtual instrument for the Figure 2c "2-Quantum Peak" supplementary export.

    The CSV appears to contain processed spectral data rather than raw control
    channels. This class attempts to parse common figure-source layouts:

    1. 1D paired-row layout:
       - one numeric row for the delay-frequency axis
       - one numeric row for the corresponding 2-quantum peak signal

    2. 2D matrix layout:
       - one numeric row for the delay-frequency axis
       - multiple subsequent rows containing a second spectral axis plus signal map

    3. Tidy numeric table fallback:
       - first two or three numeric columns interpreted as x/(y)/signal

    The second axis is intentionally named "signal_frequency_axis" because the
    provided CSV preview explicitly labels only the delay-frequency axis.
    """

    DEFAULT_DATA_FILE = r".data\QDB-RT4DFPI8O_2-Quantum.csv"
    CONTRIBUTION_ID = "QDB-RT4DFPI8O"
    DATASET_TITLE = "Figure 2c (2-Quantum Peak)"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional override for the CSV file path.
            **kwargs: Additional keyword arguments passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._raw_data: Optional[pd.DataFrame] = None
        self._load_error: str = ""
        self._parsed_layout: str = "none"
        self._dimension: int = 0
        self._interp_mode: str = "none"

        self._x_axis = np.array([], dtype=float)
        self._y_axis = np.array([], dtype=float)
        self._signal_1d = np.array([], dtype=float)
        self._signal_2d = np.empty((0, 0), dtype=float)

        self._interpolator = None
        self._data_shape = tuple()

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        self._signal_min = float("nan")
        self._signal_max = float("nan")
        self._peak_delay_frequency = float("nan")
        self._peak_signal_frequency = float("nan")

        self._direct_information_available = (
            "This export directly provides only derived figure-source tabular data for the "
            "Figure 2c 2-Quantum Peak panel: axis coordinates that can be parsed from the sheet "
            "and associated processed signal values. Raw time-domain scans, pulse-delay control "
            "traces, calibration steps, averaging metadata, detector settings, and full setup "
            "metadata are not directly present in the visible CSV structure."
        )
        self._defensible_analysis_scope = (
            "Defensible analysis from this file alone is limited to descriptive operations on the "
            "exported spectral coordinates and signal values, such as interpolation, extrema, "
            "axis ranges, and map/trace retrieval. More detailed physical interpretation or claims "
            "about the full experimental apparatus should be treated as uncertain unless supported "
            "by information outside this CSV."
        )

        self._load_data()
        self._parse_dataset()
        self._setup_interpolation()
        self._update_summary_stats()
        self._initialize_setpoint_state()
        self._setup_parameters()

    @staticmethod
    def _resolve_data_file(data_file: str) -> Path:
        """
        Resolve the data path, including Windows-style absolute paths.

        Args:
            data_file: Input path string.

        Returns:
            Resolved Path object.
        """
        path_text = str(data_file)
        if re.match(r"^[A-Za-z]:[\\/]", path_text) or path_text.startswith("\\\\"):
            return Path(str(PureWindowsPath(path_text)))
        return Path(path_text).expanduser().resolve()

    def _load_data(self) -> None:
        """Load the CSV file into a pandas DataFrame."""
        self._raw_data = None
        self._load_error = ""

        if not self.data_file.exists():
            self._load_error = f"File not found: {self.data_file}"
            return

        try:
            self._raw_data = pd.read_csv(self.data_file)
        except Exception as exc:
            self._load_error = f"Failed to load CSV: {exc}"
            self._raw_data = None

    @staticmethod
    def _row_text(row: pd.Series) -> str:
        """Return a lower-case concatenated string representation of a row."""
        parts = []
        for value in row.tolist():
            if pd.isna(value):
                continue
            text = str(value).strip().lower()
            if text and text != "nan":
                parts.append(text)
        return " ".join(parts)

    @staticmethod
    def _sanitize_1d_data(x: np.ndarray, y: np.ndarray) -> Optional[Dict[str, np.ndarray]]:
        """
        Clean, sort, and deduplicate 1D data.

        Args:
            x: Independent variable array.
            y: Dependent variable array.

        Returns:
            Dictionary with cleaned arrays, or None if insufficient data.
        """
        x = np.asarray(x, dtype=float).ravel()
        y = np.asarray(y, dtype=float).ravel()

        mask = np.isfinite(x) & np.isfinite(y)
        if np.count_nonzero(mask) < 2:
            return None

        x = x[mask]
        y = y[mask]

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        df = pd.DataFrame({"x": x, "y": y})
        df = df.groupby("x", as_index=False)["y"].mean()

        x_clean = df["x"].to_numpy(dtype=float)
        y_clean = df["y"].to_numpy(dtype=float)

        if x_clean.size < 2:
            return None

        return {"x": x_clean, "y": y_clean}

    @staticmethod
    def _sanitize_2d_data(
        x: np.ndarray, y: np.ndarray, z: np.ndarray
    ) -> Optional[Dict[str, np.ndarray]]:
        """
        Clean, sort, and deduplicate 2D gridded data.

        Args:
            x: X-axis values.
            y: Y-axis values.
            z: 2D signal array with shape (len(y), len(x)).

        Returns:
            Dictionary with cleaned arrays, or None if insufficient data.
        """
        x = np.asarray(x, dtype=float).ravel()
        y = np.asarray(y, dtype=float).ravel()
        z = np.asarray(z, dtype=float)

        if z.ndim != 2:
            return None
        if z.shape != (y.size, x.size):
            return None
        if x.size < 2 or y.size < 2:
            return None

        valid_rows = np.isfinite(z).any(axis=1)
        valid_cols = np.isfinite(z).any(axis=0)

        if np.count_nonzero(valid_rows) < 2 or np.count_nonzero(valid_cols) < 2:
            return None

        y = y[valid_rows]
        x = x[valid_cols]
        z = z[np.ix_(valid_rows, valid_cols)]

        row_order = np.argsort(y)
        col_order = np.argsort(x)

        y = y[row_order]
        x = x[col_order]
        z = z[np.ix_(row_order, col_order)]

        z_df = pd.DataFrame(z, index=y, columns=x)
        z_df = z_df.groupby(level=0).mean()
        z_df = z_df.T.groupby(level=0).mean().T
        z_df = z_df.sort_index().sort_index(axis=1)

        x_clean = z_df.columns.to_numpy(dtype=float)
        y_clean = z_df.index.to_numpy(dtype=float)
        z_clean = z_df.to_numpy(dtype=float)

        if x_clean.size < 2 or y_clean.size < 2:
            return None

        return {"x": x_clean, "y": y_clean, "z": z_clean}

    def _parse_row_vector_dataset(self, raw: pd.DataFrame) -> Optional[Dict[str, Any]]:
        """
        Parse a likely 1D figure-source layout made from labeled rows.

        Typical pattern:
            [label row: Delay Frequency Axis]
            [numeric row: x points]
            [label row: signal/peak]
            [numeric row: y points]
        """
        num = raw.apply(pd.to_numeric, errors="coerce")
        numeric_rows = [idx for idx in range(len(raw)) if int(num.iloc[idx].notna().sum()) >= 3]
        if not numeric_rows:
            return None

        delay_keywords = ("delay frequency axis", "delay frequency", "delay axis")
        signal_keywords = ("2-quantum", "peak", "signal", "intensity", "amplitude", "response", "spectrum")

        x_idx: Optional[int] = None
        for idx in range(len(raw)):
            text = self._row_text(raw.iloc[idx])
            if any(keyword in text for keyword in delay_keywords):
                if int(num.iloc[idx].notna().sum()) >= 3:
                    x_idx = idx
                else:
                    later = [j for j in numeric_rows if j > idx]
                    x_idx = later[0] if later else None
                break

        if x_idx is None:
            if len(numeric_rows) == 2:
                x_idx = numeric_rows[0]
            else:
                return None

        y_idx: Optional[int] = None
        for idx in range(x_idx + 1, len(raw)):
            text = self._row_text(raw.iloc[idx])
            if "axis" in text and "peak" not in text and "signal" not in text:
                continue
            if any(keyword in text for keyword in signal_keywords):
                if int(num.iloc[idx].notna().sum()) >= 3:
                    y_idx = idx
                else:
                    later = [j for j in numeric_rows if j > idx]
                    y_idx = later[0] if later else None
                break

        if y_idx is None:
            later_numeric = [j for j in numeric_rows if j > x_idx]
            if len(numeric_rows) == 2 and later_numeric:
                y_idx = later_numeric[0]
            elif len(later_numeric) == 1:
                y_idx = later_numeric[0]
            else:
                return None

        x_row = num.iloc[x_idx].to_numpy(dtype=float)
        y_row = num.iloc[y_idx].to_numpy(dtype=float)

        shared_mask = np.isfinite(x_row) & np.isfinite(y_row)
        if np.count_nonzero(shared_mask) >= 3:
            x_vals = x_row[shared_mask]
            y_vals = y_row[shared_mask]
        else:
            x_vals = x_row[np.isfinite(x_row)]
            y_vals = y_row[np.isfinite(y_row)]
            n = min(x_vals.size, y_vals.size)
            if n < 3:
                return None
            x_vals = x_vals[:n]
            y_vals = y_vals[:n]

        cleaned = self._sanitize_1d_data(x_vals, y_vals)
        if cleaned is None:
            return None

        return {
            "dimension": 1,
            "layout": "row_vector_1d",
            "x": cleaned["x"],
            "signal": cleaned["y"],
        }

    def _parse_matrix_dataset(self, raw: pd.DataFrame) -> Optional[Dict[str, Any]]:
        """
        Parse a likely 2D matrix layout.

        Expected broad pattern:
            [label row: Delay Frequency Axis]
            [numeric row: x points]
            [optional label row for second axis]
            [rows: y value + z values...]
        """
        num = raw.apply(pd.to_numeric, errors="coerce")

        candidate_x_rows = []
        delay_label_idx: Optional[int] = None
        for idx in range(len(raw)):
            text = self._row_text(raw.iloc[idx])
            if "delay frequency axis" in text or "delay frequency" in text:
                delay_label_idx = idx
                break

        if delay_label_idx is not None:
            for idx in range(delay_label_idx, len(raw)):
                if int(num.iloc[idx].notna().sum()) >= 4:
                    candidate_x_rows.append(idx)
                    break

        for idx in range(len(raw)):
            if int(num.iloc[idx].notna().sum()) >= 4 and idx not in candidate_x_rows:
                candidate_x_rows.append(idx)

        best_candidate: Optional[Dict[str, Any]] = None
        best_score = -1

        for x_row_idx in candidate_x_rows[:5]:
            x_row = num.iloc[x_row_idx].to_numpy(dtype=float)
            finite_cols = np.where(np.isfinite(x_row))[0]
            if finite_cols.size < 4:
                continue

            x_col_variants = [finite_cols.tolist()]
            if finite_cols[0] == 0 and finite_cols.size >= 4:
                x_col_variants.append(finite_cols[1:].tolist())

            for x_cols in x_col_variants:
                if len(x_cols) < 3:
                    continue

                x_vals = num.iloc[x_row_idx, x_cols].to_numpy(dtype=float)
                y_vals = []
                z_rows = []

                for ridx in range(x_row_idx + 1, len(raw)):
                    row_text = self._row_text(raw.iloc[ridx])
                    row_numeric = num.iloc[ridx].to_numpy(dtype=float)
                    numeric_count = int(np.isfinite(row_numeric).sum())

                    if numeric_count < 2:
                        continue
                    if "axis" in row_text and numeric_count <= 2:
                        continue

                    y_val = np.nan
                    outside_cols = [c for c in range(len(row_numeric)) if c not in x_cols]
                    for c in outside_cols:
                        if np.isfinite(row_numeric[c]):
                            y_val = row_numeric[c]
                            break

                    z = row_numeric[x_cols]
                    finite_signal_count = int(np.isfinite(z).sum())

                    if np.isfinite(y_val) and finite_signal_count >= max(3, int(0.5 * len(x_cols))):
                        y_vals.append(float(y_val))
                        z_rows.append(z.astype(float))

                if len(y_vals) < 2:
                    continue

                z_matrix = np.vstack(z_rows)
                cleaned = self._sanitize_2d_data(
                    x=np.asarray(x_vals, dtype=float),
                    y=np.asarray(y_vals, dtype=float),
                    z=z_matrix,
                )
                if cleaned is None:
                    continue

                score = cleaned["z"].shape[0] * cleaned["z"].shape[1]
                if score > best_score:
                    best_score = score
                    best_candidate = {
                        "dimension": 2,
                        "layout": "matrix_2d",
                        "x": cleaned["x"],
                        "y": cleaned["y"],
                        "signal": cleaned["z"],
                    }

        return best_candidate

    def _parse_tidy_dataset(self, raw: pd.DataFrame) -> Optional[Dict[str, Any]]:
        """
        Parse a fallback tidy numeric layout.

        - Two active numeric columns -> 1D x/y data
        - Three active numeric columns -> 2D scattered/grid-like x/y/z data
        """
        num = raw.apply(pd.to_numeric, errors="coerce")
        active_cols = [col for col in num.columns if int(num[col].notna().sum()) >= 3]

        if len(active_cols) < 2:
            return None

        if len(active_cols) == 2:
            x = num[active_cols[0]].to_numpy(dtype=float)
            y = num[active_cols[1]].to_numpy(dtype=float)
            cleaned = self._sanitize_1d_data(x, y)
            if cleaned is None:
                return None
            return {
                "dimension": 1,
                "layout": "tidy_1d",
                "x": cleaned["x"],
                "signal": cleaned["y"],
            }

        x = num[active_cols[0]].to_numpy(dtype=float)
        y = num[active_cols[1]].to_numpy(dtype=float)
        z = num[active_cols[2]].to_numpy(dtype=float)

        finite = np.isfinite(x) & np.isfinite(y) & np.isfinite(z)
        if np.count_nonzero(finite) >= 4:
            df = pd.DataFrame(
                {
                    "x": x[finite],
                    "y": y[finite],
                    "z": z[finite],
                }
            )
            pivot = df.pivot_table(index="y", columns="x", values="z", aggfunc="mean")
            if pivot.shape[0] >= 2 and pivot.shape[1] >= 2:
                cleaned = self._sanitize_2d_data(
                    x=pivot.columns.to_numpy(dtype=float),
                    y=pivot.index.to_numpy(dtype=float),
                    z=pivot.to_numpy(dtype=float),
                )
                if cleaned is not None:
                    return {
                        "dimension": 2,
                        "layout": "tidy_2d_grid",
                        "x": cleaned["x"],
                        "y": cleaned["y"],
                        "signal": cleaned["z"],
                    }

        return None

    def _parse_dataset(self) -> None:
        """Parse the loaded CSV into 1D or 2D spectral data structures."""
        self._dimension = 0
        self._parsed_layout = "none"
        self._x_axis = np.array([], dtype=float)
        self._y_axis = np.array([], dtype=float)
        self._signal_1d = np.array([], dtype=float)
        self._signal_2d = np.empty((0, 0), dtype=float)
        self._data_shape = tuple()

        if self._raw_data is None:
            return

        parsed = self._parse_row_vector_dataset(self._raw_data)
        if parsed is None:
            parsed = self._parse_matrix_dataset(self._raw_data)
        if parsed is None:
            parsed = self._parse_tidy_dataset(self._raw_data)

        if parsed is None:
            self._parsed_layout = "unparsed"
            return

        self._dimension = int(parsed["dimension"])
        self._parsed_layout = str(parsed["layout"])

        if self._dimension == 1:
            self._x_axis = np.asarray(parsed["x"], dtype=float)
            self._signal_1d = np.asarray(parsed["signal"], dtype=float)
            self._data_shape = self._signal_1d.shape
        elif self._dimension == 2:
            self._x_axis = np.asarray(parsed["x"], dtype=float)
            self._y_axis = np.asarray(parsed["y"], dtype=float)
            self._signal_2d = np.asarray(parsed["signal"], dtype=float)
            self._data_shape = self._signal_2d.shape

    def _setup_interpolation(self) -> None:
        """Create interpolation objects for parsed data."""
        self._interpolator = None
        self._interp_mode = "none"

        if self._dimension == 1 and self._x_axis.size >= 2 and self._signal_1d.size >= 2:
            finite = np.isfinite(self._x_axis) & np.isfinite(self._signal_1d)
            x = self._x_axis[finite]
            y = self._signal_1d[finite]

            if x.size < 2:
                return

            if HAS_SCIPY:
                self._interpolator = interp1d(
                    x,
                    y,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
                self._interp_mode = "1d_linear_scipy"
            else:
                self._interp_mode = "1d_linear_numpy"

        elif self._dimension == 2 and self._signal_2d.size > 0:
            if self._x_axis.size < 2 or self._y_axis.size < 2:
                return

            if HAS_SCIPY:
                self._interpolator = RegularGridInterpolator(
                    (self._y_axis, self._x_axis),
                    self._signal_2d,
                    method="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                )
                self._interp_mode = "2d_regular_grid_scipy"
            else:
                self._interp_mode = "2d_bilinear_fallback"

    def _update_summary_stats(self) -> None:
        """Compute simple descriptive statistics supported by the parsed data."""
        self._signal_min = float("nan")
        self._signal_max = float("nan")
        self._peak_delay_frequency = float("nan")
        self._peak_signal_frequency = float("nan")

        if self._dimension == 1 and self._signal_1d.size > 0:
            finite = np.isfinite(self._signal_1d)
            if np.any(finite):
                self._signal_min = float(np.nanmin(self._signal_1d))
                self._signal_max = float(np.nanmax(self._signal_1d))
                idx = int(np.nanargmax(self._signal_1d))
                self._peak_delay_frequency = float(self._x_axis[idx])

        elif self._dimension == 2 and self._signal_2d.size > 0:
            finite = np.isfinite(self._signal_2d)
            if np.any(finite):
                self._signal_min = float(np.nanmin(self._signal_2d))
                self._signal_max = float(np.nanmax(self._signal_2d))
                flat_idx = int(np.nanargmax(self._signal_2d))
                iy, ix = np.unravel_index(flat_idx, self._signal_2d.shape)
                self._peak_delay_frequency = float(self._x_axis[ix])
                self._peak_signal_frequency = float(self._y_axis[iy])

    def _initialize_setpoint_state(self) -> None:
        """Initialize internal state for controllable setpoint parameters."""
        x0 = float(self._x_axis[len(self._x_axis) // 2]) if self._x_axis.size else 0.0
        if self._dimension == 2 and self._y_axis.size:
            y0 = float(self._y_axis[len(self._y_axis) // 2])
        else:
            y0 = 0.0

        now = time.time()
        self._param_values["delay_frequency_axis"] = x0
        self._param_values["signal_frequency_axis"] = y0
        self._param_timestamps["delay_frequency_axis"] = now
        self._param_timestamps["signal_frequency_axis"] = now

    def _get_numeric_bounds(self, axis_name: str) -> tuple[float, float]:
        """Return validator bounds for a named axis parameter."""
        if axis_name == "x" and self._x_axis.size:
            return float(np.nanmin(self._x_axis)), float(np.nanmax(self._x_axis))
        if axis_name == "y" and self._y_axis.size:
            return float(np.nanmin(self._y_axis)), float(np.nanmax(self._y_axis))
        return -1e6, 1e6

    def _get_param_value(self, name: str) -> float:
        """Return the current stored value of an independent parameter."""
        return float(self._param_values.get(name, 0.0))

    def _set_param_value(self, name: str, value: float) -> None:
        """
        Set an independent parameter value, optionally enforcing a sweep-rate limit.

        Notes:
            QCoDeS Parameter does not support max_rate directly, so any rate limiting
            must be implemented here.
        """
        value = float(value)
        now = time.time()

        if name in self._param_rates:
            previous_value = float(self._param_values.get(name, value))
            previous_time = float(self._param_timestamps.get(name, now))
            dt = now - previous_time
            if dt > 0:
                rate = abs(value - previous_value) / dt
                limit = float(self._param_rates[name])
                if rate > limit:
                    raise ValueError(
                        f"Sweep rate for {name} is {rate:.6g} per second, "
                        f"which exceeds the limit of {limit:.6g} per second."
                    )

        self._param_values[name] = value
        self._param_timestamps[name] = now

    def _synthetic_signal(self, x: float, y: float = 0.0) -> float:
        """
        Deterministic fallback signal used when no parsed data are available.
        """
        if self._dimension == 2:
            return float(
                np.exp(-0.5 * ((x - 4.0) / 0.35) ** 2 - 0.5 * ((y - 4.0) / 0.35) ** 2)
            )
        return float(np.exp(-0.5 * ((x - 4.0) / 0.35) ** 2))

    def _interpolate_2d_fallback(self, xq: float, yq: float) -> float:
        """
        Bilinear interpolation fallback for 2D regular-grid data when SciPy is absent.
        """
        x = self._x_axis
        y = self._y_axis
        z = self._signal_2d

        if x.size < 2 or y.size < 2 or z.size == 0:
            return float("nan")
        if xq < x[0] or xq > x[-1] or yq < y[0] or yq > y[-1]:
            return float("nan")

        ix_hi = int(np.searchsorted(x, xq, side="right"))
        iy_hi = int(np.searchsorted(y, yq, side="right"))

        ix0 = max(ix_hi - 1, 0)
        ix1 = min(ix_hi, x.size - 1)
        iy0 = max(iy_hi - 1, 0)
        iy1 = min(iy_hi, y.size - 1)

        if ix0 == ix1 and iy0 == iy1:
            val = z[iy0, ix0]
            return float(val) if np.isfinite(val) else float("nan")

        if ix0 == ix1:
            z0 = z[iy0, ix0]
            z1 = z[iy1, ix0]
            if not (np.isfinite(z0) and np.isfinite(z1)):
                return self._nearest_finite_2d(xq, yq)
            t = 0.0 if y[iy1] == y[iy0] else (yq - y[iy0]) / (y[iy1] - y[iy0])
            return float((1.0 - t) * z0 + t * z1)

        if iy0 == iy1:
            z0 = z[iy0, ix0]
            z1 = z[iy0, ix1]
            if not (np.isfinite(z0) and np.isfinite(z1)):
                return self._nearest_finite_2d(xq, yq)
            t = 0.0 if x[ix1] == x[ix0] else (xq - x[ix0]) / (x[ix1] - x[ix0])
            return float((1.0 - t) * z0 + t * z1)

        z00 = z[iy0, ix0]
        z01 = z[iy0, ix1]
        z10 = z[iy1, ix0]
        z11 = z[iy1, ix1]

        if not all(np.isfinite(v) for v in (z00, z01, z10, z11)):
            return self._nearest_finite_2d(xq, yq)

        tx = 0.0 if x[ix1] == x[ix0] else (xq - x[ix0]) / (x[ix1] - x[ix0])
        ty = 0.0 if y[iy1] == y[iy0] else (yq - y[iy0]) / (y[iy1] - y[iy0])

        val = (
            (1.0 - tx) * (1.0 - ty) * z00
            + tx * (1.0 - ty) * z01
            + (1.0 - tx) * ty * z10
            + tx * ty * z11
        )
        return float(val)

    def _nearest_finite_2d(self, xq: float, yq: float) -> float:
        """Return the nearest finite 2D grid value to the query point."""
        if self._signal_2d.size == 0:
            return float("nan")

        xx, yy = np.meshgrid(self._x_axis, self._y_axis)
        finite = np.isfinite(self._signal_2d)
        if not np.any(finite):
            return float("nan")

        dx = xx[finite] - xq
        dy = yy[finite] - yq
        distances = dx * dx + dy * dy
        idx = int(np.argmin(distances))
        return float(self._signal_2d[finite][idx])

    def _interpolate_signal(self, x_value: float, y_value: Optional[float] = None) -> float:
        """Interpolate the parsed dataset at the requested setpoint."""
        if self._dimension == 1:
            if self._interpolator is not None:
                val = self._interpolator(x_value)
                val = np.asarray(val).reshape(-1)[0]
                return float(val) if np.isfinite(val) else float("nan")
            if self._x_axis.size >= 2 and self._signal_1d.size >= 2:
                return float(np.interp(x_value, self._x_axis, self._signal_1d, left=np.nan, right=np.nan))
            return self._synthetic_signal(x_value)

        if self._dimension == 2:
            if y_value is None:
                y_value = self._get_param_value("signal_frequency_axis")

            if self._interpolator is not None:
                val = self._interpolator(np.array([[float(y_value), float(x_value)]], dtype=float))[0]
                return float(val) if np.isfinite(val) else float("nan")

            if self._signal_2d.size > 0:
                return self._interpolate_2d_fallback(float(x_value), float(y_value))

            return self._synthetic_signal(float(x_value), float(y_value))

        return self._synthetic_signal(float(x_value), float(y_value or 0.0))

    def _get_two_quantum_peak_signal(self) -> float:
        """Return the interpolated 2-quantum peak signal at the current setpoint(s)."""
        x = self._get_param_value("delay_frequency_axis")
        y = self._get_param_value("signal_frequency_axis")
        return self._interpolate_signal(x, y)

    def _get_full_signal_data(self) -> np.ndarray:
        """Return the full parsed signal array."""
        if self._dimension == 1:
            return self._signal_1d.copy()
        if self._dimension == 2:
            return self._signal_2d.copy()
        return np.array([], dtype=float)

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters for setpoints, data access, and metadata."""
        x_min, x_max = self._get_numeric_bounds("x")
        y_min, y_max = self._get_numeric_bounds("y")

        self.add_parameter(
            "delay_frequency_axis",
            label="Delay frequency axis",
            unit="THz",
            get_cmd=lambda: self._get_param_value("delay_frequency_axis"),
            set_cmd=lambda value: self._set_param_value("delay_frequency_axis", value),
            vals=Numbers(x_min, x_max),
        )

        self.add_parameter(
            "signal_frequency_axis",
            label="Signal frequency axis",
            unit="THz",
            get_cmd=lambda: self._get_param_value("signal_frequency_axis"),
            set_cmd=lambda value: self._set_param_value("signal_frequency_axis", value),
            vals=Numbers(y_min, y_max),
        )

        self.add_parameter(
            "two_quantum_peak_signal",
            label="2-Quantum peak signal",
            unit="arb. u.",
            get_cmd=self._get_two_quantum_peak_signal,
        )

        self.add_parameter(
            "delay_frequency_axis_points",
            label="Delay frequency axis points",
            unit="THz",
            get_cmd=lambda: self._x_axis.copy(),
            snapshot_value=False,
        )

        self.add_parameter(
            "signal_frequency_axis_points",
            label="Signal frequency axis points",
            unit="THz",
            get_cmd=lambda: self._y_axis.copy(),
            snapshot_value=False,
        )

        self.add_parameter(
            "two_quantum_peak_data",
            label="2-Quantum peak data",
            unit="arb. u.",
            get_cmd=self._get_full_signal_data,
            snapshot_value=False,
        )

        self.add_parameter(
            "dataset_dimension",
            label="Dataset dimension",
            get_cmd=lambda: int(self._dimension),
        )

        self.add_parameter(
            "parsed_layout",
            label="Parsed layout",
            get_cmd=lambda: self._parsed_layout,
        )

        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            get_cmd=lambda: self._interp_mode,
        )

        self.add_parameter(
            "has_data",
            label="Has parsed data",
            get_cmd=lambda: bool(self._dimension > 0),
        )

        self.add_parameter(
            "load_error",
            label="Load error",
            get_cmd=lambda: self._load_error,
        )

        self.add_parameter(
            "n_delay_frequency_points",
            label="Number of delay-frequency points",
            get_cmd=lambda: int(self._x_axis.size),
        )

        self.add_parameter(
            "n_signal_frequency_points",
            label="Number of signal-frequency points",
            get_cmd=lambda: int(self._y_axis.size),
        )

        self.add_parameter(
            "signal_min",
            label="Minimum signal",
            unit="arb. u.",
            get_cmd=lambda: float(self._signal_min),
        )

        self.add_parameter(
            "signal_max",
            label="Maximum signal",
            unit="arb. u.",
            get_cmd=lambda: float(self._signal_max),
        )

        self.add_parameter(
            "peak_delay_frequency_axis",
            label="Peak delay frequency axis",
            unit="THz",
            get_cmd=lambda: float(self._peak_delay_frequency),
        )

        self.add_parameter(
            "peak_signal_frequency_axis",
            label="Peak signal frequency axis",
            unit="THz",
            get_cmd=lambda: float(self._peak_signal_frequency),
        )

        self.add_parameter(
            "direct_information_available",
            label="Direct information available",
            get_cmd=lambda: self._direct_information_available,
            snapshot_value=False,
        )

        self.add_parameter(
            "defensible_analysis_scope",
            label="Defensible analysis scope",
            get_cmd=lambda: self._defensible_analysis_scope,
            snapshot_value=False,
        )

        self.add_parameter(
            "data_file_path",
            label="Data file path",
            get_cmd=lambda: str(self.data_file),
            snapshot_value=False,
        )

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return a QCoDeS-style instrument identification dictionary."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with dataset metadata."""
        snap = super().snapshot_base(
            update=update,
            params_to_skip_update=params_to_skip_update,
        )
        snap["data_file"] = str(self.data_file)
        snap["load_error"] = self._load_error
        snap["parsed_layout"] = self._parsed_layout
        snap["dataset_dimension"] = self._dimension
        snap["interpolation_mode"] = self._interp_mode
        snap["data_shape"] = self._data_shape
        snap["has_parsed_data"] = bool(self._dimension > 0)
        return snap
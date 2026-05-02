"""
Auto-generated QCoDeS virtual instrument for
QDB-RHRZWN9WH.

The packaged CSV contains one shared bias axis `x_bias_mV` and three local
spectroscopy traces `y_didv_nS`, `y_didv_nS_1`, and `y_didv_nS_2`. The device
exposes those traces for direct comparison as a control on whether static local
spectroscopy differences are large enough to explain a much stronger THz
heterogeneity described by external scenario context.
"""

from __future__ import annotations

import re
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except ImportError:
    from qcodes.instrument import Instrument as DummyBase  # type: ignore[assignment]

from qcodes.validators import Enum, Numbers

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


__all__ = ["Device_QDB_RHRZWN9WH"]


class Device_QDB_RHRZWN9WH(DummyBase):
    """
    Virtual QCoDeS instrument for a bias-dependent STM/STS control dataset.

    The CSV contains one bias axis and three local dI/dV traces:
    - x_bias_mV
    - y_didv_nS
    - y_didv_nS_1
    - y_didv_nS_2

    The intended use is to compare whether the three static spectra differ only
    modestly, so they can serve as a control that rules out static LDOS /
    conductance variation as the main source of a much stronger heterogeneous THz
    response described elsewhere.
    """

    CONTRIBUTION_ID = "QDB-RHRZWN9WH"
    DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-RHRZWN9WH_ExtDataFig_5a.csv"

    BIAS_COLUMN = "x_bias_mV"
    TRACE_COLUMNS = (
        "y_didv_nS",
        "y_didv_nS_1",
        "y_didv_nS_2",
    )

    TRACE_PARAMETER_NAMES = {
        0: "y_didv_nS",
        1: "y_didv_nS_1",
        2: "y_didv_nS_2",
    }

    FALLBACK_BIAS_MIN_MV = -1000.0
    FALLBACK_BIAS_MAX_MV = 1000.0

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default file path is used.
            **kwargs: Forwarded to the base instrument class.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)

        self._data: Optional[pd.DataFrame] = None
        self._interpolators: Dict[str, Any] = {}
        self._interp_sources: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self._simulation_mode: bool = False

        self._bias_axis_mV: np.ndarray = np.array([], dtype=float)
        self._bias_min_mV: float = self.FALLBACK_BIAS_MIN_MV
        self._bias_max_mV: float = self.FALLBACK_BIAS_MAX_MV

        self._x_bias_mV: float = 0.0
        self._selected_trace: int = 0

        self._load_data()
        self._setup_interpolation()
        self._initialize_state()
        self._setup_parameters()

    # ---------------------------------------------------------------------
    # Data handling
    # ---------------------------------------------------------------------

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve the provided data path.

        Windows-style absolute paths are preserved even on non-Windows systems.
        Other relative paths are converted to absolute paths from the current
        working directory.
        """
        data_file_str = str(data_file)

        if re.match(r"^[A-Za-z]:[\\/]", data_file_str):
            return Path(data_file_str)

        path = Path(data_file_str).expanduser()
        if path.is_absolute():
            return path
        return path.resolve()

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """Normalize column names for robust matching."""
        return "".join(ch.lower() for ch in str(name) if ch.isalnum())

    def _resolve_column_name(
        self, available_columns: List[str], requested_name: str
    ) -> Optional[str]:
        """
        Resolve a requested column name against available CSV columns.

        Matching first tries exact string equality, then normalized equality.
        """
        if requested_name in available_columns:
            return requested_name

        requested_norm = self._normalize_column_name(requested_name)
        for col in available_columns:
            if self._normalize_column_name(col) == requested_norm:
                return col
        return None

    def _load_data(self) -> None:
        """Load and sanitize the CSV data."""
        if not self.data_file.exists():
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._simulation_mode = True
            return

        try:
            if self.data_file.suffix.lower() in {".xls", ".xlsx"}:
                df = pd.read_excel(self.data_file)
            else:
                df = pd.read_csv(self.data_file)
        except Exception as exc:
            warnings.warn(
                f"Failed to read data file '{self.data_file}': {exc}. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._simulation_mode = True
            return

        df.columns = [str(c).strip() for c in df.columns]
        available = list(df.columns)

        bias_col = self._resolve_column_name(available, self.BIAS_COLUMN)
        trace_cols = [self._resolve_column_name(available, c) for c in self.TRACE_COLUMNS]

        if bias_col is None or any(c is None for c in trace_cols):
            warnings.warn(
                "Required columns were not found in the data file. "
                f"Available columns: {available}. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._simulation_mode = True
            return

        trace_cols = [str(c) for c in trace_cols]
        data = df[[bias_col] + trace_cols].copy()
        data.columns = [self.BIAS_COLUMN] + list(self.TRACE_COLUMNS)

        for col in [self.BIAS_COLUMN] + list(self.TRACE_COLUMNS):
            data[col] = pd.to_numeric(data[col], errors="coerce")

        data = data.dropna(how="all")
        if data.empty:
            warnings.warn(
                f"Data file '{self.data_file}' contained no usable numeric rows. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._simulation_mode = True
            return

        self._data = data
        self._simulation_mode = False

    @staticmethod
    def _prepare_trace_arrays(x: np.ndarray, y: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """
        Prepare x/y arrays for 1D interpolation.

        Steps:
        - remove non-finite values
        - sort by x
        - average duplicate x entries
        """
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)

        mask = np.isfinite(x) & np.isfinite(y)
        x = x[mask]
        y = y[mask]

        if x.size == 0:
            return np.array([], dtype=float), np.array([], dtype=float)

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        unique_x, inverse = np.unique(x, return_inverse=True)
        if unique_x.size != x.size:
            y_sum = np.bincount(inverse, weights=y)
            y_count = np.bincount(inverse)
            y = y_sum / y_count
            x = unique_x

        return x, y

    def _setup_interpolation(self) -> None:
        """Create 1D interpolators for each dI/dV trace."""
        self._interpolators = {}
        self._interp_sources = {}

        if self._data is None:
            self._bias_axis_mV = np.array([], dtype=float)
            self._bias_min_mV = self.FALLBACK_BIAS_MIN_MV
            self._bias_max_mV = self.FALLBACK_BIAS_MAX_MV
            return

        all_bias = pd.to_numeric(self._data[self.BIAS_COLUMN], errors="coerce").to_numpy(
            dtype=float
        )
        finite_bias = all_bias[np.isfinite(all_bias)]

        if finite_bias.size == 0:
            warnings.warn(
                "Bias column contains no finite values. Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._simulation_mode = True
            self._bias_axis_mV = np.array([], dtype=float)
            self._bias_min_mV = self.FALLBACK_BIAS_MIN_MV
            self._bias_max_mV = self.FALLBACK_BIAS_MAX_MV
            return

        self._bias_axis_mV = np.unique(np.sort(finite_bias))
        self._bias_min_mV = float(np.nanmin(self._bias_axis_mV))
        self._bias_max_mV = float(np.nanmax(self._bias_axis_mV))

        x = self._data[self.BIAS_COLUMN].to_numpy(dtype=float)

        for col in self.TRACE_COLUMNS:
            y = self._data[col].to_numpy(dtype=float)
            x_prepared, y_prepared = self._prepare_trace_arrays(x, y)

            if x_prepared.size == 0:
                continue

            self._interp_sources[col] = (x_prepared, y_prepared)

            if x_prepared.size == 1:
                self._interpolators[col] = None
                continue

            if HAS_SCIPY:
                self._interpolators[col] = interp1d(
                    x_prepared,
                    y_prepared,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
            else:
                self._interpolators[col] = None

    def _initialize_state(self) -> None:
        """Initialize internal instrument state."""
        if self._bias_axis_mV.size > 0:
            if self._bias_min_mV <= 0.0 <= self._bias_max_mV:
                self._x_bias_mV = 0.0
            else:
                self._x_bias_mV = float(self._bias_axis_mV[0])
        else:
            self._x_bias_mV = 0.0

        self._selected_trace = 0

    # ---------------------------------------------------------------------
    # Parameter setup
    # ---------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "x_bias_mV",
            label="x-Bias",
            unit="mV",
            get_cmd=self._get_x_bias_mV,
            set_cmd=self._set_x_bias_mV,
            vals=Numbers(self._bias_min_mV, self._bias_max_mV),
        )

        self.add_parameter(
            "bias_V",
            label="Sample bias",
            unit="V",
            get_cmd=self._get_bias_V,
            set_cmd=self._set_bias_V,
            vals=Numbers(self._bias_min_mV / 1000.0, self._bias_max_mV / 1000.0),
        )

        self.add_parameter(
            "selected_trace",
            label="Selected dI/dV trace index",
            get_cmd=self._get_selected_trace,
            set_cmd=self._set_selected_trace,
            vals=Enum(0, 1, 2),
        )

        self.add_parameter(
            "selected_trace_label",
            label="Selected dI/dV trace label",
            get_cmd=self._get_selected_trace_label,
        )

        self.add_parameter(
            "y_didv_nS",
            label=self.TRACE_COLUMNS[0],
            unit="nS",
            get_cmd=lambda: self._get_trace_value(0),
        )

        self.add_parameter(
            "y_didv_nS_1",
            label=self.TRACE_COLUMNS[1],
            unit="nS",
            get_cmd=lambda: self._get_trace_value(1),
        )

        self.add_parameter(
            "y_didv_nS_2",
            label=self.TRACE_COLUMNS[2],
            unit="nS",
            get_cmd=lambda: self._get_trace_value(2),
        )

        self.add_parameter(
            "y_didv_selected_nS",
            label="Selected dI/dV",
            unit="nS",
            get_cmd=self._get_selected_trace_value,
        )

        self.add_parameter(
            "y_didv_mean_nS",
            label="Mean dI/dV across traces",
            unit="nS",
            get_cmd=self._get_mean_trace_value,
        )

        self.add_parameter(
            "trace_spread_nS",
            label="Trace spread",
            unit="nS",
            get_cmd=self._get_trace_spread,
        )

        self.add_parameter(
            "trace_std_nS",
            label="Trace standard deviation",
            unit="nS",
            get_cmd=self._get_trace_std,
        )

        self.add_parameter(
            "bias_point_count",
            label="Number of bias points",
            get_cmd=self._get_bias_point_count,
        )

        self.add_parameter(
            "visible_behavior_summary",
            label="Visible behavior summary",
            get_cmd=self._get_visible_behavior_summary,
        )

        self.add_parameter(
            "interpretation_limitations",
            label="Interpretation limitations",
            get_cmd=self._get_interpretation_limitations,
        )

    # ---------------------------------------------------------------------
    # Independent parameter getters / setters
    # ---------------------------------------------------------------------

    def _get_x_bias_mV(self) -> float:
        """Return the current sample bias in mV."""
        return float(self._x_bias_mV)

    def _set_x_bias_mV(self, value: float) -> None:
        """Set the current sample bias in mV."""
        value = float(value)
        if value < self._bias_min_mV or value > self._bias_max_mV:
            raise ValueError(
                f"x_bias_mV={value} mV is outside the allowed range "
                f"[{self._bias_min_mV}, {self._bias_max_mV}] mV."
            )
        self._x_bias_mV = value

    def _get_bias_V(self) -> float:
        """Return the current sample bias in V."""
        return float(self._x_bias_mV / 1000.0)

    def _set_bias_V(self, value: float) -> None:
        """Set the current sample bias in V."""
        self._set_x_bias_mV(float(value) * 1000.0)

    def _get_selected_trace(self) -> int:
        """Return the selected trace index."""
        return int(self._selected_trace)

    def _set_selected_trace(self, value: int) -> None:
        """Set the selected trace index."""
        value = int(value)
        if value not in (0, 1, 2):
            raise ValueError("selected_trace must be 0, 1, or 2.")
        self._selected_trace = value

    # ---------------------------------------------------------------------
    # Dependent parameter getters
    # ---------------------------------------------------------------------

    def _interpolate_column(self, column: str, bias_mV: float) -> float:
        """
        Return an interpolated trace value at the requested bias.

        If the real dataset is unavailable, a deterministic synthetic spectrum is returned.
        """
        bias_mV = float(bias_mV)

        if self._simulation_mode:
            trace_index = list(self.TRACE_COLUMNS).index(column)
            return self._simulate_trace_value(trace_index, bias_mV)

        if column not in self._interp_sources:
            return float("nan")

        x, y = self._interp_sources[column]

        if x.size == 0:
            return float("nan")

        if x.size == 1:
            return float(y[0]) if np.isclose(bias_mV, x[0]) else float("nan")

        if HAS_SCIPY and column in self._interpolators and self._interpolators[column] is not None:
            value = self._interpolators[column](bias_mV)
            value = np.asarray(value, dtype=float).reshape(-1)[0]
            return float(value) if np.isfinite(value) else float("nan")

        value = np.interp(bias_mV, x, y, left=np.nan, right=np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_trace_value(self, trace_index: int) -> float:
        """Get the interpolated value of one trace at the current bias."""
        if trace_index not in (0, 1, 2):
            raise ValueError("trace_index must be 0, 1, or 2.")
        column = self.TRACE_COLUMNS[trace_index]
        return self._interpolate_column(column, self._x_bias_mV)

    def _get_selected_trace_value(self) -> float:
        """Get the interpolated value of the currently selected trace."""
        return self._get_trace_value(self._selected_trace)

    def _get_all_trace_values(self, bias_mV: Optional[float] = None) -> np.ndarray:
        """Get all three interpolated trace values at a given bias."""
        if bias_mV is None:
            bias_mV = self._x_bias_mV
        return np.array(
            [self._interpolate_column(col, float(bias_mV)) for col in self.TRACE_COLUMNS],
            dtype=float,
        )

    def _get_mean_trace_value(self) -> float:
        """Get the mean of the three interpolated traces at the current bias."""
        values = self._get_all_trace_values()
        if np.all(np.isnan(values)):
            return float("nan")
        return float(np.nanmean(values))

    def _get_trace_spread(self) -> float:
        """Get max(trace) - min(trace) at the current bias."""
        values = self._get_all_trace_values()
        finite = values[np.isfinite(values)]
        if finite.size == 0:
            return float("nan")
        return float(np.max(finite) - np.min(finite))

    def _get_trace_std(self) -> float:
        """Get the standard deviation across the three traces at the current bias."""
        values = self._get_all_trace_values()
        if np.all(np.isnan(values)):
            return float("nan")
        return float(np.nanstd(values, ddof=0))

    def _get_selected_trace_label(self) -> str:
        """Return the CSV label corresponding to the selected trace."""
        return self.TRACE_COLUMNS[self._selected_trace]

    def _get_bias_point_count(self) -> int:
        """Return the number of unique bias points in the loaded dataset."""
        if self._simulation_mode:
            return 0
        return int(self._bias_axis_mV.size)

    # ---------------------------------------------------------------------
    # Synthetic fallback model
    # ---------------------------------------------------------------------

    def _simulate_trace_value(self, trace_index: int, bias_mV: float) -> float:
        """
        Deterministic fallback model used only when the CSV is unavailable.

        The shape is chosen to resemble a generic STM differential-conductance spectrum:
        a broad bias-dependent background with a central dip and small trace-specific offsets.
        """
        bias_mV = float(bias_mV)
        b = bias_mV / 1000.0

        background = 9.8 + 1.2 * np.tanh(bias_mV / 420.0) + 0.7 * np.cos(np.pi * b)
        central_feature = -1.7 * np.exp(-((bias_mV / 190.0) ** 2))
        small_modulation = 0.18 * np.sin((bias_mV + 35.0 * trace_index) / 85.0)

        offsets = [0.0, 2.0, 0.15]
        scales = [1.00, 1.02, 0.98]

        return float(
            offsets[trace_index]
            + scales[trace_index] * (background + central_feature)
            + small_modulation
        )

    # ---------------------------------------------------------------------
    # Public utility methods
    # ---------------------------------------------------------------------

    def get_bias_axis_mV(self) -> np.ndarray:
        """Return a copy of the loaded bias axis in mV."""
        return self._bias_axis_mV.copy()

    def get_trace_column_names(self) -> List[str]:
        """Return the original CSV trace column names."""
        return list(self.TRACE_COLUMNS)

    def get_trace_dataframe(self) -> pd.DataFrame:
        """Return a copy of the loaded dataset."""
        if self._data is None:
            return pd.DataFrame(columns=[self.BIAS_COLUMN] + list(self.TRACE_COLUMNS))
        return self._data.copy()

    def get_trace_value(self, trace_index: int, bias_mV: Optional[float] = None) -> float:
        """
        Public helper to get one trace at a specified bias.

        Args:
            trace_index: 0, 1, or 2.
            bias_mV: Optional query bias. If omitted, the current instrument bias is used.
        """
        if bias_mV is None:
            bias_mV = self._x_bias_mV
        if trace_index not in (0, 1, 2):
            raise ValueError("trace_index must be 0, 1, or 2.")
        return self._interpolate_column(self.TRACE_COLUMNS[trace_index], float(bias_mV))

    def get_all_trace_values(self, bias_mV: Optional[float] = None) -> Dict[int, float]:
        """
        Public helper to get all trace values at a specified bias.

        Args:
            bias_mV: Optional query bias. If omitted, the current instrument bias is used.
        """
        if bias_mV is None:
            bias_mV = self._x_bias_mV
        return {i: self.get_trace_value(i, bias_mV=bias_mV) for i in range(3)}

    def summarize_dataset(self) -> Dict[str, Any]:
        """Return a concise summary of the loaded dataset and current state."""
        return {
            "contribution_id": self.CONTRIBUTION_ID,
            "data_file": str(self.data_file),
            "has_data": self._data is not None,
            "simulation_mode": self._simulation_mode,
            "bias_range_mV": [self._bias_min_mV, self._bias_max_mV],
            "bias_point_count": int(self._bias_axis_mV.size) if self._bias_axis_mV.size else 0,
            "trace_columns": list(self.TRACE_COLUMNS),
            "current_bias_mV": float(self._x_bias_mV),
            "selected_trace": int(self._selected_trace),
            "selected_trace_label": self._get_selected_trace_label(),
        }

    # ---------------------------------------------------------------------
    # Metadata / interpretation helpers
    # ---------------------------------------------------------------------

    def _get_visible_behavior_summary(self) -> str:
        """
        Return a concise, data-sheet-only summary of what is directly visible.
        """
        return (
            "The three dI/dV spectra share a common bias-dependent conductance lineshape over the full bias window, "
            "while differing mainly by overall vertical offset and moderate trace-to-trace variations in local "
            "feature strength and fine structure at the same biases."
        )

    def _get_interpretation_limitations(self) -> str:
        """
        Return a concise statement of what cannot be concluded from this sheet alone.
        """
        return (
            "This sheet alone does not identify which trace belongs to a particular phase, temperature, tip position, "
            "set-point, sweep direction, lock-in configuration, or THz/pump-probe condition. It therefore cannot by "
            "itself establish a unique phase assignment, causal microscopic mechanism, or dynamic nonequilibrium origin."
        )

    # ---------------------------------------------------------------------
    # QCoDeS standard methods
    # ---------------------------------------------------------------------

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return instrument identification information."""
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
        """Extend the standard QCoDeS snapshot with dataset metadata."""
        try:
            snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        except TypeError:
            snap = super().snapshot_base(update=update)

        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["simulation_mode"] = self._simulation_mode
        snap["bias_column"] = self.BIAS_COLUMN
        snap["trace_columns"] = list(self.TRACE_COLUMNS)
        snap["bias_range_mV"] = [self._bias_min_mV, self._bias_max_mV]
        snap["bias_point_count"] = int(self._bias_axis_mV.size) if self._bias_axis_mV.size else 0
        if self._data is not None:
            snap["data_shape"] = list(self._data.shape)
        return snap

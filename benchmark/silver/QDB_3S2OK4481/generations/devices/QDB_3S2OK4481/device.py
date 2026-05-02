"""
Auto-generated QCoDeS virtual instrument for
QDB-3S2OK4481.

This device represents post-processed magneto-optical field-sweep source data with
two hysteresis-loop branches:

- forward sweep: magnetic field vs RMCD
- backward sweep: magnetic field vs RMCD

What can be established from this table alone:
- The experiment includes bidirectional magnetic-field sweeps.
- The independent variable is magnetic field in tesla.
- The tabulated response is RMCD in percent.
- Separate forward and backward branches indicate hysteresis-style acquisition.

What remains unsupported by this table alone:
- Exact microscope modality and configuration beyond inference from context.
- Raw acquisition metadata such as temperature, laser power, wavelength, spot position,
  field ramp profile, timing, lock-in settings, and detector calibration.
- Broader physical conclusions that require additional corroborating data or metadata.
"""

from __future__ import annotations

import warnings
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Enum, Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


__all__ = ["Device_QDB_3S2OK4481"]


class Device_QDB_3S2OK4481(DummyBase):
    """
    Virtual instrument for a two-branch magnetic-field sweep dataset.

    The instrument exposes both branch-specific parameters and a higher-level
    `magnetic_field` + `sweep_direction` interface:

    - `forward_field`   -> query field on forward branch
    - `forward_rmcd`    -> interpolated RMCD on forward branch
    - `backward_field`  -> query field on backward branch
    - `backward_rmcd`   -> interpolated RMCD on backward branch
    - `magnetic_field`  -> common query field
    - `sweep_direction` -> choose which branch `rmcd` reads from
    - `rmcd`            -> interpolated RMCD at (`magnetic_field`, `sweep_direction`)

    Data source:
    D:\\qdevbench\\data\\QDB-3S2OK4481_Extended Data Fig. 1a.csv
    """

    DEFAULT_DATA_FILE = r".data\QDB-3S2OK4481_Extended Data Fig. 1a.csv"
    DEFAULT_FIELD_RANGE = (-10.0, 10.0)

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional override for the CSV file path.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._raw_data: Optional[pd.DataFrame] = None
        self._axis_metadata: Dict[str, str] = {}
        self._data_notes = [
            "Table supports the existence of forward/backward magnetic-field sweeps with RMCD response.",
            "Exact optical modality and acquisition settings are not explicit in the CSV.",
            "This instrument should be treated as a virtual representation of figure-source data.",
        ]

        self._branches: Dict[str, Dict[str, Any]] = {
            "forward": {
                "field": np.array([], dtype=float),
                "rmcd": np.array([], dtype=float),
                "interpolator": None,
                "source_columns": (),
            },
            "backward": {
                "field": np.array([], dtype=float),
                "rmcd": np.array([], dtype=float),
                "interpolator": None,
                "source_columns": (),
            },
        }

        self._forward_field_range: Tuple[float, float] = self.DEFAULT_FIELD_RANGE
        self._backward_field_range: Tuple[float, float] = self.DEFAULT_FIELD_RANGE
        self._overall_field_range: Tuple[float, float] = self.DEFAULT_FIELD_RANGE
        self._common_field_range: Tuple[float, float] = self.DEFAULT_FIELD_RANGE

        self._magnetic_field: float = 0.0
        self._forward_field: float = 0.0
        self._backward_field: float = 0.0
        self._sweep_direction: str = "forward"

        self._load_data()
        self._initialize_state()
        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute_path(path_str: str) -> bool:
        """Return True if the path string looks like a Windows absolute path."""
        return (
            isinstance(path_str, str)
            and len(path_str) >= 3
            and path_str[1] == ":"
            and path_str[2] in ("\\", "/")
        )

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the CSV path.

        The provided default path is preserved exactly if it already looks like an
        absolute Windows path, even when running on a non-Windows platform.
        """
        if self._looks_like_windows_absolute_path(data_file):
            return Path(data_file)

        path = Path(data_file)

        if path.exists() or path.is_absolute():
            return path

        cwd_candidate = Path.cwd() / path
        if cwd_candidate.exists():
            return cwd_candidate

        module_candidate = Path(__file__).resolve().parent / path
        if module_candidate.exists():
            return module_candidate

        return path

    def _extract_axis_descriptor(self, df: pd.DataFrame, column_index: int) -> str:
        """
        Extract a human-readable descriptor for a column.

        If the first row contains a non-numeric axis label such as
        'Magnetic field (T)' or 'RMCD (%)', that is preferred; otherwise the
        DataFrame column name is used.
        """
        if column_index >= len(df.columns):
            return ""

        column_name = str(df.columns[column_index])

        if df.empty:
            return column_name

        first_value = df.iloc[0, column_index]
        first_value_str = str(first_value).strip()

        numeric_test = pd.to_numeric(pd.Series([first_value]), errors="coerce").iloc[0]
        if pd.isna(numeric_test) and first_value_str:
            return first_value_str

        return column_name

    def _extract_numeric_branch(
        self, df: pd.DataFrame, x_col: str, y_col: str
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        Convert a branch pair of columns into clean numeric arrays.

        Non-numeric rows, including axis-label rows embedded in the table, are dropped.
        Duplicate x-values are averaged.
        """
        x_numeric = pd.to_numeric(df[x_col], errors="coerce")
        y_numeric = pd.to_numeric(df[y_col], errors="coerce")

        mask = x_numeric.notna() & y_numeric.notna()
        if not mask.any():
            return np.array([], dtype=float), np.array([], dtype=float)

        x = x_numeric[mask].to_numpy(dtype=float)
        y = y_numeric[mask].to_numpy(dtype=float)

        if x.size == 0:
            return np.array([], dtype=float), np.array([], dtype=float)

        sort_idx = np.argsort(x)
        x = x[sort_idx]
        y = y[sort_idx]

        unique_x, inverse, counts = np.unique(x, return_inverse=True, return_counts=True)
        if unique_x.size != x.size:
            y_sum = np.zeros_like(unique_x, dtype=float)
            np.add.at(y_sum, inverse, y)
            y = y_sum / counts
            x = unique_x

        return x.astype(float), y.astype(float)

    def _build_interpolator(self, x: np.ndarray, y: np.ndarray):
        """
        Build a 1D interpolator for a branch.

        Uses scipy when available; otherwise interpolation falls back to numpy in
        `_interp_branch`.
        """
        if x.size < 2 or y.size < 2:
            return None

        if HAS_SCIPY:
            return interp1d(
                x,
                y,
                kind="linear",
                assume_sorted=True,
                bounds_error=False,
                fill_value=np.nan,
            )

        return None

    def _safe_range_from_array(self, values: np.ndarray) -> Tuple[float, float]:
        """Return finite min/max for an array, or the default field range if unavailable."""
        if values.size == 0:
            return self.DEFAULT_FIELD_RANGE

        finite_values = values[np.isfinite(values)]
        if finite_values.size == 0:
            return self.DEFAULT_FIELD_RANGE

        vmin = float(np.min(finite_values))
        vmax = float(np.max(finite_values))

        if vmin > vmax:
            return self.DEFAULT_FIELD_RANGE

        return (vmin, vmax)

    def _update_ranges(self) -> None:
        """Update branch-specific, overall, and common field ranges from loaded data."""
        forward_field = self._branches["forward"]["field"]
        backward_field = self._branches["backward"]["field"]

        self._forward_field_range = self._safe_range_from_array(forward_field)
        self._backward_field_range = self._safe_range_from_array(backward_field)

        available_ranges = []
        if forward_field.size > 0:
            available_ranges.append(self._forward_field_range)
        if backward_field.size > 0:
            available_ranges.append(self._backward_field_range)

        if available_ranges:
            overall_min = min(r[0] for r in available_ranges)
            overall_max = max(r[1] for r in available_ranges)
            self._overall_field_range = (float(overall_min), float(overall_max))
        else:
            self._overall_field_range = self.DEFAULT_FIELD_RANGE

        if forward_field.size > 0 and backward_field.size > 0:
            overlap_min = max(self._forward_field_range[0], self._backward_field_range[0])
            overlap_max = min(self._forward_field_range[1], self._backward_field_range[1])
            if overlap_min <= overlap_max:
                self._common_field_range = (float(overlap_min), float(overlap_max))
            else:
                self._common_field_range = self._overall_field_range
        else:
            self._common_field_range = self._overall_field_range

    @staticmethod
    def _default_value_for_range(value_range: Tuple[float, float]) -> float:
        """Choose a sensible initial value for a numeric range."""
        low, high = value_range
        if low <= 0.0 <= high:
            return 0.0
        return float((low + high) / 2.0)

    def _load_data(self) -> None:
        """Load CSV data, parse the two sweep branches, and prepare interpolators."""
        try:
            df = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will run with no loaded data.",
                RuntimeWarning,
            )
            self._raw_data = None
            self._update_ranges()
            return
        except Exception as exc:
            warnings.warn(
                f"Failed to load data from {self.data_file}: {exc}. "
                "Instrument will run with no loaded data.",
                RuntimeWarning,
            )
            self._raw_data = None
            self._update_ranges()
            return

        self._raw_data = df

        columns = list(df.columns)
        if len(columns) < 4:
            warnings.warn(
                f"Expected at least 4 columns but found {len(columns)}. "
                "Instrument will run with no parsed branch data.",
                RuntimeWarning,
            )
            self._update_ranges()
            return

        forward_x_col = columns[0]
        forward_y_col = columns[1]
        backward_x_col = columns[2]
        backward_y_col = columns[3]

        self._axis_metadata = {
            "forward_branch_header": str(forward_x_col),
            "forward_response_header": str(forward_y_col),
            "backward_branch_header": str(backward_x_col),
            "backward_response_header": str(backward_y_col),
            "forward_field_descriptor": self._extract_axis_descriptor(df, 0),
            "forward_response_descriptor": self._extract_axis_descriptor(df, 1),
            "backward_field_descriptor": self._extract_axis_descriptor(df, 2),
            "backward_response_descriptor": self._extract_axis_descriptor(df, 3),
        }

        forward_field, forward_rmcd = self._extract_numeric_branch(df, forward_x_col, forward_y_col)
        backward_field, backward_rmcd = self._extract_numeric_branch(df, backward_x_col, backward_y_col)

        self._branches["forward"] = {
            "field": forward_field,
            "rmcd": forward_rmcd,
            "interpolator": self._build_interpolator(forward_field, forward_rmcd),
            "source_columns": (str(forward_x_col), str(forward_y_col)),
        }
        self._branches["backward"] = {
            "field": backward_field,
            "rmcd": backward_rmcd,
            "interpolator": self._build_interpolator(backward_field, backward_rmcd),
            "source_columns": (str(backward_x_col), str(backward_y_col)),
        }

        self._update_ranges()

    def _initialize_state(self) -> None:
        """Initialize instrument state from the available data ranges."""
        self._forward_field = self._default_value_for_range(self._forward_field_range)
        self._backward_field = self._default_value_for_range(self._backward_field_range)
        self._magnetic_field = self._default_value_for_range(self._common_field_range)
        self._sweep_direction = "forward"

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "magnetic_field",
            label="Magnetic field",
            unit="T",
            get_cmd=self._get_magnetic_field,
            set_cmd=self._set_magnetic_field,
            vals=Numbers(*self._common_field_range),
        )

        self.add_parameter(
            "sweep_direction",
            label="Sweep direction",
            get_cmd=self._get_sweep_direction,
            set_cmd=self._set_sweep_direction,
            vals=Enum("forward", "backward"),
        )

        self.add_parameter(
            "rmcd",
            label="RMCD",
            unit="%",
            get_cmd=self._get_rmcd,
        )

        self.add_parameter(
            "forward_field",
            label="Forward sweep magnetic field",
            unit="T",
            get_cmd=self._get_forward_field,
            set_cmd=self._set_forward_field,
            vals=Numbers(*self._forward_field_range),
        )

        self.add_parameter(
            "forward_rmcd",
            label="Forward sweep RMCD",
            unit="%",
            get_cmd=self._get_forward_rmcd,
        )

        self.add_parameter(
            "backward_field",
            label="Backward sweep magnetic field",
            unit="T",
            get_cmd=self._get_backward_field,
            set_cmd=self._set_backward_field,
            vals=Numbers(*self._backward_field_range),
        )

        self.add_parameter(
            "backward_rmcd",
            label="Backward sweep RMCD",
            unit="%",
            get_cmd=self._get_backward_rmcd,
        )

        self.add_parameter(
            "rmcd_branch_difference",
            label="Backward minus forward RMCD at magnetic_field",
            unit="%",
            get_cmd=self._get_rmcd_branch_difference,
        )

    def _interp_branch(self, branch_name: str, field_value: float) -> float:
        """
        Interpolate RMCD for a selected branch at the specified field.

        Returns NaN if the branch has no usable data or if the requested field
        lies outside the branch range.
        """
        branch = self._branches.get(branch_name, {})
        x = branch.get("field", np.array([], dtype=float))
        y = branch.get("rmcd", np.array([], dtype=float))

        if x.size == 0 or y.size == 0:
            return float("nan")

        if x.size == 1:
            if np.isclose(field_value, x[0]):
                return float(y[0])
            return float("nan")

        tol = max(1e-12, 1e-12 * max(abs(x[0]), abs(x[-1]), 1.0))
        if field_value < x[0] - tol or field_value > x[-1] + tol:
            return float("nan")

        clipped_field = min(max(float(field_value), float(x[0])), float(x[-1]))

        interpolator = branch.get("interpolator", None)
        if interpolator is not None:
            value = interpolator(clipped_field)
            value_array = np.asarray(value).reshape(-1)
            if value_array.size == 0:
                return float("nan")
            result = float(value_array[0])
            return result if np.isfinite(result) else float("nan")

        result = float(np.interp(clipped_field, x, y))
        return result if np.isfinite(result) else float("nan")

    def _get_magnetic_field(self) -> float:
        """Get the common query magnetic field."""
        return float(self._magnetic_field)

    def _set_magnetic_field(self, value: float) -> None:
        """Set the common query magnetic field."""
        self._magnetic_field = float(value)

    def _get_sweep_direction(self) -> str:
        """Get the currently selected sweep direction."""
        return self._sweep_direction

    def _set_sweep_direction(self, value: str) -> None:
        """Set the sweep direction used by the combined `rmcd` parameter."""
        self._sweep_direction = str(value)

    def _get_forward_field(self) -> float:
        """Get the forward-branch query field."""
        return float(self._forward_field)

    def _set_forward_field(self, value: float) -> None:
        """Set the forward-branch query field."""
        self._forward_field = float(value)

    def _get_backward_field(self) -> float:
        """Get the backward-branch query field."""
        return float(self._backward_field)

    def _set_backward_field(self, value: float) -> None:
        """Set the backward-branch query field."""
        self._backward_field = float(value)

    def _get_rmcd(self) -> float:
        """Get interpolated RMCD for the current magnetic field and sweep direction."""
        return self._interp_branch(self._sweep_direction, self._magnetic_field)

    def _get_forward_rmcd(self) -> float:
        """Get interpolated RMCD on the forward branch."""
        return self._interp_branch("forward", self._forward_field)

    def _get_backward_rmcd(self) -> float:
        """Get interpolated RMCD on the backward branch."""
        return self._interp_branch("backward", self._backward_field)

    def _get_rmcd_branch_difference(self) -> float:
        """
        Get backward minus forward RMCD at the current common magnetic field.

        This provides a simple hysteresis-related comparison between branches.
        """
        forward_value = self._interp_branch("forward", self._magnetic_field)
        backward_value = self._interp_branch("backward", self._magnetic_field)

        if not np.isfinite(forward_value) or not np.isfinite(backward_value):
            return float("nan")

        return float(backward_value - forward_value)

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return standard instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-3S2OK4481",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with data-source metadata."""
        snapshot = super().snapshot_base(
            update=update,
            params_to_skip_update=params_to_skip_update,
        )

        snapshot["data_file"] = str(self.data_file)
        snapshot["data_loaded"] = self._raw_data is not None
        snapshot["axis_metadata"] = dict(self._axis_metadata)
        snapshot["field_ranges"] = {
            "forward": tuple(float(v) for v in self._forward_field_range),
            "backward": tuple(float(v) for v in self._backward_field_range),
            "overall": tuple(float(v) for v in self._overall_field_range),
            "common": tuple(float(v) for v in self._common_field_range),
        }
        snapshot["branch_points"] = {
            "forward": int(self._branches["forward"]["field"].size),
            "backward": int(self._branches["backward"]["field"].size),
        }
        snapshot["notes"] = list(self._data_notes)

        if self._raw_data is not None:
            snapshot["raw_data_shape"] = tuple(int(v) for v in self._raw_data.shape)
            snapshot["raw_columns"] = [str(col) for col in self._raw_data.columns]

        return snapshot
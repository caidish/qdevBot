"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-AQ95BAWIW.

The packaged CSV contains two paired transport traces for a Weyl-magnet device:

1. `B_series_1` versus `Im_rho_xx_series_1`, the broad `Im rho_xx(B)` trace.
2. `B_black_filled_circles` versus `Im_rho_xx_black_filled_circles`, the
   highlighted low-field subset near `+0.04 T`, `0 T`, and `-0.04 T`.

The virtual instrument exposes these traces as interpolated 1D lookups so the
low-field transport asymmetry can be inspected directly from the packaged data.
"""

import re
import time
import warnings
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Bool, Numbers
except ImportError as exc:
    raise ImportError(
        "qcodes is required to use this virtual instrument. Install it with: pip install qcodes"
    ) from exc


class XYSeriesDefinition:
    """
    Container for one extracted x-y series from the CSV export.
    """

    def __init__(
        self,
        series_key: str,
        series_label: str,
        x_column: str,
        y_column: str,
        x_param: str,
        y_param: str,
        default_x_quantity: str = "B",
        default_x_unit: str = "T",
        default_y_quantity: str = "Im rho_xx",
        default_y_unit: str = "Ohm cm",
        raw_x_label: str = "B (T)",
        raw_y_label: str = "Im rho_xx (Ohm cm)",
        x_quantity: str = "B",
        x_unit: str = "T",
        y_quantity: str = "Im rho_xx",
        y_unit: str = "Ohm cm",
    ) -> None:
        self.series_key = series_key
        self.series_label = series_label
        self.x_column = x_column
        self.y_column = y_column
        self.x_param = x_param
        self.y_param = y_param
        self.default_x_quantity = default_x_quantity
        self.default_x_unit = default_x_unit
        self.default_y_quantity = default_y_quantity
        self.default_y_unit = default_y_unit
        self.raw_x_label = raw_x_label
        self.raw_y_label = raw_y_label
        self.x_quantity = x_quantity
        self.x_unit = x_unit
        self.y_quantity = y_quantity
        self.y_unit = y_unit
        self.x_data = np.array([], dtype=float)
        self.y_data = np.array([], dtype=float)

    @property
    def has_data(self) -> bool:
        return self.x_data.size > 0 and self.y_data.size > 0


class Device_QDB_AQ95BAWIW(DummyBase):
    """
    Virtual QCoDeS instrument representing an extracted transport-data export.

    The instrument exposes two independent magnetic-field lookup parameters and
    two dependent interpolated transport-response parameters:

    - B_series_1 -> Im_rho_xx_series_1
    - B_black_filled_circles -> Im_rho_xx_black_filled_circles

    These are treated as separate 1D interpolated traces, because the CSV
    contains two independent extracted x-y series rather than a 2D sweep grid.
    """

    CONTRIBUTION_ID = "QDB-AQ95BAWIW"
    DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-AQ95BAWIW_Sheet1.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional path to the CSV export. If omitted, the
                contribution's default path is used.
            **kwargs: Forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self._data: Optional[pd.DataFrame] = None
        self._allow_extrapolation: bool = False

        # Parameter state and optional rate-limiting support.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        # Define the expected extracted series in this CSV.
        self._series: Dict[str, XYSeriesDefinition] = {
            "series_1": XYSeriesDefinition(
                series_key="series_1",
                series_label="series 1",
                x_column="B_series_1",
                y_column="Im_rho_xx_series_1",
                x_param="B_series_1",
                y_param="Im_rho_xx_series_1",
            ),
            "black_filled_circles": XYSeriesDefinition(
                series_key="black_filled_circles",
                series_label="black filled circles",
                x_column="B_black_filled_circles",
                y_column="Im_rho_xx_black_filled_circles",
                x_param="B_black_filled_circles",
                y_param="Im_rho_xx_black_filled_circles",
            ),
        }

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._load_data()
        self._parse_series_data()
        self._setup_parameters()

    @staticmethod
    def _resolve_data_file(data_file: Any) -> Path:
        """
        Resolve the data file path, including best-effort handling of a Windows
        path when running on a non-Windows system.
        """
        raw = str(data_file)
        candidates = []

        candidates.append(Path(raw))

        if "\\" in raw:
            candidates.append(Path(raw.replace("\\", "/")))

        try:
            win_path = PureWindowsPath(raw)
            if win_path.drive:
                stripped_parts = [
                    part for part in win_path.parts if part not in (win_path.drive, "\\", "/")
                ]
                if stripped_parts:
                    candidates.append(Path(*stripped_parts))
                    candidates.append(Path("/").joinpath(*stripped_parts))
        except Exception:
            pass

        for candidate in candidates:
            try:
                if candidate.exists():
                    return candidate
            except OSError:
                continue

        return candidates[0]

    def _load_data(self) -> None:
        """
        Load the CSV file into a raw pandas DataFrame.

        The file is read as strings first because the first row appears to
        contain embedded axis labels for the extracted plotted series.
        """
        try:
            self._data = pd.read_csv(self.data_file, dtype=str, skipinitialspace=True)
            self._data = self._data.replace(r"^\s*$", np.nan, regex=True)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
        except Exception as exc:
            warnings.warn(
                f"Failed to load data file '{self.data_file}': {exc}. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None

    def _parse_series_data(self) -> None:
        """
        Parse and clean the known extracted x-y series from the raw CSV.

        Each extracted series may have an embedded header row in the first data
        row, e.g. 'B (T)' and 'Im rho_xx (Ohm cm)'. Those labels are used for
        metadata and then excluded from the numeric series.
        """
        if self._data is None:
            return

        for series in self._series.values():
            parsed = self._extract_series_from_columns(series.x_column, series.y_column)
            if parsed is None:
                continue

            series.raw_x_label = parsed["raw_x_label"]
            series.raw_y_label = parsed["raw_y_label"]
            series.x_quantity = parsed["x_quantity"] or series.default_x_quantity
            series.x_unit = parsed["x_unit"] or series.default_x_unit
            series.y_quantity = parsed["y_quantity"] or series.default_y_quantity
            series.y_unit = parsed["y_unit"] or series.default_y_unit
            series.x_data = parsed["x_data"]
            series.y_data = parsed["y_data"]

    def _extract_series_from_columns(
        self, x_column: str, y_column: str
    ) -> Optional[Dict[str, Any]]:
        """
        Extract one x-y series from a pair of columns.

        Returns:
            A dictionary containing cleaned numeric arrays and parsed labels, or
            None if the columns are unavailable or contain no usable numeric data.
        """
        if self._data is None:
            return None

        if x_column not in self._data.columns or y_column not in self._data.columns:
            return None

        raw_x = self._data[x_column]
        raw_y = self._data[y_column]

        if raw_x.empty or raw_y.empty:
            return None

        first_x = raw_x.iloc[0]
        first_y = raw_y.iloc[0]

        has_embedded_header = not (self._is_numeric(first_x) and self._is_numeric(first_y))
        start_index = 1 if has_embedded_header else 0

        raw_x_label = (
            str(first_x).strip() if has_embedded_header and pd.notna(first_x) else x_column
        )
        raw_y_label = (
            str(first_y).strip() if has_embedded_header and pd.notna(first_y) else y_column
        )

        x_numeric = pd.to_numeric(raw_x.iloc[start_index:], errors="coerce")
        y_numeric = pd.to_numeric(raw_y.iloc[start_index:], errors="coerce")

        df = pd.DataFrame({"x": x_numeric, "y": y_numeric}).dropna()
        if df.empty:
            return None

        finite_mask = np.isfinite(df["x"].to_numpy(dtype=float)) & np.isfinite(
            df["y"].to_numpy(dtype=float)
        )
        df = df.loc[finite_mask]
        if df.empty:
            return None

        df = df.groupby("x", as_index=False)["y"].mean().sort_values("x")

        x_data = df["x"].to_numpy(dtype=float)
        y_data = df["y"].to_numpy(dtype=float)

        x_quantity, x_unit = self._split_label_unit(raw_x_label)
        y_quantity, y_unit = self._split_label_unit(raw_y_label)

        return {
            "raw_x_label": raw_x_label,
            "raw_y_label": raw_y_label,
            "x_quantity": x_quantity,
            "x_unit": x_unit,
            "y_quantity": y_quantity,
            "y_unit": y_unit,
            "x_data": x_data,
            "y_data": y_data,
        }

    @staticmethod
    def _is_numeric(value: Any) -> bool:
        """
        Return True if value can be interpreted as a finite float.
        """
        try:
            if pd.isna(value):
                return False
            numeric = float(str(value).strip())
            return np.isfinite(numeric)
        except Exception:
            return False

    @staticmethod
    def _split_label_unit(label: Any) -> Tuple[str, str]:
        """
        Split a string like 'B (T)' into ('B', 'T').
        """
        if label is None or pd.isna(label):
            return "", ""

        text = str(label).strip()
        match = re.match(r"^(.*?)\s*\((.*?)\)\s*$", text)
        if match:
            quantity = match.group(1).strip()
            unit = match.group(2).strip()
            return quantity, unit

        return text, ""

    def _setup_parameters(self) -> None:
        """
        Register QCoDeS parameters for the independent field controls and the
        dependent interpolated transport-response outputs.
        """
        self.add_parameter(
            "allow_extrapolation",
            label="Allow extrapolation",
            unit="",
            get_cmd=self._get_allow_extrapolation,
            set_cmd=self._set_allow_extrapolation,
            vals=Bool(),
            docstring=(
                "Enable or disable linear extrapolation outside the tabulated "
                "magnetic-field range of each extracted series."
            ),
        )

        for series in self._series.values():
            initial_field = self._default_field_value(series)
            self._param_values[series.x_param] = initial_field
            self._param_timestamps[series.x_param] = time.time()

            self.add_parameter(
                series.x_param,
                label=f"{series.x_quantity}, {series.series_label}",
                unit=series.x_unit,
                get_cmd=lambda p=series.x_param: self._get_param_value(p),
                set_cmd=lambda value, p=series.x_param: self._set_param_value(p, value),
                vals=self._build_field_validator(series),
                docstring=(
                    f"Magnetic-field lookup coordinate for {series.series_label}. "
                    f"This controls interpolation of {series.y_param}."
                ),
            )

            self.add_parameter(
                series.y_param,
                label=f"{series.y_quantity}, {series.series_label}",
                unit=series.y_unit,
                get_cmd=lambda p=series.y_param: self._get_measurement(p),
                docstring=(
                    f"Interpolated {series.y_quantity} value for the extracted "
                    f"{series.series_label} trace."
                ),
            )

    def _build_field_validator(self, series: XYSeriesDefinition) -> Numbers:
        """
        Build a numeric validator for a field-like independent parameter.

        The bounds are based on the extracted data range with a small padding to
        permit near-edge setting and optional extrapolation.
        """
        if series.has_data:
            min_v = float(np.nanmin(series.x_data))
            max_v = float(np.nanmax(series.x_data))
            if not np.isfinite(min_v) or not np.isfinite(max_v):
                return Numbers(-30.0, 30.0)

            if np.isclose(min_v, max_v):
                padding = max(1e-6, abs(min_v) * 0.05, 0.01)
            else:
                padding = max(1e-6, (max_v - min_v) * 0.05)

            return Numbers(min_v - padding, max_v + padding)

        return Numbers(-30.0, 30.0)

    @staticmethod
    def _default_field_value(series: XYSeriesDefinition) -> float:
        """
        Choose a sensible initial field value from the extracted series.

        Preference is given to the point closest to zero field when available.
        """
        if not series.has_data:
            return 0.0

        idx = int(np.argmin(np.abs(series.x_data)))
        return float(series.x_data[idx])

    def _get_allow_extrapolation(self) -> bool:
        """
        Get the extrapolation mode.
        """
        return bool(self._allow_extrapolation)

    def _set_allow_extrapolation(self, value: Any) -> None:
        """
        Set the extrapolation mode.
        """
        self._allow_extrapolation = bool(value)

    def _get_param_value(self, param_name: str) -> float:
        """
        Return the current value of an independent control parameter.
        """
        return float(self._param_values.get(param_name, 0.0))

    def _set_param_value(self, param_name: str, value: Any) -> None:
        """
        Set an independent control parameter with optional sweep-rate checking.

        No sweep-rate limit is enforced for this device by default, but the
        mechanism is present for future extension.
        """
        numeric_value = float(value)

        if param_name in self._param_rates:
            now = time.time()
            previous_time = self._param_timestamps.get(param_name, now)
            previous_value = self._param_values.get(param_name, numeric_value)
            dt = now - previous_time
            if dt > 0:
                rate = abs(numeric_value - previous_value) / dt
                max_rate = self._param_rates[param_name]
                if rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {rate:.6g} exceeds the allowed limit "
                        f"{max_rate:.6g} for parameter '{param_name}'."
                    )
            self._param_timestamps[param_name] = now
        else:
            self._param_timestamps[param_name] = time.time()

        self._param_values[param_name] = numeric_value

    def _get_measurement(self, param_name: str) -> float:
        """
        Return an interpolated dependent measurement for the requested series.
        """
        for series in self._series.values():
            if series.y_param == param_name:
                field_value = self._param_values.get(series.x_param, 0.0)
                return self._evaluate_series(series, float(field_value))

        return float("nan")

    def _evaluate_series(self, series: XYSeriesDefinition, x_value: float) -> float:
        """
        Evaluate one extracted series at the requested x-value.
        """
        if series.has_data:
            return self._interpolate_1d(series.x_data, series.y_data, x_value)

        return self._simulate_measurement(series.series_key, x_value)

    def _interpolate_1d(self, x_data: np.ndarray, y_data: np.ndarray, x_value: float) -> float:
        """
        Interpolate a 1D series.

        Uses linear interpolation within the data range. Outside the data range,
        returns NaN unless extrapolation has been enabled.
        """
        if x_data.size == 0 or y_data.size == 0:
            return float("nan")

        if x_data.size == 1:
            return float(y_data[0])

        x_min = float(x_data[0])
        x_max = float(x_data[-1])

        if x_min <= x_value <= x_max:
            return float(np.interp(x_value, x_data, y_data))

        if not self._allow_extrapolation:
            return float("nan")

        if x_value < x_min:
            return self._linear_extrapolation(x_value, x_data[0], y_data[0], x_data[1], y_data[1])

        return self._linear_extrapolation(x_value, x_data[-2], y_data[-2], x_data[-1], y_data[-1])

    @staticmethod
    def _linear_extrapolation(x_value: float, x0: float, y0: float, x1: float, y1: float) -> float:
        """
        Linear extrapolation helper.
        """
        dx = x1 - x0
        if np.isclose(dx, 0.0):
            return float(y0)
        slope = (y1 - y0) / dx
        return float(y0 + slope * (x_value - x0))

    @staticmethod
    def _simulate_measurement(series_key: str, x_value: float) -> float:
        """
        Deterministic placeholder response used when the CSV data is unavailable.
        """
        if series_key == "series_1":
            return float(1e-8 * np.sin(0.5 * x_value) + 2e-9 * np.tanh(x_value / 5.0))

        if series_key == "black_filled_circles":
            return float(-1.5e-7 * np.exp(-(((x_value - 0.01) / 0.03) ** 2)))

        return float("nan")

    def get_idn(self) -> Dict[str, Optional[str]]:
        """
        Return a QCoDeS-style instrument identification dictionary.
        """
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: Optional[bool] = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """
        Extend the QCoDeS snapshot with data-source and parsed-series metadata.
        """
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["allow_extrapolation"] = self._allow_extrapolation

        if self._data is not None:
            snap["data_shape"] = list(self._data.shape)
            snap["data_columns"] = list(self._data.columns)

        snap["series"] = {}
        for key, series in self._series.items():
            snap["series"][key] = {
                "series_label": series.series_label,
                "x_column": series.x_column,
                "y_column": series.y_column,
                "x_param": series.x_param,
                "y_param": series.y_param,
                "raw_x_label": series.raw_x_label,
                "raw_y_label": series.raw_y_label,
                "x_quantity": series.x_quantity,
                "x_unit": series.x_unit,
                "y_quantity": series.y_quantity,
                "y_unit": series.y_unit,
                "points": int(series.x_data.size),
                "x_min": float(np.nanmin(series.x_data)) if series.has_data else None,
                "x_max": float(np.nanmax(series.x_data)) if series.has_data else None,
            }

        return snap


__all__ = ["Device_QDB_AQ95BAWIW"]

"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-S7QGOKG4H

Dataset summary:
- Figure-source CSV containing eight paired temperature/resistivity traces.
- Each trace corresponds to a device/geometry label N = 0 ... 7.
- The first CSV data rows encode units and trace labels, followed by numeric data.
- This instrument exposes both:
  1) per-trace temperature cursors and interpolated resistivity readout, and
  2) a convenient selected-trace interface using parameters N and temperature.

CSV column-to-parameter mapping:
- T (K), N=0         -> T
- rho (ohmcm), N=0   -> rho
- T (K), N=1         -> T_1
- rho (ohmcm), N=1   -> rho_1
- ...
- T (K), N=7         -> T_7
- rho (ohmcm), N=7   -> rho_7
"""

from __future__ import annotations

import re
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Enum, Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

interp1d = None

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    interp1d = None
    HAS_SCIPY = False


EXPLICIT_TRACE_COLUMN_RE = re.compile(
    r"^(?P<quantity>T|rho)\s*\((?P<unit>[^)]+)\)\s*,\s*N\s*=\s*(?P<index>\d+)\s*$",
    re.IGNORECASE,
)


class Device_QDB_S7QGOKG4H(DummyBase):
    """
    Virtual instrument for temperature-dependent resistivity curves across N = 0...7.

    The CSV contains eight independent T/rho series rather than a single rectangular grid.
    For that reason, interpolation is implemented as one 1D interpolator per trace.
    The selected-trace interface (`N`, `temperature`, `rho_selected`) uses the chosen
    trace's 1D interpolator internally.

    Exposed parameter groups:
    - Selected-trace interface:
        * N
        * temperature
        * trace_label
        * rho_selected

    - Per-trace interfaces:
        * T, rho, label_0
        * T_1, rho_1, label_1
        * ...
        * T_7, rho_7, label_7

    - Convenience aliases for trace 0:
        * T_0
        * rho_0

    Notes:
    - Resistivity is reported in ohm*cm.
    - Temperatures are reported in K.
    - Empty trailing CSV columns such as "Unnamed: 16" are ignored if they contain no
      usable numeric data.
    """

    CONTRIBUTION_ID = "QDB-S7QGOKG4H"
    DEFAULT_DATA_FILE = r".data\QDB-S7QGOKG4H_Fig2c.csv"
    DEFAULT_TEMPERATURE_UNIT = "K"
    DEFAULT_RESISTIVITY_UNIT = "ohm*cm"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the dataset path
                specified in the prompt is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._raw_wide_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None
        self._traces: Dict[int, Dict[str, Any]] = {}
        self._interpolators: Dict[int, Any] = {}
        self._available_N: List[int] = []
        self._ignored_columns: List[str] = []
        self._parameter_name_map: Dict[str, str] = {}

        self._temperature_unit = self.DEFAULT_TEMPERATURE_UNIT
        self._rho_unit = self.DEFAULT_RESISTIVITY_UNIT
        self._using_synthetic_data = False

        self._global_t_min = 0.0
        self._global_t_max = 300.0
        self._common_t_min = 0.0
        self._common_t_max = 300.0

        self._selected_N = 0
        self._selected_temperature = 0.0
        self._trace_query_temperature: Dict[int, float] = {}

        self._load_data()
        self._setup_interpolation()
        self._initialize_runtime_state()
        self._setup_parameters()

    @staticmethod
    def _is_windows_absolute_path(path_str: str) -> bool:
        """Return True if the string looks like a Windows absolute path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", path_str))

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the data file path without breaking Windows-style paths on non-Windows hosts.
        """
        path_str = str(data_file)
        candidate = Path(path_str)

        if candidate.exists():
            return candidate

        if self._is_windows_absolute_path(path_str):
            return candidate

        if candidate.is_absolute():
            return candidate

        try:
            base_dir = Path(__file__).resolve().parent
        except Exception:
            base_dir = Path.cwd()

        alt = base_dir / candidate
        return alt if alt.exists() else candidate

    @staticmethod
    def _looks_numeric(value: Any) -> bool:
        """Heuristic test for whether a CSV cell looks numeric."""
        if value is None:
            return False
        try:
            if pd.isna(value):
                return False
        except Exception:
            pass

        text = str(value).strip()
        if text == "" or text.lower() == "nan":
            return False
        try:
            float(text)
            return True
        except Exception:
            return False

    @classmethod
    def _normalize_unit(cls, unit: Any, default: str) -> str:
        """Normalize unit strings to QCoDeS-friendly forms."""
        if unit is None:
            return default
        try:
            if pd.isna(unit):
                return default
        except Exception:
            pass

        text = str(unit).strip()
        if text == "" or text.lower() == "nan":
            return default

        mapping = {
            "k": "K",
            "kelvin": "K",
            "ohmcm": "ohm*cm",
            "ohm cm": "ohm*cm",
            "ohm*cm": "ohm*cm",
            "Ωcm": "ohm*cm",
            "ωcm": "ohm*cm",
        }
        return mapping.get(text.lower(), text)

    @classmethod
    def _extract_explicit_trace_columns(
        cls, columns: Sequence[str]
    ) -> Tuple[List[Tuple[int, str, str]], Optional[str], Optional[str]]:
        """Extract explicit per-trace `T (...) , N=i` / `rho (...) , N=i` column pairs."""
        grouped_columns: Dict[int, Dict[str, Tuple[str, str]]] = {}

        for column in columns:
            column_name = str(column).strip()
            match = EXPLICIT_TRACE_COLUMN_RE.match(column_name)
            if match is None:
                continue

            quantity = match.group("quantity").lower()
            unit = match.group("unit").strip()
            index = int(match.group("index"))
            grouped_columns.setdefault(index, {})[quantity] = (column_name, unit)

        if not grouped_columns:
            return [], None, None

        trace_columns: List[Tuple[int, str, str]] = []
        temperature_unit: Optional[str] = None
        rho_unit: Optional[str] = None

        for index in sorted(grouped_columns):
            pair = grouped_columns[index]
            if "t" not in pair or "rho" not in pair:
                return [], None, None

            t_col, t_unit = pair["t"]
            rho_col, rho_unit_candidate = pair["rho"]
            trace_columns.append((index, t_col, rho_col))

            if temperature_unit is None:
                temperature_unit = t_unit
            if rho_unit is None:
                rho_unit = rho_unit_candidate

        return trace_columns, temperature_unit, rho_unit

    def _load_data(self) -> None:
        """
        Load and parse the CSV.

        If the CSV is unavailable or cannot be parsed, synthetic fallback traces are created
        so that the instrument remains usable.
        """
        try:
            raw = pd.read_csv(self.data_file, dtype=str)
            self._raw_wide_data = raw
            self._parse_raw_data(raw)
            self._using_synthetic_data = False
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Falling back to synthetic data.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()
        except Exception as exc:
            warnings.warn(
                f"Failed to load/parse {self.data_file}: {exc}. Falling back to synthetic data.",
                RuntimeWarning,
            )
            self._build_synthetic_dataset()

    def _parse_raw_data(self, raw: pd.DataFrame) -> None:
        """Parse the figure-source table into per-trace numeric arrays."""
        if raw.empty:
            raise ValueError("CSV is empty.")

        explicit_trace_columns, explicit_temperature_unit, explicit_rho_unit = (
            self._extract_explicit_trace_columns(list(raw.columns))
        )
        using_explicit_headers = bool(explicit_trace_columns)
        data_start = 0

        # Identify paired T/rho columns.
        trace_columns: List[Tuple[int, str, str]] = []
        if using_explicit_headers:
            trace_columns = explicit_trace_columns
            self._temperature_unit = self._normalize_unit(
                explicit_temperature_unit, self.DEFAULT_TEMPERATURE_UNIT
            )
            self._rho_unit = self._normalize_unit(explicit_rho_unit, self.DEFAULT_RESISTIVITY_UNIT)
            data_start = 0
        else:
            idx = 0
            while True:
                t_col = "T" if idx == 0 else f"T.{idx}"
                rho_col = "rho" if idx == 0 else f"rho.{idx}"
                if t_col in raw.columns and rho_col in raw.columns:
                    trace_columns.append((idx, t_col, rho_col))
                    idx += 1
                else:
                    break

        if not trace_columns:
            raise ValueError("No T/rho trace column pairs were found.")

        used_columns = {col for _, t_col, rho_col in trace_columns for col in (t_col, rho_col)}
        self._ignored_columns = [col for col in raw.columns if col not in used_columns]

        if not using_explicit_headers:
            # Detect metadata rows in the legacy figure-export layout.
            units_row = raw.iloc[0] if len(raw) > 0 else None
            labels_row = raw.iloc[1] if len(raw) > 1 else None

            if units_row is not None:
                non_numeric_in_first_row = 0
                checked_cells = 0
                for _, t_col, rho_col in trace_columns:
                    for col in (t_col, rho_col):
                        val = units_row.get(col)
                        if val is None:
                            continue
                        try:
                            if pd.isna(val):
                                continue
                        except Exception:
                            pass
                        checked_cells += 1
                        if not self._looks_numeric(val):
                            non_numeric_in_first_row += 1
                if checked_cells > 0 and non_numeric_in_first_row >= max(1, checked_cells // 2):
                    data_start = 1
                    self._temperature_unit = self._normalize_unit(
                        units_row.get(trace_columns[0][1]), self.DEFAULT_TEMPERATURE_UNIT
                    )
                    self._rho_unit = self._normalize_unit(
                        units_row.get(trace_columns[0][2]), self.DEFAULT_RESISTIVITY_UNIT
                    )

            if labels_row is not None:
                non_numeric_rho_labels = 0
                for _, _, rho_col in trace_columns:
                    val = labels_row.get(rho_col)
                    if isinstance(val, str) and val.strip() and not self._looks_numeric(val):
                        non_numeric_rho_labels += 1
                if non_numeric_rho_labels >= max(1, len(trace_columns) // 2):
                    data_start = max(data_start, 2)

        # Build trace dictionary.
        self._traces = {}
        long_records: List[Dict[str, Any]] = []

        for trace_index, t_col, rho_col in trace_columns:
            label = f"N = {trace_index}"
            if not using_explicit_headers and len(raw) > 1:
                maybe_label = raw.iloc[1].get(rho_col)
                if isinstance(maybe_label, str) and maybe_label.strip():
                    label = maybe_label.strip()

            numeric_block = raw.iloc[data_start:, :].copy()
            t_vals = pd.to_numeric(numeric_block[t_col], errors="coerce")
            rho_vals = pd.to_numeric(numeric_block[rho_col], errors="coerce")

            pair_df = pd.DataFrame({"T": t_vals, "rho": rho_vals}).dropna()
            if pair_df.empty:
                continue

            # Merge duplicate temperature points to keep interpolation well-defined.
            pair_df = (
                pair_df.groupby("T", as_index=False, sort=True)["rho"].mean().reset_index(drop=True)
            )
            pair_df = pair_df.iloc[np.argsort(np.asarray(pair_df["T"], dtype=float))].reset_index(
                drop=True
            )

            T = pair_df["T"].to_numpy(dtype=float)
            rho = pair_df["rho"].to_numpy(dtype=float)

            if T.size == 0 or rho.size == 0:
                continue

            self._traces[trace_index] = {
                "label": label,
                "T": T,
                "rho": rho,
                "t_min": float(np.min(T)),
                "t_max": float(np.max(T)),
                "num_points": int(T.size),
                "source_columns": (t_col, rho_col),
            }

            self._parameter_name_map[t_col] = "T" if trace_index == 0 else f"T_{trace_index}"
            self._parameter_name_map[rho_col] = "rho" if trace_index == 0 else f"rho_{trace_index}"

            for t_val, rho_val in zip(T, rho):
                long_records.append(
                    {
                        "N": trace_index,
                        "label": label,
                        "T": float(t_val),
                        "rho": float(rho_val),
                    }
                )

        if not self._traces:
            raise ValueError("No usable numeric trace data were extracted from the CSV.")

        self._available_N = sorted(self._traces.keys())
        self._data = pd.DataFrame.from_records(long_records)

        self._global_t_min = float(min(self._traces[n]["t_min"] for n in self._available_N))
        self._global_t_max = float(max(self._traces[n]["t_max"] for n in self._available_N))
        self._common_t_min = float(max(self._traces[n]["t_min"] for n in self._available_N))
        self._common_t_max = float(min(self._traces[n]["t_max"] for n in self._available_N))

    def _build_synthetic_dataset(self) -> None:
        """Create a synthetic fallback dataset if the CSV is unavailable."""
        self._temperature_unit = self.DEFAULT_TEMPERATURE_UNIT
        self._rho_unit = self.DEFAULT_RESISTIVITY_UNIT
        self._using_synthetic_data = True
        self._raw_wide_data = None
        self._ignored_columns = []
        self._parameter_name_map = {}

        self._traces = {}
        long_records: List[Dict[str, Any]] = []

        temperatures = np.linspace(2.0, 300.0, 400)

        for n in range(8):
            # A simple smooth family of curves with slight trace-dependent offsets/slopes.
            base = 8.85e-6 + n * 2.2e-8
            slope = (2.5e-8 + n * 1.5e-10) * (temperatures - 2.0)
            low_t_feature = 2.5e-7 * np.exp(-(temperatures - 2.0) / 22.0)
            curvature = (1.2e-10 + n * 1.0e-12) * (temperatures - 2.0) ** 2
            rho = base + slope + low_t_feature + curvature

            self._traces[n] = {
                "label": f"N = {n}",
                "T": temperatures.copy(),
                "rho": rho.copy(),
                "t_min": float(np.min(temperatures)),
                "t_max": float(np.max(temperatures)),
                "num_points": int(temperatures.size),
                "source_columns": ("T" if n == 0 else f"T.{n}", "rho" if n == 0 else f"rho.{n}"),
            }

            t_col = "T" if n == 0 else f"T.{n}"
            rho_col = "rho" if n == 0 else f"rho.{n}"
            self._parameter_name_map[t_col] = "T" if n == 0 else f"T_{n}"
            self._parameter_name_map[rho_col] = "rho" if n == 0 else f"rho_{n}"

            for t_val, rho_val in zip(temperatures, rho):
                long_records.append(
                    {
                        "N": n,
                        "label": f"N = {n}",
                        "T": float(t_val),
                        "rho": float(rho_val),
                    }
                )

        self._available_N = sorted(self._traces.keys())
        self._data = pd.DataFrame.from_records(long_records)

        self._global_t_min = float(np.min(temperatures))
        self._global_t_max = float(np.max(temperatures))
        self._common_t_min = self._global_t_min
        self._common_t_max = self._global_t_max

    def _setup_interpolation(self) -> None:
        """Create one 1D interpolator per trace."""
        self._interpolators = {}

        for n in self._available_N:
            T = self._traces[n]["T"]
            rho = self._traces[n]["rho"]

            if T.size == 0:
                self._interpolators[n] = None
                continue

            if T.size == 1:
                self._interpolators[n] = ("single_point", float(T[0]), float(rho[0]))
                continue

            if HAS_SCIPY:
                assert interp1d is not None
                self._interpolators[n] = interp1d(
                    T,
                    rho,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
            else:
                self._interpolators[n] = ("numpy_interp", T.copy(), rho.copy())

    def _initialize_runtime_state(self) -> None:
        """Initialize selected trace and per-trace cursor temperatures."""
        if not self._available_N:
            raise RuntimeError("No traces are available to initialize runtime state.")

        self._trace_query_temperature = {}
        for n in self._available_N:
            default_t = float(self._traces[n]["T"][0])
            self._trace_query_temperature[n] = default_t

        self._selected_N = int(self._available_N[0])
        self._selected_temperature = self._trace_query_temperature[self._selected_N]

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "N",
            label="Device/geometry label N",
            get_cmd=self._get_selected_N,
            set_cmd=self._set_selected_N,
            vals=Enum(*self._available_N),
        )

        self.add_parameter(
            "temperature",
            label="Selected trace temperature",
            unit=self._temperature_unit,
            get_cmd=self._get_selected_temperature,
            set_cmd=self._set_selected_temperature,
            vals=Numbers(self._global_t_min, self._global_t_max),
        )

        self.add_parameter(
            "trace_label",
            label="Selected trace label",
            get_cmd=self._get_selected_label,
        )

        self.add_parameter(
            "rho_selected",
            label="Selected trace resistivity",
            unit=self._rho_unit,
            get_cmd=self._get_selected_rho,
        )

        self.add_parameter(
            "trace_count",
            label="Number of available traces",
            get_cmd=lambda: int(len(self._available_N)),
        )

        self.add_parameter(
            "data_points",
            label="Total number of numeric data points",
            get_cmd=lambda: int(0 if self._data is None else len(self._data)),
        )

        self.add_parameter(
            "temperature_min",
            label="Global minimum temperature",
            unit=self._temperature_unit,
            get_cmd=lambda: float(self._global_t_min),
        )

        self.add_parameter(
            "temperature_max",
            label="Global maximum temperature",
            unit=self._temperature_unit,
            get_cmd=lambda: float(self._global_t_max),
        )

        self.add_parameter(
            "common_temperature_min",
            label="Common minimum temperature across all traces",
            unit=self._temperature_unit,
            get_cmd=lambda: float(self._common_t_min),
        )

        self.add_parameter(
            "common_temperature_max",
            label="Common maximum temperature across all traces",
            unit=self._temperature_unit,
            get_cmd=lambda: float(self._common_t_max),
        )

        for n in self._available_N:
            temp_name = "T" if n == 0 else f"T_{n}"
            rho_name = "rho" if n == 0 else f"rho_{n}"
            label_name = f"label_{n}"

            t_min = float(self._traces[n]["t_min"])
            t_max = float(self._traces[n]["t_max"])
            trace_label = self._traces[n]["label"]

            self.add_parameter(
                temp_name,
                label=f"Temperature cursor ({trace_label})",
                unit=self._temperature_unit,
                get_cmd=lambda idx=n: self._get_trace_temperature(idx),
                set_cmd=lambda value, idx=n: self._set_trace_temperature(idx, value),
                vals=Numbers(t_min, t_max),
            )

            self.add_parameter(
                rho_name,
                label=f"Resistivity ({trace_label})",
                unit=self._rho_unit,
                get_cmd=lambda idx=n: self._get_trace_rho(idx),
            )

            self.add_parameter(
                label_name,
                label=f"Trace label ({n})",
                get_cmd=lambda idx=n: self._get_label_for_trace(idx),
            )

        # Convenience aliases for trace 0 so both T/rho and T_0/rho_0 are available.
        if 0 in self._available_N:
            self.add_parameter(
                "T_0",
                label="Temperature cursor (N = 0 alias)",
                unit=self._temperature_unit,
                get_cmd=lambda: self._get_trace_temperature(0),
                set_cmd=lambda value: self._set_trace_temperature(0, value),
                vals=Numbers(float(self._traces[0]["t_min"]), float(self._traces[0]["t_max"])),
            )

            self.add_parameter(
                "rho_0",
                label="Resistivity (N = 0 alias)",
                unit=self._rho_unit,
                get_cmd=lambda: self._get_trace_rho(0),
            )

    def _validate_trace_temperature(self, n: int, value: float) -> float:
        """Validate a temperature against the selected trace's available range."""
        try:
            temp = float(value)
        except Exception as exc:
            raise ValueError(f"Temperature must be numeric, got {value!r}.") from exc

        if not np.isfinite(temp):
            raise ValueError("Temperature must be finite.")

        if n not in self._traces:
            raise ValueError(f"Trace N={n} is not available.")

        t_min = float(self._traces[n]["t_min"])
        t_max = float(self._traces[n]["t_max"])

        if temp < t_min or temp > t_max:
            raise ValueError(
                f"Temperature {temp} K is outside the available range for N={n}: "
                f"[{t_min}, {t_max}] K."
            )
        return temp

    def _get_selected_N(self) -> int:
        """Return the selected trace index."""
        return int(self._selected_N)

    def _set_selected_N(self, value: int) -> None:
        """Set the selected trace index and synchronize the selected temperature cursor."""
        try:
            n = int(value)
        except Exception as exc:
            raise ValueError(f"N must be an integer-like value, got {value!r}.") from exc

        if n not in self._traces:
            raise ValueError(f"Trace N={n} is not available. Available N: {self._available_N}")

        self._selected_N = n
        self._selected_temperature = float(self._trace_query_temperature[n])

    def _get_selected_temperature(self) -> float:
        """Return the selected-trace temperature cursor."""
        return float(self._selected_temperature)

    def _set_selected_temperature(self, value: float) -> None:
        """
        Set the selected-trace temperature cursor.

        This also updates the per-trace cursor for the currently selected N.
        """
        temp = self._validate_trace_temperature(self._selected_N, value)
        self._selected_temperature = temp
        self._trace_query_temperature[self._selected_N] = temp

    def _get_selected_label(self) -> str:
        """Return the label of the selected trace."""
        return str(self._traces[self._selected_N]["label"])

    def _get_label_for_trace(self, n: int) -> str:
        """Return the label string for a given trace."""
        return str(self._traces[n]["label"])

    def _get_trace_temperature(self, n: int) -> float:
        """Return the temperature cursor for a specific trace."""
        return float(self._trace_query_temperature[n])

    def _set_trace_temperature(self, n: int, value: float) -> None:
        """
        Set the temperature cursor for a specific trace.

        If that trace is currently selected through `N`, the selected-trace temperature
        is synchronized as well.
        """
        temp = self._validate_trace_temperature(n, value)
        self._trace_query_temperature[n] = temp
        if n == self._selected_N:
            self._selected_temperature = temp

    def _interpolate_trace(self, n: int, temperature: float) -> float:
        """
        Evaluate the interpolated resistivity for trace `n` at the given temperature.
        Returns NaN if interpolation is not possible or temperature is out of range.
        """
        if n not in self._traces:
            return float("nan")

        t_min = float(self._traces[n]["t_min"])
        t_max = float(self._traces[n]["t_max"])
        if temperature < t_min or temperature > t_max:
            return float("nan")

        interp_obj = self._interpolators.get(n)
        if interp_obj is None:
            return float("nan")

        if isinstance(interp_obj, tuple):
            kind = interp_obj[0]

            if kind == "single_point":
                point_t = interp_obj[1]
                point_rho = interp_obj[2]
                return (
                    float(point_rho)
                    if np.isclose(float(temperature), float(point_t))
                    else float("nan")
                )

            if kind == "numpy_interp":
                T = interp_obj[1]
                rho = interp_obj[2]
                return float(np.interp(float(temperature), T, rho))

            return float("nan")

        val = interp_obj(float(temperature))
        try:
            val = np.asarray(val).reshape(-1)[0]
        except Exception:
            pass

        return float(val) if np.isfinite(val) else float("nan")

    def _get_trace_rho(self, n: int) -> float:
        """Return interpolated resistivity for trace `n` at its current cursor temperature."""
        temp = float(self._trace_query_temperature[n])
        return self._interpolate_trace(n, temp)

    def _get_selected_rho(self) -> float:
        """Return interpolated resistivity for the currently selected trace and temperature."""
        return self._interpolate_trace(self._selected_N, self._selected_temperature)

    def get_trace(self, n: int) -> Dict[str, Any]:
        """
        Return a copy of the raw numeric arrays and metadata for a trace.

        Args:
            n: Trace index.

        Returns:
            Dictionary containing label, temperature array, resistivity array, and units.
        """
        if n not in self._traces:
            raise ValueError(f"Trace N={n} is not available. Available N: {self._available_N}")

        trace = self._traces[n]
        return {
            "N": int(n),
            "label": str(trace["label"]),
            "T": np.array(trace["T"], copy=True),
            "rho": np.array(trace["rho"], copy=True),
            "temperature_unit": self._temperature_unit,
            "rho_unit": self._rho_unit,
            "t_min": float(trace["t_min"]),
            "t_max": float(trace["t_max"]),
            "num_points": int(trace["num_points"]),
        }

    def get_all_traces(self) -> Dict[int, Dict[str, Any]]:
        """Return raw numeric arrays and metadata for all traces."""
        return {n: self.get_trace(n) for n in self._available_N}

    def compare_at_temperature(self, temperature: float) -> Dict[int, float]:
        """
        Evaluate all traces at a common temperature.

        Traces that do not cover the requested temperature return NaN.
        """
        temp = float(temperature)
        return {n: self._interpolate_trace(n, temp) for n in self._available_N}

    def get_common_temperature_window(self) -> Tuple[float, float]:
        """Return the overlap temperature window across all loaded traces."""
        return float(self._common_t_min), float(self._common_t_max)

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return standard instrument identification information."""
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
        """Extend the QCoDeS snapshot with dataset-specific metadata."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["using_synthetic_data"] = bool(self._using_synthetic_data)
        snap["has_data"] = self._data is not None
        snap["available_N"] = list(self._available_N)
        snap["trace_labels"] = {int(n): str(self._traces[n]["label"]) for n in self._available_N}
        snap["temperature_unit"] = self._temperature_unit
        snap["rho_unit"] = self._rho_unit
        snap["temperature_range"] = {
            "global_min": float(self._global_t_min),
            "global_max": float(self._global_t_max),
            "common_min": float(self._common_t_min),
            "common_max": float(self._common_t_max),
        }
        snap["ignored_columns"] = list(self._ignored_columns)
        snap["parameter_name_map"] = dict(self._parameter_name_map)
        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
        return snap

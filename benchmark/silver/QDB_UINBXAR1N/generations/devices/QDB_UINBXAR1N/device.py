"""
Auto-generated QCoDeS virtual instrument for
QDB-UINBXAR1N.

This instrument models spin-resolved moiré-band energies extracted from a
selector-style CSV file. The CSV is organized as side-by-side tables for:

- E = 0 mV/nm, spin up and spin down
- E = 100 mV/nm, spin up
- E = 100 mV/nm, spin down

The table structure is interpreted as 1D traces versus a high-symmetry k-path
coordinate along γ-κ-m-κ'-γ, with energies reported in meV.
"""

from __future__ import annotations

import time
import warnings
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Enum, Ints, Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_UINBXAR1N(DummyBase):
    """
    Virtual QCoDeS instrument for spin-resolved moiré-band energies.

    The underlying CSV appears to contain post-processed band-structure data for
    a dual-gated twisted-bilayer WSe2 analysis workflow. The independent axis is
    interpreted as a dimensionless coordinate/index along the high-symmetry
    path γ-κ-m-κ'-γ, and the dependent quantities are moiré-band energies in meV.

    Exposed interfaces:
    - Direct table parameters for E=0 and E=100 mV/nm traces
    - A selector interface using common k-path, electric field, band index, and spin
    - Derived comparison parameters quantifying field-induced shifts and spin splitting
    """

    DEFAULT_DATA_FILE = r".data\QDB-UINBXAR1N_panel_b.csv"

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        use_fallback_if_missing: bool = True,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. Defaults to the provided
                contribution data path.
            use_fallback_if_missing: If True, build a small internal fallback
                dataset when the CSV is unavailable or cannot be parsed.
            **kwargs: Forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self._param_values: Dict[str, Any] = {}
        self._param_timestamps: Dict[str, float] = {}

        self._raw_data: Optional[pd.DataFrame] = None
        self._using_fallback_data: bool = False

        # Parsed series: key -> (x_array, y_array)
        self._series: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        # Interpolators: key -> callable(x) -> y
        self._interpolators: Dict[str, Callable[[float], float]] = {}

        # Range bookkeeping for validators
        self._k_range_e0: Tuple[float, float] = (0.0, 1.0)
        self._k_range_e100: Tuple[float, float] = (0.0, 1.0)
        self._k_range_common: Tuple[float, float] = (0.0, 1.0)

        if data_file is None:
            data_file = self.DEFAULT_DATA_FILE
        self.data_file = self._resolve_data_path(data_file)

        self._load_data(use_fallback_if_missing=use_fallback_if_missing)
        self._compute_ranges()
        self._build_interpolators()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and parsing
    # -------------------------------------------------------------------------

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve a user-supplied path while preserving Windows-style absolute paths.
        """
        raw = str(data_file)
        is_windows_absolute = len(raw) >= 2 and raw[1] == ":"
        if Path(raw).is_absolute() or is_windows_absolute:
            return Path(raw)
        return Path(raw).expanduser().resolve()

    def _load_data(self, use_fallback_if_missing: bool = True) -> None:
        """
        Load and parse the CSV file.

        The source CSV is a selector-style table with metadata rows embedded in
        the first two data rows. Numeric rows are extracted column-by-column.
        """
        load_error: Optional[Exception] = None

        for encoding in ("utf-8-sig", "utf-8", "latin1"):
            try:
                self._raw_data = pd.read_csv(self.data_file, dtype=str, encoding=encoding)
                break
            except FileNotFoundError as exc:
                load_error = exc
                self._raw_data = None
                break
            except Exception as exc:
                load_error = exc
                self._raw_data = None

        if self._raw_data is not None:
            try:
                if self._looks_like_normalized_dataframe(self._raw_data):
                    self._parse_normalized_csv(self._raw_data)
                else:
                    self._parse_selector_style_csv(self._raw_data)
            except Exception as exc:
                load_error = exc
                warnings.warn(
                    f"Failed to parse CSV structure from {self.data_file}: {exc}.",
                    RuntimeWarning,
                )

        if not self._series:
            if use_fallback_if_missing:
                warnings.warn(
                    f"Using fallback internal data because the CSV file could not be "
                    f"loaded or parsed from {self.data_file}. Last error: {load_error}",
                    RuntimeWarning,
                )
                self._build_fallback_data()
            else:
                warnings.warn(
                    f"No usable data available from {self.data_file}. "
                    f"Dependent parameters will return NaN.",
                    RuntimeWarning,
                )

        # If spin-down traces are missing but spin-up exists, mirror them.
        self._fill_missing_series_from_available_data()

    def _parse_selector_style_csv(self, df: pd.DataFrame) -> None:
        """
        Parse the expected side-by-side selector-style CSV layout.

        Expected columns resemble:
        - "E = 0 mV/nm, spin up and spin down"
        - "Unnamed: 1" -> 1st moire band at E=0
        - "Unnamed: 2" -> 2nd moire band at E=0
        - "Unnamed: 5" -> k-path for E=100
        - "E = 100 mV/nm, spin up " -> 1st moire band
        - "Unnamed: 7" -> 2nd moire band
        - "E = 100 mV/nm, spin down " -> 1st moire band
        - "Unnamed: 9" -> 2nd moire band
        """
        df = df.copy()
        df.columns = [str(col).strip() for col in df.columns]
        cols = list(df.columns)

        # Heuristic column discovery
        e0_path_col = self._find_column(cols, required_substrings=("e0mvnm",))
        e100_up_band1_col = self._find_column(cols, required_substrings=("e100mvnm", "spinup"))
        e100_down_band1_col = self._find_column(cols, required_substrings=("e100mvnm", "spindown"))

        if e0_path_col is None and len(cols) >= 1:
            e0_path_col = cols[0]
        if e100_up_band1_col is None and len(cols) >= 7:
            e100_up_band1_col = cols[6]
        if e100_down_band1_col is None and len(cols) >= 9:
            e100_down_band1_col = cols[8]

        e0_idx = cols.index(e0_path_col) if e0_path_col in cols else 0
        e100_up_idx = cols.index(e100_up_band1_col) if e100_up_band1_col in cols else 6
        e100_down_idx = cols.index(e100_down_band1_col) if e100_down_band1_col in cols else 8

        e0_band1_col = cols[e0_idx + 1] if e0_idx + 1 < len(cols) else None
        e0_band2_col = cols[e0_idx + 2] if e0_idx + 2 < len(cols) else None

        e100_path_col = cols[e100_up_idx - 1] if e100_up_idx - 1 >= 0 else None
        if e100_path_col is None and len(cols) >= 6:
            e100_path_col = cols[5]

        e100_up_band2_col = cols[e100_up_idx + 1] if e100_up_idx + 1 < len(cols) else None
        e100_down_band2_col = cols[e100_down_idx + 1] if e100_down_idx + 1 < len(cols) else None

        # If the E=100 path column is absent or unusable, re-use the E=0 path column.
        candidate_mappings = {
            "e0_band1": (e0_path_col, e0_band1_col),
            "e0_band2": (e0_path_col, e0_band2_col),
            "e100_up_band1": (e100_path_col or e0_path_col, e100_up_band1_col),
            "e100_up_band2": (e100_path_col or e0_path_col, e100_up_band2_col),
            "e100_down_band1": (e100_path_col or e0_path_col, e100_down_band1_col),
            "e100_down_band2": (e100_path_col or e0_path_col, e100_down_band2_col),
        }

        for series_key, (x_col, y_col) in candidate_mappings.items():
            if x_col is None or y_col is None or x_col not in df.columns or y_col not in df.columns:
                continue

            parsed = self._extract_numeric_series(df[x_col], df[y_col])
            if parsed is not None:
                self._series[series_key] = parsed

        if not self._series:
            raise ValueError("No numeric series could be extracted from the CSV.")

    def _looks_like_normalized_dataframe(self, df: pd.DataFrame) -> bool:
        """Return True when the CSV already has explicit machine-readable columns."""
        normalized_cols = {self._normalize_text(col) for col in df.columns}
        required = {
            "kpath",
            "energy1stmoirebande0",
            "energy2ndmoirebande0",
            "energy1stmoirebande100spinup",
            "energy2ndmoirebande100spinup",
            "energy1stmoirebande100spindown",
            "energy2ndmoirebande100spindown",
        }
        return required.issubset(normalized_cols)

    def _parse_normalized_csv(self, df: pd.DataFrame) -> None:
        """Parse the strict wide-format CSV contract keyed by `k_path`."""
        df = df.copy()
        df.columns = [str(col).strip() for col in df.columns]

        k_path_col = self._find_column(df.columns.tolist(), required_substrings=("kpath",))
        if k_path_col is None:
            raise ValueError("Normalized CSV is missing `k_path`.")

        mappings = {
            "e0_band1": ("energy", "1st", "moire", "band", "e0"),
            "e0_band2": ("energy", "2nd", "moire", "band", "e0"),
            "e100_up_band1": ("energy", "1st", "moire", "band", "e100", "spin", "up"),
            "e100_up_band2": ("energy", "2nd", "moire", "band", "e100", "spin", "up"),
            "e100_down_band1": ("energy", "1st", "moire", "band", "e100", "spin", "down"),
            "e100_down_band2": ("energy", "2nd", "moire", "band", "e100", "spin", "down"),
        }

        for series_key, substrings in mappings.items():
            y_col = self._find_column(df.columns.tolist(), required_substrings=substrings)
            if y_col is None:
                continue
            parsed = self._extract_numeric_series(df[k_path_col], df[y_col])
            if parsed is not None:
                self._series[series_key] = parsed

        if not self._series:
            raise ValueError("No usable normalized band-energy columns were found.")

    def _find_column(
        self,
        columns: list[str],
        required_substrings: Tuple[str, ...],
    ) -> Optional[str]:
        """
        Find a column whose normalized name contains all required substrings.
        """
        normalized = {col: self._normalize_text(col) for col in columns}
        for col in columns:
            norm = normalized[col]
            if all(sub in norm for sub in required_substrings):
                return col
        return None

    def _normalize_text(self, text: Any) -> str:
        """
        Normalize text for heuristic matching.
        """
        s = "" if text is None else str(text)
        s = s.strip().lower().replace("\ufeff", "")
        return "".join(ch for ch in s if ch.isalnum())

    def _coerce_numeric(self, series: pd.Series) -> np.ndarray:
        """
        Convert a pandas Series of strings to float values, coercing non-numeric
        entries to NaN. Handles common spreadsheet artifacts.
        """
        cleaned = (
            series.astype(str)
            .str.strip()
            .str.replace("\u2212", "-", regex=False)
            .str.replace(",", "", regex=False)
            .replace({"nan": np.nan, "None": np.nan, "": np.nan})
        )
        return pd.to_numeric(cleaned, errors="coerce").to_numpy(dtype=float)

    def _extract_numeric_series(
        self,
        x_series: pd.Series,
        y_series: pd.Series,
    ) -> Optional[Tuple[np.ndarray, np.ndarray]]:
        """
        Convert raw table columns into a clean numeric 1D series.

        Non-numeric rows, such as band labels and unit labels, are discarded.
        Duplicate x-values are averaged.
        """
        x = self._coerce_numeric(x_series)
        y = self._coerce_numeric(y_series)

        mask = np.isfinite(x) & np.isfinite(y)
        x = x[mask]
        y = y[mask]

        if x.size == 0 or y.size == 0:
            return None

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        if np.unique(x).size != x.size:
            df_xy = pd.DataFrame({"x": x, "y": y}).groupby("x", as_index=False).mean()
            x = df_xy["x"].to_numpy(dtype=float)
            y = df_xy["y"].to_numpy(dtype=float)

        return x.astype(float), y.astype(float)

    def _fill_missing_series_from_available_data(self) -> None:
        """
        Mirror or infer missing series when it is reasonable to do so.

        The sample data suggests the E=100 spin-up and spin-down entries may be
        identical. If one channel is missing, mirror the other to keep the
        selector interface usable.
        """
        mirror_pairs = (
            ("e100_down_band1", "e100_up_band1"),
            ("e100_down_band2", "e100_up_band2"),
            ("e100_up_band1", "e100_down_band1"),
            ("e100_up_band2", "e100_down_band2"),
        )
        for target, source in mirror_pairs:
            if target not in self._series and source in self._series:
                x_src, y_src = self._series[source]
                self._series[target] = (x_src.copy(), y_src.copy())

    def _build_fallback_data(self) -> None:
        """
        Create a small internal fallback dataset.

        The fallback respects the qualitative behavior implied by the provided
        sample rows: the E=100 first-band energies are lower than at E=0, while
        spin-up and spin-down at E=100 are identical.
        """
        self._using_fallback_data = True

        x = np.array([0.00, 0.25, 0.50, 0.75, 1.00], dtype=float)

        self._series = {
            "e0_band1": (
                x,
                np.array([-46.08, -44.90, -43.20, -44.10, -45.30], dtype=float),
            ),
            "e0_band2": (
                x,
                np.array([-86.23, -84.60, -82.90, -83.80, -85.10], dtype=float),
            ),
            "e100_up_band1": (
                x,
                np.array([-55.42, -53.90, -52.10, -53.00, -54.20], dtype=float),
            ),
            "e100_up_band2": (
                x,
                np.array([-73.92, -72.60, -71.10, -71.90, -73.10], dtype=float),
            ),
            "e100_down_band1": (
                x,
                np.array([-55.42, -53.90, -52.10, -53.00, -54.20], dtype=float),
            ),
            "e100_down_band2": (
                x,
                np.array([-73.92, -72.60, -71.10, -71.90, -73.10], dtype=float),
            ),
        }

    def _compute_ranges(self) -> None:
        """
        Compute k-path ranges for E=0, E=100, and the common overlap.
        """
        self._k_range_e0 = self._intersection_range(("e0_band1", "e0_band2"))
        self._k_range_e100 = self._intersection_range(
            ("e100_up_band1", "e100_up_band2", "e100_down_band1", "e100_down_band2")
        )
        self._k_range_common = self._intersection_of_ranges(self._k_range_e0, self._k_range_e100)

    def _intersection_range(self, series_keys: Tuple[str, ...]) -> Tuple[float, float]:
        """
        Compute the overlap range of a collection of series.
        """
        arrays = [self._series[key][0] for key in series_keys if key in self._series]
        if not arrays:
            return (0.0, 1.0)

        low = max(float(np.nanmin(arr)) for arr in arrays)
        high = min(float(np.nanmax(arr)) for arr in arrays)

        if not np.isfinite(low) or not np.isfinite(high):
            return (0.0, 1.0)

        if low > high:
            low = min(float(np.nanmin(arr)) for arr in arrays)
            high = max(float(np.nanmax(arr)) for arr in arrays)

        return (low, high)

    def _intersection_of_ranges(
        self,
        range_a: Tuple[float, float],
        range_b: Tuple[float, float],
    ) -> Tuple[float, float]:
        """
        Compute the overlap of two ranges. If no overlap exists, use the union.
        """
        low = max(range_a[0], range_b[0])
        high = min(range_a[1], range_b[1])

        if not np.isfinite(low) or not np.isfinite(high):
            return (0.0, 1.0)

        if low > high:
            return (min(range_a[0], range_b[0]), max(range_a[1], range_b[1]))
        return (low, high)

    def _build_interpolators(self) -> None:
        """
        Build 1D interpolators for all available series.
        """
        self._interpolators = {}
        for key, (x, y) in self._series.items():
            self._interpolators[key] = self._make_1d_interpolator(x, y)

    def _make_1d_interpolator(self, x: np.ndarray, y: np.ndarray) -> Callable[[float], float]:
        """
        Create a scalar 1D interpolator. Falls back to numpy if scipy is absent.
        """
        x = np.asarray(x, dtype=float)
        y = np.asarray(y, dtype=float)

        if x.size == 0 or y.size == 0:
            return lambda q: float("nan")

        if x.size == 1:
            y0 = float(y[0])
            return lambda q, y0=y0: y0

        if HAS_SCIPY:
            f = interp1d(
                x,
                y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

            def _interp(query: float, f=f) -> float:
                value = f(float(query))
                arr = np.asarray(value, dtype=float).reshape(-1)
                return float(arr[0]) if arr.size else float("nan")

            return _interp

        def _interp_numpy(query: float, x=x, y=y) -> float:
            return float(np.interp(float(query), x, y, left=np.nan, right=np.nan))

        return _interp_numpy

    # -------------------------------------------------------------------------
    # Parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """
        Add QCoDeS parameters.
        """
        mid_common = 0.5 * (self._k_range_common[0] + self._k_range_common[1])
        mid_e0 = 0.5 * (self._k_range_e0[0] + self._k_range_e0[1])
        mid_e100 = 0.5 * (self._k_range_e100[0] + self._k_range_e100[1])

        self._init_state_param("k_path", mid_common)
        self._init_state_param("k_path_e0", mid_e0)
        self._init_state_param("k_path_e100", mid_e100)
        self._init_state_param("electric_field_mV_per_nm", 0.0)
        self._init_state_param("moire_band", 1)
        self._init_state_param("spin_state", "combined")

        # Common selector path
        self.add_parameter(
            "k_path",
            label="Common k-path coordinate",
            unit="1",
            get_cmd=lambda: self._get_state_param("k_path"),
            set_cmd=self._set_k_path,
            vals=Numbers(*self._safe_validator_range(self._k_range_common)),
        )

        # Direct table control parameters
        self.add_parameter(
            "k_path_e0",
            label="k-path coordinate for E = 0 mV/nm table",
            unit="1",
            get_cmd=lambda: self._get_state_param("k_path_e0"),
            set_cmd=lambda value: self._set_state_param("k_path_e0", float(value)),
            vals=Numbers(*self._safe_validator_range(self._k_range_e0)),
        )

        self.add_parameter(
            "k_path_e100",
            label="k-path coordinate for E = 100 mV/nm tables",
            unit="1",
            get_cmd=lambda: self._get_state_param("k_path_e100"),
            set_cmd=lambda value: self._set_state_param("k_path_e100", float(value)),
            vals=Numbers(*self._safe_validator_range(self._k_range_e100)),
        )

        # Selector-style abstraction
        self.add_parameter(
            "electric_field_mV_per_nm",
            label="Derived vertical electric field",
            unit="mV/nm",
            get_cmd=lambda: self._get_state_param("electric_field_mV_per_nm"),
            set_cmd=self._set_electric_field,
            vals=Numbers(0, 100),
        )

        self.add_parameter(
            "moire_band",
            label="Moiré band index",
            unit="",
            get_cmd=lambda: self._get_state_param("moire_band"),
            set_cmd=self._set_moire_band,
            vals=Ints(1, 2),
        )

        self.add_parameter(
            "spin_state",
            label="Spin state selector",
            unit="",
            get_cmd=lambda: self._get_state_param("spin_state"),
            set_cmd=self._set_spin_state,
            vals=Enum("combined", "up", "down"),
        )

        # Direct measurements from each parsed table
        self.add_parameter(
            "energy_1st_moire_band_e0",
            label="1st moiré-band energy at E = 0 mV/nm",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e0_band1", "k_path_e0"),
        )

        self.add_parameter(
            "energy_2nd_moire_band_e0",
            label="2nd moiré-band energy at E = 0 mV/nm",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e0_band2", "k_path_e0"),
        )

        self.add_parameter(
            "energy_1st_moire_band_e100_spin_up",
            label="1st moiré-band energy at E = 100 mV/nm, spin up",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e100_up_band1", "k_path_e100"),
        )

        self.add_parameter(
            "energy_2nd_moire_band_e100_spin_up",
            label="2nd moiré-band energy at E = 100 mV/nm, spin up",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e100_up_band2", "k_path_e100"),
        )

        self.add_parameter(
            "energy_1st_moire_band_e100_spin_down",
            label="1st moiré-band energy at E = 100 mV/nm, spin down",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e100_down_band1", "k_path_e100"),
        )

        self.add_parameter(
            "energy_2nd_moire_band_e100_spin_down",
            label="2nd moiré-band energy at E = 100 mV/nm, spin down",
            unit="meV",
            get_cmd=lambda: self._get_direct_measurement("e100_down_band2", "k_path_e100"),
        )

        # Generic selector measurement
        self.add_parameter(
            "selected_band_energy",
            label="Selected moiré-band energy",
            unit="meV",
            get_cmd=self._get_selected_band_energy,
        )

        # Derived comparison parameters that directly address the scientific prompt
        self.add_parameter(
            "selected_band_shift_from_e0",
            label="Selected band shift relative to E = 0 mV/nm",
            unit="meV",
            get_cmd=self._get_selected_band_shift_from_e0,
        )

        self.add_parameter(
            "selected_band_spin_split_e100",
            label="Selected band spin splitting at E = 100 mV/nm",
            unit="meV",
            get_cmd=self._get_selected_band_spin_split_e100,
        )

        self.add_parameter(
            "energy_1st_moire_band_shift_e100_spin_up_minus_e0",
            label="1st moiré-band shift: E=100 spin up minus E=0",
            unit="meV",
            get_cmd=lambda: self._difference_at_common_k("e100_up_band1", "e0_band1"),
        )

        self.add_parameter(
            "energy_1st_moire_band_shift_e100_spin_down_minus_e0",
            label="1st moiré-band shift: E=100 spin down minus E=0",
            unit="meV",
            get_cmd=lambda: self._difference_at_common_k("e100_down_band1", "e0_band1"),
        )

        self.add_parameter(
            "energy_1st_moire_band_spin_split_e100",
            label="1st moiré-band spin splitting at E=100",
            unit="meV",
            get_cmd=lambda: self._difference_at_common_k("e100_up_band1", "e100_down_band1"),
        )

        self.add_parameter(
            "energy_2nd_moire_band_spin_split_e100",
            label="2nd moiré-band spin splitting at E=100",
            unit="meV",
            get_cmd=lambda: self._difference_at_common_k("e100_up_band2", "e100_down_band2"),
        )

    def _init_state_param(self, name: str, value: Any) -> None:
        """
        Initialize internal storage for a state parameter.
        """
        self._param_values[name] = value
        self._param_timestamps[name] = time.time()

    def _safe_validator_range(self, value_range: Tuple[float, float]) -> Tuple[float, float]:
        """
        Ensure a validator range is finite and ordered.
        """
        low, high = value_range
        if not np.isfinite(low) or not np.isfinite(high):
            return (0.0, 1.0)
        if low > high:
            return (high, low)
        return (float(low), float(high))

    # -------------------------------------------------------------------------
    # State parameter getters/setters
    # -------------------------------------------------------------------------

    def _get_state_param(self, name: str) -> Any:
        """
        Return a stored independent parameter value.
        """
        return self._param_values[name]

    def _set_state_param(self, name: str, value: Any) -> None:
        """
        Store an independent parameter value.
        """
        self._param_values[name] = value
        self._param_timestamps[name] = time.time()

    def _set_k_path(self, value: float) -> None:
        """
        Set the common k-path coordinate and synchronize both direct table axes.
        """
        value = float(value)
        self._set_state_param("k_path", value)
        self._set_state_param("k_path_e0", value)
        self._set_state_param("k_path_e100", value)

    def _set_electric_field(self, value: float) -> None:
        """
        Set the derived electric field.

        Only the discrete values 0 and 100 mV/nm are supported by this dataset.
        """
        value = float(value)
        if np.isclose(value, 0.0):
            self._set_state_param("electric_field_mV_per_nm", 0.0)
            return
        if np.isclose(value, 100.0):
            self._set_state_param("electric_field_mV_per_nm", 100.0)
            return
        raise ValueError(
            "Only discrete electric-field states 0 and 100 mV/nm are available in this dataset."
        )

    def _set_moire_band(self, value: int) -> None:
        """
        Set the selected moiré-band index.
        """
        ivalue = int(value)
        if ivalue not in (1, 2):
            raise ValueError("moire_band must be 1 or 2.")
        self._set_state_param("moire_band", ivalue)

    def _set_spin_state(self, value: str) -> None:
        """
        Set the selected spin state.
        """
        svalue = str(value).strip().lower()
        if svalue not in ("combined", "up", "down"):
            raise ValueError("spin_state must be 'combined', 'up', or 'down'.")
        self._set_state_param("spin_state", svalue)

    # -------------------------------------------------------------------------
    # Measurement helpers
    # -------------------------------------------------------------------------

    def _get_direct_measurement(self, series_key: str, x_param_name: str) -> float:
        """
        Return an interpolated energy from a directly exposed table.
        """
        x = float(self._param_values.get(x_param_name, np.nan))
        return self._get_interpolated_value(series_key, x)

    def _get_interpolated_value(self, series_key: str, x: float) -> float:
        """
        Evaluate a series interpolator at the requested x position.
        """
        if series_key not in self._interpolators:
            return float("nan")
        try:
            value = self._interpolators[series_key](float(x))
            return float(value) if np.isfinite(value) else float("nan")
        except Exception:
            return float("nan")

    def _resolve_energy(self, field_mV_per_nm: float, band: int, spin: str, k_path: float) -> float:
        """
        Resolve a selected band energy from the table set.

        Rules:
        - E=0 has only a combined spin table; spin selection is ignored.
        - E=100 supports up/down. If spin='combined', return the mean of the
          two channels when both are available.
        """
        band = int(band)
        spin = str(spin).strip().lower()

        if np.isclose(field_mV_per_nm, 0.0):
            key = f"e0_band{band}"
            return self._get_interpolated_value(key, k_path)

        if not np.isclose(field_mV_per_nm, 100.0):
            return float("nan")

        if spin == "up":
            return self._get_interpolated_value(f"e100_up_band{band}", k_path)
        if spin == "down":
            return self._get_interpolated_value(f"e100_down_band{band}", k_path)

        up = self._get_interpolated_value(f"e100_up_band{band}", k_path)
        down = self._get_interpolated_value(f"e100_down_band{band}", k_path)

        if np.isfinite(up) and np.isfinite(down):
            return 0.5 * (up + down)
        if np.isfinite(up):
            return up
        if np.isfinite(down):
            return down
        return float("nan")

    def _get_selected_band_energy(self) -> float:
        """
        Return the energy for the currently selected field, band, spin, and common k-path.
        """
        field = float(self._param_values["electric_field_mV_per_nm"])
        band = int(self._param_values["moire_band"])
        spin = str(self._param_values["spin_state"])
        k_path = float(self._param_values["k_path"])
        return self._resolve_energy(field, band, spin, k_path)

    def _get_selected_band_shift_from_e0(self) -> float:
        """
        Return the selected-band energy shift relative to the E=0 reference.
        """
        band = int(self._param_values["moire_band"])
        spin = str(self._param_values["spin_state"])
        field = float(self._param_values["electric_field_mV_per_nm"])
        k_path = float(self._param_values["k_path"])

        reference = self._resolve_energy(0.0, band, "combined", k_path)
        selected = self._resolve_energy(field, band, spin, k_path)

        if np.isclose(field, 0.0):
            return 0.0
        if not (np.isfinite(reference) and np.isfinite(selected)):
            return float("nan")
        return float(selected - reference)

    def _get_selected_band_spin_split_e100(self) -> float:
        """
        Return the E=100 spin-up minus spin-down splitting for the currently selected band.
        """
        band = int(self._param_values["moire_band"])
        k_path = float(self._param_values["k_path"])

        up = self._resolve_energy(100.0, band, "up", k_path)
        down = self._resolve_energy(100.0, band, "down", k_path)

        if not (np.isfinite(up) and np.isfinite(down)):
            return float("nan")
        return float(up - down)

    def _difference_at_common_k(self, numerator_key: str, denominator_key: str) -> float:
        """
        Return numerator_key - denominator_key evaluated at the common k-path.
        """
        k_path = float(self._param_values["k_path"])
        num = self._get_interpolated_value(numerator_key, k_path)
        den = self._get_interpolated_value(denominator_key, k_path)

        if not (np.isfinite(num) and np.isfinite(den)):
            return float("nan")
        return float(num - den)

    # -------------------------------------------------------------------------
    # Analysis helpers
    # -------------------------------------------------------------------------

    def analyze_first_moire_band(self, num_points: int = 201) -> Dict[str, Any]:
        """
        Analyze the first moiré band over the common k-path range.

        Returns a dictionary summarizing how the E=100 traces compare to the E=0
        reference and whether the E=100 spin channels differ.
        """
        if num_points < 2:
            num_points = 2

        if self._k_range_common[1] < self._k_range_common[0]:
            return {"has_data": False, "reason": "Invalid common k-path range."}

        x = np.linspace(self._k_range_common[0], self._k_range_common[1], num_points)

        e0 = np.array([self._get_interpolated_value("e0_band1", xi) for xi in x], dtype=float)
        up = np.array([self._get_interpolated_value("e100_up_band1", xi) for xi in x], dtype=float)
        down = np.array(
            [self._get_interpolated_value("e100_down_band1", xi) for xi in x], dtype=float
        )

        mask = np.isfinite(e0) & np.isfinite(up) & np.isfinite(down)
        if np.count_nonzero(mask) == 0:
            return {
                "has_data": False,
                "reason": "No overlapping finite data for first-band comparison.",
            }

        x = x[mask]
        e0 = e0[mask]
        up = up[mask]
        down = down[mask]

        shift_up = up - e0
        shift_down = down - e0
        split = up - down

        max_abs_split = float(np.nanmax(np.abs(split)))
        mean_shift_up = float(np.nanmean(shift_up))
        mean_shift_down = float(np.nanmean(shift_down))

        return {
            "has_data": True,
            "k_path_min": float(np.nanmin(x)),
            "k_path_max": float(np.nanmax(x)),
            "mean_shift_up_meV": mean_shift_up,
            "mean_shift_down_meV": mean_shift_down,
            "min_shift_up_meV": float(np.nanmin(shift_up)),
            "max_shift_up_meV": float(np.nanmax(shift_up)),
            "min_shift_down_meV": float(np.nanmin(shift_down)),
            "max_shift_down_meV": float(np.nanmax(shift_down)),
            "mean_spin_split_meV": float(np.nanmean(split)),
            "max_abs_spin_split_meV": max_abs_split,
            "spin_channels_identical": bool(max_abs_split < 1e-9),
        }

    def answer_question(self, num_points: int = 201) -> str:
        """
        Return a concise textual summary of the first-band trend implied by the data.
        """
        analysis = self.analyze_first_moire_band(num_points=num_points)
        if not analysis.get("has_data", False):
            return "Insufficient overlapping first-band data to compare E = 0 and E = 100 mV/nm."

        mean_shift = analysis["mean_shift_up_meV"]
        max_split = analysis["max_abs_spin_split_meV"]

        if mean_shift < 0:
            trend = f"the E = 100 mV/nm 1st-moiré-band energies are lower than at E = 0 by about {abs(mean_shift):.3f} meV on average"
        elif mean_shift > 0:
            trend = f"the E = 100 mV/nm 1st-moiré-band energies are higher than at E = 0 by about {abs(mean_shift):.3f} meV on average"
        else:
            trend = (
                "the E = 100 mV/nm and E = 0 mV/nm 1st-moiré-band energies are unchanged on average"
            )

        if max_split < 1e-9:
            spin_text = "the E = 100 mV/nm spin-up and spin-down entries do not differ along the listed path"
        else:
            spin_text = (
                f"the E = 100 mV/nm spin-up and spin-down entries differ, "
                f"with a maximum absolute splitting of about {max_split:.3f} meV"
            )

        return f"{trend}; {spin_text}."

    # -------------------------------------------------------------------------
    # QCoDeS standard methods
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """
        Return instrument identification.
        """
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_UINBXAR1N",
            "serial": "QDB-UINBXAR1N",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list[str]] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard snapshot with data-source metadata.
        """
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = bool(self._series)
        snap["using_fallback_data"] = self._using_fallback_data
        snap["available_series"] = sorted(self._series.keys())
        snap["k_range_e0"] = self._k_range_e0
        snap["k_range_e100"] = self._k_range_e100
        snap["k_range_common"] = self._k_range_common
        if self._raw_data is not None:
            snap["raw_data_shape"] = tuple(self._raw_data.shape)
            snap["raw_columns"] = list(self._raw_data.columns)
        return snap

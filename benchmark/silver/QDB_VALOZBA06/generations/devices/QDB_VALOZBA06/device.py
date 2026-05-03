"""
Auto-generated QCoDeS virtual instrument for
QDB-VALOZBA06.

This instrument is backed by a post-processed CSV table containing atomic-row-resolved
ferroelectric quantities:
- Atomic rows
- OOP FE
- OOP error
- IP FE
- IP error

The source is an analysis table rather than a raw acquisition stream, so this virtual
instrument exposes the row index as the independent control parameter and interpolates
the reported quantities as dependent outputs. It also provides derived comparison metrics
that directly quantify how the OOP and IP series compare while accounting for the
reported uncertainties.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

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


class Device_QDB_VALOZBA06(DummyBase):
    """
    Virtual QCoDeS instrument for atomic-row-resolved ferroelectric comparison data.

    Independent parameter
    ---------------------
    atomic_rows : float
        Atomic row index used as the interpolation axis.

    Direct interpolated outputs
    ---------------------------
    oop_fe : float
        Out-of-plane ferroelectric signal.
    oop_error : float
        Reported uncertainty of the out-of-plane ferroelectric signal.
    ip_fe : float
        In-plane ferroelectric signal.
    ip_error : float
        Reported uncertainty of the in-plane ferroelectric signal.

    Derived row-wise outputs
    ------------------------
    abs_oop_fe : float
        Absolute magnitude of OOP FE.
    abs_ip_fe : float
        Absolute magnitude of IP FE.
    ip_minus_oop_fe : float
        Direct difference IP FE - OOP FE.
    difference_error : float
        Combined uncertainty of the difference assuming independent errors:
        sqrt(oop_error^2 + ip_error^2).
    difference_significance : float
        Absolute difference divided by combined uncertainty.
    error_bar_overlap : float
        1.0 if the current-row OOP and IP error intervals overlap, else 0.0.
    abs_oop_over_abs_ip : float
        Magnitude ratio |OOP FE| / |IP FE|.
    row_relation : str
        Text summary of the current-row comparison.

    Dataset-wide outputs
    --------------------
    opposite_sign_fraction : float
        Fraction of sampled rows where OOP FE and IP FE have opposite signs.
    nonoverlap_fraction : float
        Fraction of sampled rows where OOP and IP error intervals do not overlap.
    median_difference_significance : float
        Median row-wise |IP FE - OOP FE| / combined_error over the dataset.
    comparison_conclusion : str
        A direct, uncertainty-aware comparison conclusion for the whole dataset.
    """

    CONTRIBUTION_ID = "QDB-VALOZBA06"
    DEFAULT_DATA_FILE = r".data\QDB-VALOZBA06_Sheet1.csv"

    # Embedded fallback sample so the instrument still works if the source CSV is absent.
    _FALLBACK_DATA = [
        {
            "Atomic rows": 1,
            "OOP FE": -20.9566571914962,
            "OOP error": 3.30358013517902,
            "IP FE": 21.0574152731626,
            "IP error": 1.85798174567442,
        },
        {
            "Atomic rows": 2,
            "OOP FE": -26.2489639322977,
            "OOP error": 3.31116290289929,
            "IP FE": 14.6230329400738,
            "IP error": 2.46588039082882,
        },
        {
            "Atomic rows": 3,
            "OOP FE": -27.5803635987611,
            "OOP error": 5.91705789151447,
            "IP FE": 17.3206377413342,
            "IP error": 2.22875540748203,
        },
    ]

    _COLUMN_ALIASES = {
        "atomic rows": "atomic_rows",
        "atomic_rows": "atomic_rows",
        "oop fe": "oop_fe",
        "oop_fe": "oop_fe",
        "oop error": "oop_error",
        "oop_error": "oop_error",
        "ip fe": "ip_fe",
        "ip_fe": "ip_fe",
        "ip error": "ip_error",
        "ip_error": "ip_error",
    }

    _REQUIRED_COLUMNS = ["atomic_rows", "oop_fe", "oop_error", "ip_fe", "ip_error"]
    _DEPENDENT_COLUMNS = ["oop_fe", "oop_error", "ip_fe", "ip_error"]

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        allow_extrapolation: bool = False,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default
                contribution file path is used.
            allow_extrapolation: If True, interpolation outside the measured
                atomic-row range is permitted. If False, the settable row range
                is restricted to the measured domain.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self._configured_data_file = data_file or self.DEFAULT_DATA_FILE
        self.data_file = Path(self._configured_data_file)
        self._allow_extrapolation = bool(allow_extrapolation)

        self._using_fallback_data = False
        self._data_source = ""
        self._load_error = ""

        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        self._interpolators: Dict[str, Any] = {}
        self._interp_arrays: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}

        self._atomic_rows_value = 1.0
        self._row_min = 0.0
        self._row_max = 1.0

        self._dataset_summary: Dict[str, Any] = {}

        self._load_data()
        self._setup_interpolation()
        self._update_dataset_summary()
        self._setup_parameters()

        try:
            self.connect_message()
        except Exception:
            # Not all DummyBase variants expose connect_message.
            pass

    # -------------------------------------------------------------------------
    # Data loading and preparation
    # -------------------------------------------------------------------------

    @staticmethod
    def _is_windows_absolute_path(path_str: str) -> bool:
        """Return True if the string looks like a Windows drive path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", path_str))

    def _candidate_data_paths(self, data_file: str) -> List[Path]:
        """
        Build candidate paths for the requested CSV file.

        The default contribution path is a Windows-style absolute path. On a non-Windows
        host, that path string is not treated as absolute by pathlib, so it is handled
        specially and left untouched.
        """
        path_str = str(data_file)
        candidates: List[Path] = []

        if self._is_windows_absolute_path(path_str):
            candidates.append(Path(path_str))
            return candidates

        base_path = Path(path_str).expanduser()
        candidates.append(base_path)

        if not base_path.is_absolute():
            candidates.append(Path.cwd() / base_path)
            try:
                candidates.append(Path(__file__).resolve().parent / base_path)
            except Exception:
                pass

        unique_candidates: List[Path] = []
        seen: set = set()
        for candidate in candidates:
            key = str(candidate)
            if key not in seen:
                seen.add(key)
                unique_candidates.append(candidate)

        return unique_candidates

    def _load_data(self) -> None:
        """Load CSV data from disk, or fall back to the embedded sample."""
        candidates = self._candidate_data_paths(self._configured_data_file)
        loaded_df: Optional[pd.DataFrame] = None
        loaded_path: Optional[Path] = None

        for candidate in candidates:
            try:
                if candidate.exists():
                    loaded_df = pd.read_csv(candidate)
                    loaded_path = candidate
                    break
            except Exception as exc:
                self._load_error = f"Failed reading {candidate}: {exc}"

        if loaded_df is None:
            self._using_fallback_data = True
            self._data_source = "embedded_fallback_sample"
            self._raw_data = pd.DataFrame(self._FALLBACK_DATA)
            self._data = self._prepare_dataframe(self._raw_data)
            if self._data is None or self._data.empty:
                self._load_error = (
                    self._load_error or "Fallback data preparation failed."
                )
                self._data = None
            return

        self.data_file = loaded_path if loaded_path is not None else self.data_file
        self._data_source = str(self.data_file)
        self._raw_data = loaded_df
        self._data = self._prepare_dataframe(loaded_df)

        if self._data is None or self._data.empty:
            self._load_error = self._load_error or "Prepared dataframe is empty."
            self._using_fallback_data = True
            self._data_source = "embedded_fallback_sample_after_prepare_failure"
            self._raw_data = pd.DataFrame(self._FALLBACK_DATA)
            self._data = self._prepare_dataframe(self._raw_data)

        if self._data is not None and not self._data.empty:
            self._row_min = float(self._data["atomic_rows"].min())
            self._row_max = float(self._data["atomic_rows"].max())
            self._atomic_rows_value = float(self._data["atomic_rows"].iloc[0])

    def _prepare_dataframe(self, df: pd.DataFrame) -> Optional[pd.DataFrame]:
        """
        Normalize CSV columns and convert required fields to numeric arrays.

        The CSV is expected to provide:
            Atomic rows, OOP FE, OOP error, IP FE, IP error
        """
        if df is None or df.empty:
            return None

        work = df.copy()
        work.columns = [self._clean_column_name(col) for col in work.columns]

        rename_map: Dict[str, str] = {}
        for col in work.columns:
            normalized = col.lower()
            if normalized in self._COLUMN_ALIASES:
                rename_map[col] = self._COLUMN_ALIASES[normalized]
            else:
                canonical = self._COLUMN_ALIASES.get(normalized.replace(" ", "_"))
                if canonical is not None:
                    rename_map[col] = canonical

        work = work.rename(columns=rename_map)

        for required in self._REQUIRED_COLUMNS:
            if required not in work.columns:
                work[required] = np.nan

        work = work[self._REQUIRED_COLUMNS].copy()

        for col in self._REQUIRED_COLUMNS:
            work[col] = pd.to_numeric(work[col], errors="coerce")

        work = work.dropna(subset=["atomic_rows"])
        if work.empty:
            return None

        # Average duplicate atomic-row entries if present.
        grouped = (
            work.groupby("atomic_rows", as_index=False)
            .agg(
                {
                    "oop_fe": "mean",
                    "oop_error": "mean",
                    "ip_fe": "mean",
                    "ip_error": "mean",
                }
            )
            .sort_values("atomic_rows")
            .reset_index(drop=True)
        )

        if grouped.empty:
            return None

        self._row_min = float(grouped["atomic_rows"].min())
        self._row_max = float(grouped["atomic_rows"].max())
        self._atomic_rows_value = float(grouped["atomic_rows"].iloc[0])

        return grouped

    @staticmethod
    def _clean_column_name(column_name: Any) -> str:
        """Normalize a CSV column name for robust matching."""
        text = str(column_name).replace("\ufeff", "").strip()
        text = re.sub(r"\s+", " ", text)
        return text

    # -------------------------------------------------------------------------
    # Interpolation
    # -------------------------------------------------------------------------

    def _setup_interpolation(self) -> None:
        """Prepare 1D interpolation over atomic_rows for each dependent column."""
        self._interpolators = {}
        self._interp_arrays = {}

        if self._data is None or self._data.empty:
            return

        x_all = self._data["atomic_rows"].to_numpy(dtype=float)

        for column in self._DEPENDENT_COLUMNS:
            y_all = self._data[column].to_numpy(dtype=float)

            mask = np.isfinite(x_all) & np.isfinite(y_all)
            x = x_all[mask]
            y = y_all[mask]

            if x.size == 0:
                continue

            order = np.argsort(x)
            x = x[order]
            y = y[order]

            self._interp_arrays[column] = (x, y)

            if HAS_SCIPY and x.size >= 2:
                fill_value: Any = "extrapolate" if self._allow_extrapolation else np.nan
                self._interpolators[column] = interp1d(
                    x,
                    y,
                    kind="linear",
                    bounds_error=False,
                    fill_value=fill_value,
                    assume_sorted=True,
                )

    @staticmethod
    def _to_scalar(value: Any) -> float:
        """Convert an interpolation result to a plain Python float."""
        array = np.asarray(value)
        if array.size == 0:
            return float("nan")
        return float(array.reshape(-1)[0])

    def _interpolate_column(self, column: str, atomic_row: float) -> float:
        """
        Interpolate a dependent quantity at the requested atomic row.

        If SciPy is available, scipy.interpolate.interp1d is used.
        Otherwise a NumPy-based linear interpolation fallback is used.
        """
        if self._data is None:
            return float("nan")

        x_query = float(atomic_row)

        if column in self._interpolators:
            try:
                return self._to_scalar(self._interpolators[column](x_query))
            except Exception:
                pass

        if column not in self._interp_arrays:
            return float("nan")

        x, y = self._interp_arrays[column]

        if x.size == 0:
            return float("nan")

        if x.size == 1:
            if self._allow_extrapolation or np.isclose(x_query, x[0]):
                return float(y[0])
            return float("nan")

        if not self._allow_extrapolation and (x_query < x[0] or x_query > x[-1]):
            return float("nan")

        if x_query <= x[0]:
            dx = x[1] - x[0]
            if dx == 0:
                return float(y[0])
            slope = (y[1] - y[0]) / dx
            return float(y[0] + slope * (x_query - x[0]))

        if x_query >= x[-1]:
            dx = x[-1] - x[-2]
            if dx == 0:
                return float(y[-1])
            slope = (y[-1] - y[-2]) / dx
            return float(y[-1] + slope * (x_query - x[-1]))

        return float(np.interp(x_query, x, y))

    # -------------------------------------------------------------------------
    # Parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        if self._data is not None and not self._data.empty and not self._allow_extrapolation:
            atomic_row_validator = Numbers(self._row_min, self._row_max)
        elif self._data is not None and not self._data.empty and self._allow_extrapolation:
            span = max(1.0, self._row_max - self._row_min)
            atomic_row_validator = Numbers(self._row_min - 10.0 * span, self._row_max + 10.0 * span)
        else:
            atomic_row_validator = Numbers(-1e9, 1e9)

        # Independent axis
        self.add_parameter(
            "atomic_rows",
            label="Atomic rows",
            unit="1",
            get_cmd=self._get_atomic_rows,
            set_cmd=self._set_atomic_rows,
            vals=atomic_row_validator,
        )

        # Direct interpolated measurements from the CSV
        self.add_parameter(
            "oop_fe",
            label="OOP FE",
            unit="arb. u.",
            get_cmd=self._get_oop_fe,
        )
        self.add_parameter(
            "oop_error",
            label="OOP error",
            unit="arb. u.",
            get_cmd=self._get_oop_error,
        )
        self.add_parameter(
            "ip_fe",
            label="IP FE",
            unit="arb. u.",
            get_cmd=self._get_ip_fe,
        )
        self.add_parameter(
            "ip_error",
            label="IP error",
            unit="arb. u.",
            get_cmd=self._get_ip_error,
        )

        # Derived row-wise comparison outputs
        self.add_parameter(
            "abs_oop_fe",
            label="|OOP FE|",
            unit="arb. u.",
            get_cmd=self._get_abs_oop_fe,
        )
        self.add_parameter(
            "abs_ip_fe",
            label="|IP FE|",
            unit="arb. u.",
            get_cmd=self._get_abs_ip_fe,
        )
        self.add_parameter(
            "ip_minus_oop_fe",
            label="IP FE - OOP FE",
            unit="arb. u.",
            get_cmd=self._get_ip_minus_oop_fe,
        )
        self.add_parameter(
            "difference_error",
            label="Difference error",
            unit="arb. u.",
            get_cmd=self._get_difference_error,
        )
        self.add_parameter(
            "difference_significance",
            label="Difference significance",
            unit="1",
            get_cmd=self._get_difference_significance,
        )
        self.add_parameter(
            "error_bar_overlap",
            label="Error bar overlap",
            unit="1",
            get_cmd=self._get_error_bar_overlap,
        )
        self.add_parameter(
            "abs_oop_over_abs_ip",
            label="|OOP FE| / |IP FE|",
            unit="1",
            get_cmd=self._get_abs_oop_over_abs_ip,
        )
        self.add_parameter(
            "row_relation",
            label="Row relation",
            get_cmd=self._get_row_relation,
        )

        # Dataset-wide comparison outputs
        self.add_parameter(
            "opposite_sign_fraction",
            label="Opposite sign fraction",
            unit="1",
            get_cmd=self._get_opposite_sign_fraction,
        )
        self.add_parameter(
            "nonoverlap_fraction",
            label="Non-overlap fraction",
            unit="1",
            get_cmd=self._get_nonoverlap_fraction,
        )
        self.add_parameter(
            "median_difference_significance",
            label="Median difference significance",
            unit="1",
            get_cmd=self._get_median_difference_significance,
        )
        self.add_parameter(
            "comparison_conclusion",
            label="Comparison conclusion",
            get_cmd=self._get_comparison_conclusion,
        )

    # -------------------------------------------------------------------------
    # Independent parameter getter/setter
    # -------------------------------------------------------------------------

    def _get_atomic_rows(self) -> float:
        """Return the currently selected atomic row value."""
        return float(self._atomic_rows_value)

    def _set_atomic_rows(self, value: float) -> None:
        """Set the atomic row used for interpolation."""
        self._atomic_rows_value = float(value)

    # -------------------------------------------------------------------------
    # Direct dependent getters
    # -------------------------------------------------------------------------

    def _get_oop_fe(self) -> float:
        """Return interpolated OOP FE at the current atomic row."""
        return self._interpolate_column("oop_fe", self._atomic_rows_value)

    def _get_oop_error(self) -> float:
        """Return interpolated OOP FE uncertainty at the current atomic row."""
        return self._interpolate_column("oop_error", self._atomic_rows_value)

    def _get_ip_fe(self) -> float:
        """Return interpolated IP FE at the current atomic row."""
        return self._interpolate_column("ip_fe", self._atomic_rows_value)

    def _get_ip_error(self) -> float:
        """Return interpolated IP FE uncertainty at the current atomic row."""
        return self._interpolate_column("ip_error", self._atomic_rows_value)

    # -------------------------------------------------------------------------
    # Derived row-wise getters
    # -------------------------------------------------------------------------

    @staticmethod
    def _safe_abs(value: float) -> float:
        """Return abs(value) for finite inputs, otherwise NaN."""
        return float(abs(value)) if np.isfinite(value) else float("nan")

    @staticmethod
    def _intervals_overlap(
        value_a: Any, error_a: Any, value_b: Any, error_b: Any
    ) -> Any:
        """
        Test whether two uncertainty intervals overlap.

        Interval A: [value_a - |error_a|, value_a + |error_a|]
        Interval B: [value_b - |error_b|, value_b + |error_b|]
        """
        lower_a = np.asarray(value_a) - np.abs(np.asarray(error_a))
        upper_a = np.asarray(value_a) + np.abs(np.asarray(error_a))
        lower_b = np.asarray(value_b) - np.abs(np.asarray(error_b))
        upper_b = np.asarray(value_b) + np.abs(np.asarray(error_b))
        return (lower_a <= upper_b) & (lower_b <= upper_a)

    def _get_abs_oop_fe(self) -> float:
        """Return |OOP FE| at the current row."""
        return self._safe_abs(self._get_oop_fe())

    def _get_abs_ip_fe(self) -> float:
        """Return |IP FE| at the current row."""
        return self._safe_abs(self._get_ip_fe())

    def _get_ip_minus_oop_fe(self) -> float:
        """Return the current-row difference IP FE - OOP FE."""
        oop = self._get_oop_fe()
        ip = self._get_ip_fe()
        if not (np.isfinite(oop) and np.isfinite(ip)):
            return float("nan")
        return float(ip - oop)

    def _get_difference_error(self) -> float:
        """Return sqrt(oop_error^2 + ip_error^2) at the current row."""
        oop_err = self._get_oop_error()
        ip_err = self._get_ip_error()
        if not (np.isfinite(oop_err) and np.isfinite(ip_err)):
            return float("nan")
        return float(np.sqrt(np.abs(oop_err) ** 2 + np.abs(ip_err) ** 2))

    def _get_difference_significance(self) -> float:
        """
        Return |IP FE - OOP FE| / sqrt(oop_error^2 + ip_error^2) at the current row.
        """
        diff = self._get_ip_minus_oop_fe()
        diff_err = self._get_difference_error()
        if not (np.isfinite(diff) and np.isfinite(diff_err) and diff_err > 0):
            return float("nan")
        return float(abs(diff) / diff_err)

    def _get_error_bar_overlap(self) -> float:
        """
        Return 1.0 if the OOP and IP error intervals overlap at the current row, else 0.0.
        """
        oop = self._get_oop_fe()
        oop_err = self._get_oop_error()
        ip = self._get_ip_fe()
        ip_err = self._get_ip_error()

        if not all(np.isfinite(v) for v in [oop, oop_err, ip, ip_err]):
            return float("nan")

        overlap = bool(self._intervals_overlap(oop, oop_err, ip, ip_err))
        return 1.0 if overlap else 0.0

    def _get_abs_oop_over_abs_ip(self) -> float:
        """Return |OOP FE| / |IP FE| at the current row."""
        abs_oop = self._get_abs_oop_fe()
        abs_ip = self._get_abs_ip_fe()
        if not (np.isfinite(abs_oop) and np.isfinite(abs_ip) and abs_ip != 0):
            return float("nan")
        return float(abs_oop / abs_ip)

    def _describe_row_relation(
        self, oop: float, oop_err: float, ip: float, ip_err: float
    ) -> str:
        """Build a compact text description of the current-row comparison."""
        if not all(np.isfinite(v) for v in [oop, oop_err, ip, ip_err]):
            return "insufficient_data"

        opposite_sign = (oop < 0 < ip) or (ip < 0 < oop)
        overlap = bool(self._intervals_overlap(oop, oop_err, ip, ip_err))

        if opposite_sign and not overlap:
            return "opposite_sign_and_separated_within_errors"
        if opposite_sign and overlap:
            return "opposite_sign_with_error_overlap"
        if not opposite_sign and not overlap:
            return "same_sign_but_separated_within_errors"
        return "overlapping_within_errors"

    def _get_row_relation(self) -> str:
        """Return a text description of the current-row OOP/IP comparison."""
        return self._describe_row_relation(
            self._get_oop_fe(),
            self._get_oop_error(),
            self._get_ip_fe(),
            self._get_ip_error(),
        )

    # -------------------------------------------------------------------------
    # Dataset summary and comparison
    # -------------------------------------------------------------------------

    @staticmethod
    def _safe_mean(values: np.ndarray) -> float:
        """NaN-safe mean with Python-float output."""
        finite = np.isfinite(values)
        if not np.any(finite):
            return float("nan")
        return float(np.mean(values[finite]))

    @staticmethod
    def _safe_median(values: np.ndarray) -> float:
        """NaN-safe median with Python-float output."""
        finite = np.isfinite(values)
        if not np.any(finite):
            return float("nan")
        return float(np.median(values[finite]))

    def _build_comparison_conclusion(self) -> str:
        """Construct a direct conclusion from the dataset summary."""
        if not self._dataset_summary or self._dataset_summary.get("rows_sampled", 0) == 0:
            return "No valid data available for comparison."

        opposite_sign_fraction = self._dataset_summary.get("opposite_sign_fraction", np.nan)
        nonoverlap_fraction = self._dataset_summary.get("nonoverlap_fraction", np.nan)

        def is_one(value: Any) -> bool:
            return bool(np.isfinite(value) and np.isclose(float(value), 1.0))

        if is_one(opposite_sign_fraction) and is_one(nonoverlap_fraction):
            return (
                "Across the sampled atomic rows, OOP FE and IP FE are consistently opposite in sign, "
                "and their reported error intervals do not overlap. Directly from this table, the two "
                "series are clearly separated within the reported uncertainties. This supports the "
                "observed sign-separated comparison only; broader mechanistic inference would require "
                "external context."
            )

        if is_one(opposite_sign_fraction):
            return (
                "Across the sampled atomic rows, OOP FE and IP FE are consistently opposite in sign. "
                "Some uncertainty overlap may remain at certain rows, so the direct conclusion is a robust "
                "sign difference with row-dependent separation strength."
            )

        if np.isfinite(nonoverlap_fraction) and float(nonoverlap_fraction) >= 0.75:
            return (
                "The OOP FE and IP FE series are usually separated more than their reported errors would "
                "suggest, but the comparison is not uniformly decisive at every row. Conclusions should be "
                "kept row-specific."
            )

        return (
            "The OOP FE and IP FE series vary across atomic rows, and the comparison should be interpreted "
            "row by row with the reported errors included. A single stronger conclusion is not directly "
            "supported by this table alone."
        )

    def _update_dataset_summary(self) -> None:
        """Compute dataset-wide comparison metrics."""
        if self._data is None or self._data.empty:
            self._dataset_summary = {
                "rows_sampled": 0,
                "atomic_row_min": float("nan"),
                "atomic_row_max": float("nan"),
                "mean_oop_fe": float("nan"),
                "mean_ip_fe": float("nan"),
                "mean_abs_oop_fe": float("nan"),
                "mean_abs_ip_fe": float("nan"),
                "opposite_sign_fraction": float("nan"),
                "nonoverlap_fraction": float("nan"),
                "median_difference_significance": float("nan"),
                "comparison_conclusion": "No valid data available for comparison.",
            }
            return

        x = self._data["atomic_rows"].to_numpy(dtype=float)
        oop = self._data["oop_fe"].to_numpy(dtype=float)
        oop_err = self._data["oop_error"].to_numpy(dtype=float)
        ip = self._data["ip_fe"].to_numpy(dtype=float)
        ip_err = self._data["ip_error"].to_numpy(dtype=float)

        valid_sign = np.isfinite(oop) & np.isfinite(ip)
        opposite_sign = (((oop < 0) & (ip > 0)) | ((oop > 0) & (ip < 0))) & valid_sign

        valid_overlap = np.isfinite(oop) & np.isfinite(oop_err) & np.isfinite(ip) & np.isfinite(ip_err)
        overlap = np.zeros_like(valid_overlap, dtype=bool)
        if np.any(valid_overlap):
            overlap[valid_overlap] = self._intervals_overlap(
                oop[valid_overlap],
                oop_err[valid_overlap],
                ip[valid_overlap],
                ip_err[valid_overlap],
            )

        diff = ip - oop
        combined_err = np.sqrt(np.abs(oop_err) ** 2 + np.abs(ip_err) ** 2)
        valid_sigma = np.isfinite(diff) & np.isfinite(combined_err) & (combined_err > 0)
        sigma = np.full_like(diff, np.nan, dtype=float)
        sigma[valid_sigma] = np.abs(diff[valid_sigma]) / combined_err[valid_sigma]

        opposite_sign_fraction = (
            float(np.mean(opposite_sign[valid_sign])) if np.any(valid_sign) else float("nan")
        )
        nonoverlap_fraction = (
            float(np.mean(~overlap[valid_overlap])) if np.any(valid_overlap) else float("nan")
        )

        self._dataset_summary = {
            "rows_sampled": int(len(self._data)),
            "atomic_row_min": float(np.nanmin(x)),
            "atomic_row_max": float(np.nanmax(x)),
            "mean_oop_fe": self._safe_mean(oop),
            "mean_ip_fe": self._safe_mean(ip),
            "mean_abs_oop_fe": self._safe_mean(np.abs(oop)),
            "mean_abs_ip_fe": self._safe_mean(np.abs(ip)),
            "opposite_sign_fraction": opposite_sign_fraction,
            "nonoverlap_fraction": nonoverlap_fraction,
            "median_difference_significance": self._safe_median(sigma),
        }
        self._dataset_summary["comparison_conclusion"] = self._build_comparison_conclusion()

    def compare_series(self) -> Dict[str, Any]:
        """
        Return a dataset-wide uncertainty-aware comparison summary.

        This method directly addresses the central comparison question for the dataset.
        """
        return dict(self._dataset_summary)

    def get_row_summary(self, atomic_row: Optional[float] = None) -> Dict[str, Any]:
        """
        Return a detailed summary at a specific row or at the current setpoint.

        Args:
            atomic_row: Optional explicit query row. If omitted, the current
                value of the atomic_rows parameter is used.
        """
        row = self._atomic_rows_value if atomic_row is None else float(atomic_row)

        oop = self._interpolate_column("oop_fe", row)
        oop_err = self._interpolate_column("oop_error", row)
        ip = self._interpolate_column("ip_fe", row)
        ip_err = self._interpolate_column("ip_error", row)

        abs_oop = self._safe_abs(oop)
        abs_ip = self._safe_abs(ip)

        diff = float(ip - oop) if np.isfinite(ip) and np.isfinite(oop) else float("nan")
        diff_err = (
            float(np.sqrt(np.abs(oop_err) ** 2 + np.abs(ip_err) ** 2))
            if np.isfinite(oop_err) and np.isfinite(ip_err)
            else float("nan")
        )

        significance = (
            float(abs(diff) / diff_err)
            if np.isfinite(diff) and np.isfinite(diff_err) and diff_err > 0
            else float("nan")
        )

        overlap = (
            bool(self._intervals_overlap(oop, oop_err, ip, ip_err))
            if all(np.isfinite(v) for v in [oop, oop_err, ip, ip_err])
            else None
        )

        abs_ratio = (
            float(abs_oop / abs_ip)
            if np.isfinite(abs_oop) and np.isfinite(abs_ip) and abs_ip != 0
            else float("nan")
        )

        return {
            "atomic_rows": float(row),
            "oop_fe": float(oop) if np.isfinite(oop) else float("nan"),
            "oop_error": float(oop_err) if np.isfinite(oop_err) else float("nan"),
            "ip_fe": float(ip) if np.isfinite(ip) else float("nan"),
            "ip_error": float(ip_err) if np.isfinite(ip_err) else float("nan"),
            "abs_oop_fe": abs_oop,
            "abs_ip_fe": abs_ip,
            "ip_minus_oop_fe": diff,
            "difference_error": diff_err,
            "difference_significance": significance,
            "error_bar_overlap": overlap,
            "abs_oop_over_abs_ip": abs_ratio,
            "relation": self._describe_row_relation(oop, oop_err, ip, ip_err),
        }

    def available_atomic_rows(self) -> np.ndarray:
        """Return the measured atomic-row positions available in the underlying table."""
        if self._data is None or self._data.empty:
            return np.array([], dtype=float)
        return self._data["atomic_rows"].to_numpy(dtype=float).copy()

    def nearest_measured_row(self, atomic_row: Optional[float] = None) -> float:
        """Return the nearest measured atomic row to the requested or current setpoint."""
        rows = self.available_atomic_rows()
        if rows.size == 0:
            return float("nan")
        target = self._atomic_rows_value if atomic_row is None else float(atomic_row)
        index = int(np.argmin(np.abs(rows - target)))
        return float(rows[index])

    # -------------------------------------------------------------------------
    # Dataset-wide parameter getters
    # -------------------------------------------------------------------------

    def _get_opposite_sign_fraction(self) -> float:
        """Return the fraction of rows where OOP and IP FE have opposite signs."""
        return float(self._dataset_summary.get("opposite_sign_fraction", float("nan")))

    def _get_nonoverlap_fraction(self) -> float:
        """Return the fraction of rows where OOP and IP error intervals do not overlap."""
        return float(self._dataset_summary.get("nonoverlap_fraction", float("nan")))

    def _get_median_difference_significance(self) -> float:
        """Return the median row-wise significance of the IP-vs-OOP difference."""
        return float(self._dataset_summary.get("median_difference_significance", float("nan")))

    def _get_comparison_conclusion(self) -> str:
        """Return the dataset-wide direct comparison conclusion."""
        return str(self._dataset_summary.get("comparison_conclusion", "No valid data available for comparison."))

    # -------------------------------------------------------------------------
    # Instrument identity and snapshot support
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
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
        """Extend the standard QCoDeS snapshot with data-source metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["contribution_id"] = self.CONTRIBUTION_ID
        snap["configured_data_file"] = str(self._configured_data_file)
        snap["data_file"] = str(self.data_file)
        snap["data_source"] = self._data_source
        snap["using_fallback_data"] = self._using_fallback_data
        snap["has_data"] = self._data is not None
        snap["allow_extrapolation"] = self._allow_extrapolation
        snap["load_error"] = self._load_error

        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
            snap["atomic_row_range"] = [float(self._row_min), float(self._row_max)]
            snap["dataset_summary"] = dict(self._dataset_summary)
            snap["current_row_summary"] = self.get_row_summary()

        return snap


__all__ = ["Device_QDB_VALOZBA06"]
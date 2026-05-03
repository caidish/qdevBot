"""
Auto-generated QCoDeS virtual instrument for the rare-earth tritelluride
comparison table in contribution

QDB-4NAZUKVH5

This instrument exposes:
- material/compound-based table lookup
- lattice-parameter-based interpolation of TCDW1 and TCDW2
- derived trend-analysis parameters describing how the transition temperatures
  vary with the lattice parameter and how the second transition appears/disappears
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path
from typing import Any, Dict, Optional, Tuple, Union

import numpy as np
import pandas as pd

try:
    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        from qcodes.instrument import Instrument as DummyBase
    from qcodes.validators import Numbers, Strings
except Exception as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_4NAZUKVH5(DummyBase):
    """
    Virtual QCoDeS instrument for rare-earth tritelluride trend data.

    The underlying CSV is a compiled comparison table containing at least:
    - compound identifier
    - lattice parameter a (Å)
    - first transition temperature TCDW1 (K)
    - second transition temperature TCDW2 (K), when reported

    The instrument supports two complementary interaction modes:

    1. Table lookup by material/compound label
       - Set `material` or `compound`
       - Read back `a`, `TCDW1`, `TCDW2`, and `second_transition_reported`

    2. Interpolation by lattice parameter
       - Set `a_query`
       - Read back `TCDW1_from_a`, `TCDW2_from_a`,
         `second_transition_expected`, and trend-analysis parameters
    """

    DEFAULT_DATA_FILE = r".data\QDB-4NAZUKVH5_Sheet1.csv"

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV path. If omitted, the benchmark-provided path
                is used. If loading fails, a small embedded fallback dataset is used.
            **kwargs: Additional keyword arguments passed to the base instrument.
        """
        super().__init__(name, **kwargs)

        self.data_file: str = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._using_fallback_data: bool = False
        self._load_error: str = ""
        self._raw_columns: list[str] = []

        self._raw_data: pd.DataFrame = pd.DataFrame()
        self._data: pd.DataFrame = pd.DataFrame()

        self._compounds: list[str] = []
        self._compound_lookup: Dict[str, str] = {}
        self._compound_to_row: Dict[str, Dict[str, Any]] = {}

        self._param_values: Dict[str, Any] = {}
        self._interpolators: Dict[str, Any] = {}
        self._interp_arrays: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self._trend_cache: Dict[str, Any] = {}

        self._a_min: float = 0.0
        self._a_max: float = 1.0

        self._load_data()
        self._build_lookup_tables()
        self._setup_interpolation()
        self._analyze_trends()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and preparation
    # -------------------------------------------------------------------------

    def _resolve_data_file(self, data_file: str) -> str:
        """
        Resolve the data file path while preserving Windows-style absolute paths.

        On non-Windows platforms, a path like `D:\\...` is not considered
        absolute by pathlib, so it is returned unchanged.
        """
        if re.match(r"^[A-Za-z]:[\\/]", str(data_file)):
            return str(data_file)

        path = Path(data_file)
        if path.is_absolute():
            return str(path)

        candidates = [
            Path.cwd() / path,
            Path(__file__).resolve().parent / path,
        ]
        for candidate in candidates:
            if candidate.exists():
                return str(candidate.resolve())

        return str((Path.cwd() / path).resolve())

    def _fallback_dataframe(self) -> pd.DataFrame:
        """
        Small embedded fallback dataset based on the sample rows provided
        in the benchmark description.
        """
        return pd.DataFrame(
            [
                {"Unnamed: 0": "Tm", "a(Å)": 4.275, "TCDW1": 244, "TCDW2": 180.0},
                {"Unnamed: 0": "Er", "a(Å)": 4.285, "TCDW1": 266, "TCDW2": 155.0},
                {"Unnamed: 0": "Ho", "a(Å)": 4.289, "TCDW1": 288, "TCDW2": 110.0},
            ]
        )

    def _load_data(self) -> None:
        """Load CSV data and standardize it into canonical columns."""
        raw_df: Optional[pd.DataFrame] = None

        try:
            raw_df = pd.read_csv(self.data_file)
        except Exception as exc:
            self._load_error = str(exc)

        if raw_df is None or raw_df.empty:
            self._using_fallback_data = True
            raw_df = self._fallback_dataframe()

        self._raw_columns = list(raw_df.columns)
        self._raw_data = raw_df.copy()

        try:
            self._data = self._standardize_dataframe(raw_df)
        except Exception:
            if not self._using_fallback_data:
                self._using_fallback_data = True
                raw_df = self._fallback_dataframe()
                self._raw_columns = list(raw_df.columns)
                self._raw_data = raw_df.copy()
                self._data = self._standardize_dataframe(raw_df)
            else:
                raise

        if self._data.empty:
            raise RuntimeError("No usable rows were found in the loaded dataset.")

        self._a_min = float(np.nanmin(self._data["a"].to_numpy(dtype=float)))
        self._a_max = float(np.nanmax(self._data["a"].to_numpy(dtype=float)))

    def _normalize_column_name(self, name: Any) -> str:
        """
        Convert a column name to a normalized ASCII-only comparison key.
        """
        text = str(name).strip().lower()
        text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
        for ch in " ()[]{}<>/\\-:;,.=*'\"":
            text = text.replace(ch, "")
        return text

    def _find_column(
        self,
        df: pd.DataFrame,
        aliases: list[str],
        required: bool = True,
    ) -> Optional[str]:
        """
        Find a column by exact or relaxed normalized-name matching.
        """
        normalized_to_original = {self._normalize_column_name(col): str(col) for col in df.columns}

        for alias in aliases:
            norm_alias = self._normalize_column_name(alias)
            if norm_alias in normalized_to_original:
                return normalized_to_original[norm_alias]

        for col in df.columns:
            norm_col = self._normalize_column_name(col)
            for alias in aliases:
                norm_alias = self._normalize_column_name(alias)
                if norm_alias and (
                    norm_col.startswith(norm_alias) or norm_alias.startswith(norm_col)
                ):
                    return str(col)

        if required:
            raise KeyError(
                f"Could not find any of the required columns {aliases} in {list(df.columns)}"
            )
        return None

    def _standardize_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        """
        Standardize the raw DataFrame to canonical columns:
        - compound
        - a
        - TCDW1
        - TCDW2
        """
        compound_col = self._find_column(
            df,
            aliases=["Unnamed: 0", "compound", "material", "sample", "formula"],
            required=False,
        )
        if compound_col is None:
            unnamed_cols = [c for c in df.columns if "unnamed" in str(c).lower()]
            if unnamed_cols:
                compound_col = str(unnamed_cols[0])
            else:
                object_like = [c for c in df.columns if df[c].dtype == object]
                if object_like:
                    compound_col = str(object_like[0])
                else:
                    raise KeyError("Could not infer the compound identifier column.")

        a_col = self._find_column(
            df,
            aliases=["a(Å)", "a(A)", "a", "lattice parameter a", "latticeparametera"],
            required=True,
        )
        tcdw1_col = self._find_column(
            df,
            aliases=["TCDW1", "tcdw1", "T_CDW1"],
            required=True,
        )
        tcdw2_col = self._find_column(
            df,
            aliases=["TCDW2", "tcdw2", "T_CDW2"],
            required=False,
        )

        out = pd.DataFrame()
        out["compound"] = df[compound_col].astype(str).str.strip()
        out["a"] = pd.to_numeric(df[a_col], errors="coerce")
        out["TCDW1"] = pd.to_numeric(df[tcdw1_col], errors="coerce")
        if tcdw2_col is not None:
            out["TCDW2"] = pd.to_numeric(df[tcdw2_col], errors="coerce")
        else:
            out["TCDW2"] = np.nan

        out = out.replace({"compound": {"": np.nan, "nan": np.nan, "None": np.nan}})
        out = out.dropna(subset=["compound", "a", "TCDW1"]).copy()

        # Collapse duplicate compounds by averaging numeric values.
        out = (
            out.groupby("compound", as_index=False)
            .agg({"a": "mean", "TCDW1": "mean", "TCDW2": "mean"})
            .sort_values("a", kind="mergesort")
            .reset_index(drop=True)
        )

        return out

    def _build_lookup_tables(self) -> None:
        """Build lookup dictionaries used by the getters and setters."""
        self._compounds = self._data["compound"].astype(str).tolist()
        self._compound_lookup = {
            self._normalize_compound_name(compound): compound for compound in self._compounds
        }

        self._compound_to_row = {}
        for _, row in self._data.iterrows():
            self._compound_to_row[str(row["compound"])] = {
                "compound": str(row["compound"]),
                "a": float(row["a"]),
                "TCDW1": float(row["TCDW1"]),
                "TCDW2": float(row["TCDW2"]) if pd.notna(row["TCDW2"]) else float("nan"),
            }

        if not self._compounds:
            raise RuntimeError("No compounds available after loading the dataset.")

        first_compound = self._compounds[0]
        self._param_values["compound"] = first_compound
        self._param_values["a_query"] = float(self._compound_to_row[first_compound]["a"])

    def _normalize_compound_name(self, value: Any) -> str:
        """
        Normalize a compound label for case-insensitive matching.
        """
        text = str(value).strip()
        text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
        return text.lower()

    # -------------------------------------------------------------------------
    # Interpolation and trend analysis
    # -------------------------------------------------------------------------

    def _setup_interpolation(self) -> None:
        """
        Set up 1D interpolation of transition temperatures versus lattice parameter a.
        """
        self._interpolators = {}
        self._interp_arrays = {}

        a_values = self._data["a"].to_numpy(dtype=float)

        for target in ("TCDW1", "TCDW2"):
            y_values = self._data[target].to_numpy(dtype=float)
            mask = np.isfinite(a_values) & np.isfinite(y_values)

            if np.count_nonzero(mask) == 0:
                continue

            grouped = (
                pd.DataFrame({"a": a_values[mask], target: y_values[mask]})
                .groupby("a", as_index=False)
                .mean()
                .sort_values("a", kind="mergesort")
            )

            x = grouped["a"].to_numpy(dtype=float)
            y = grouped[target].to_numpy(dtype=float)

            self._interp_arrays[target] = (x, y)

            if HAS_SCIPY and len(x) >= 2:
                self._interpolators[target] = interp1d(
                    x,
                    y,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )

    def _linear_slope(self, x: np.ndarray, y: np.ndarray) -> float:
        """Return the best-fit linear slope dy/dx, or NaN if insufficient data."""
        mask = np.isfinite(x) & np.isfinite(y)
        if np.count_nonzero(mask) < 2:
            return float("nan")
        slope = np.polyfit(x[mask], y[mask], 1)[0]
        return float(slope)

    def _direction_from_slope(self, slope: float) -> str:
        """Convert a slope into a human-readable trend description."""
        if not np.isfinite(slope):
            return "is unavailable"
        if slope > 0:
            return "increases"
        if slope < 0:
            return "decreases"
        return "is approximately constant"

    def _analyze_trends(self) -> None:
        """
        Analyze the dataset to produce summary trend parameters.
        """
        a_vals = self._data["a"].to_numpy(dtype=float)
        t1_vals = self._data["TCDW1"].to_numpy(dtype=float)
        t2_vals = self._data["TCDW2"].to_numpy(dtype=float)

        slope_t1 = self._linear_slope(a_vals, t1_vals)
        slope_t2 = self._linear_slope(a_vals, t2_vals)

        t1_text = self._direction_from_slope(slope_t1)
        t2_text = self._direction_from_slope(slope_t2)

        relationship_summary = (
            f"TCDW1 {t1_text} with increasing lattice parameter a; "
            f"TCDW2 {t2_text} with increasing a where the second transition is reported."
        )

        present_mask = np.isfinite(t2_vals)
        absent_mask = ~present_mask

        pattern_summary = "No TCDW2 values are reported in the loaded table."
        critical_a = float("nan")
        presence_rule = "none"

        if np.any(present_mask) and not np.any(absent_mask):
            pattern_summary = (
                "A second transition is reported for every compound present in the loaded table."
            )
            presence_rule = "all_present"
        elif np.any(absent_mask) and not np.any(present_mask):
            pattern_summary = (
                "No second transition is reported for any compound present in the loaded table."
            )
            presence_rule = "all_absent"
        elif np.any(present_mask) and np.any(absent_mask):
            a_present = a_vals[present_mask]
            a_absent = a_vals[absent_mask]
            spread = float(np.nanmax(a_vals) - np.nanmin(a_vals)) if len(a_vals) else 0.0
            tol = max(1e-12, 1e-6 * (spread + 1.0))

            max_present = float(np.nanmax(a_present))
            min_present = float(np.nanmin(a_present))
            max_absent = float(np.nanmax(a_absent))
            min_absent = float(np.nanmin(a_absent))

            if max_present <= min_absent + tol:
                critical_a = 0.5 * (max_present + min_absent)
                presence_rule = "smaller_a_present"
                pattern_summary = (
                    "The second transition appears only for smaller-a compounds and "
                    "is absent for larger-a compounds."
                )
            elif min_present >= max_absent - tol:
                critical_a = 0.5 * (min_present + max_absent)
                presence_rule = "larger_a_present"
                pattern_summary = (
                    "The second transition appears only for larger-a compounds and "
                    "is absent for smaller-a compounds."
                )
            else:
                presence_rule = "mixed"
                pattern_summary = (
                    "The second transition is reported for only part of the series, "
                    "without a single perfectly separating a-threshold in the loaded table."
                )

        self._trend_cache = {
            "slope_TCDW1_vs_a": slope_t1,
            "slope_TCDW2_vs_a": slope_t2,
            "relationship_summary": relationship_summary,
            "second_transition_pattern": pattern_summary,
            "critical_a_for_second_transition": critical_a,
            "presence_rule": presence_rule,
        }

    def _interpolate_value(self, key: str, x_query: float) -> float:
        """
        Interpolate one dependent variable as a function of lattice parameter a.
        """
        if key not in self._interp_arrays:
            return float("nan")

        x, y = self._interp_arrays[key]
        if len(x) == 0:
            return float("nan")

        x_query = float(x_query)

        if len(x) == 1:
            return float(y[0]) if np.isclose(x_query, x[0]) else float("nan")

        if x_query < float(x[0]) or x_query > float(x[-1]):
            return float("nan")

        if HAS_SCIPY and key in self._interpolators:
            value = self._interpolators[key](x_query)
            value = np.asarray(value).reshape(-1)[0]
            return float(value) if np.isfinite(value) else float("nan")

        value = np.interp(x_query, x, y)
        return float(value) if np.isfinite(value) else float("nan")

    def _predict_second_transition_presence(self, a_value: Optional[float] = None) -> int:
        """
        Predict whether a second transition is expected at the current `a_query`
        using the presence/absence pattern in the loaded table.
        """
        if a_value is None:
            a_value = self._param_values["a_query"]

        a_value = float(a_value)
        rule = self._trend_cache.get("presence_rule", "none")
        critical_a = self._trend_cache.get("critical_a_for_second_transition", float("nan"))

        if rule == "all_present":
            return 1
        if rule == "all_absent":
            return 0
        if rule == "smaller_a_present" and np.isfinite(critical_a):
            return int(a_value <= critical_a)
        if rule == "larger_a_present" and np.isfinite(critical_a):
            return int(a_value >= critical_a)

        # Fallback: nearest-neighbor classification in a-space.
        a_vals = self._data["a"].to_numpy(dtype=float)
        present = np.isfinite(self._data["TCDW2"].to_numpy(dtype=float))
        idx = int(np.nanargmin(np.abs(a_vals - a_value)))
        return int(bool(present[idx]))

    # -------------------------------------------------------------------------
    # Parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "material",
            label="Material",
            get_cmd=self._get_material,
            set_cmd=self._set_material,
            vals=Strings(),
        )

        self.add_parameter(
            "compound",
            label="Compound",
            get_cmd=self._get_compound,
            set_cmd=self._set_compound,
            vals=Strings(),
        )

        self.add_parameter(
            "a_query",
            label="Queried lattice parameter a",
            unit="Å",
            get_cmd=self._get_a_query,
            set_cmd=self._set_a_query,
            vals=Numbers(self._a_min, self._a_max),
        )

        self.add_parameter(
            "a",
            label="Lattice parameter a",
            unit="Å",
            get_cmd=self._get_a,
        )

        self.add_parameter(
            "TCDW1",
            label="First CDW transition temperature",
            unit="K",
            get_cmd=self._get_TCDW1,
        )

        self.add_parameter(
            "TCDW2",
            label="Second CDW transition temperature",
            unit="K",
            get_cmd=self._get_TCDW2,
        )

        self.add_parameter(
            "second_transition_reported",
            label="Second transition reported for selected compound",
            get_cmd=self._get_second_transition_reported,
        )

        self.add_parameter(
            "TCDW1_from_a",
            label="Interpolated TCDW1 from a",
            unit="K",
            get_cmd=self._get_TCDW1_from_a,
        )

        self.add_parameter(
            "TCDW2_from_a",
            label="Interpolated TCDW2 from a",
            unit="K",
            get_cmd=self._get_TCDW2_from_a,
        )

        self.add_parameter(
            "second_transition_expected",
            label="Expected second transition from a",
            get_cmd=self._get_second_transition_expected,
        )

        self.add_parameter(
            "slope_TCDW1_vs_a",
            label="Slope of TCDW1 versus a",
            unit="K/Å",
            get_cmd=self._get_slope_TCDW1_vs_a,
        )

        self.add_parameter(
            "slope_TCDW2_vs_a",
            label="Slope of TCDW2 versus a",
            unit="K/Å",
            get_cmd=self._get_slope_TCDW2_vs_a,
        )

        self.add_parameter(
            "critical_a_for_second_transition",
            label="Critical a for second-transition occurrence",
            unit="Å",
            get_cmd=self._get_critical_a_for_second_transition,
        )

        self.add_parameter(
            "relationship_summary",
            label="Relationship summary",
            get_cmd=self._get_relationship_summary,
        )

        self.add_parameter(
            "second_transition_pattern",
            label="Second-transition pattern",
            get_cmd=self._get_second_transition_pattern,
        )

    # -------------------------------------------------------------------------
    # Compound and query setters/getters
    # -------------------------------------------------------------------------

    def _get_material(self) -> str:
        """Return the currently selected material identifier."""
        return self._get_compound()

    def _set_material(self, value: Union[str, Any]) -> None:
        """Set the selected material identifier via the compound lookup."""
        self._set_compound(value)

    def _get_compound(self) -> str:
        """Return the currently selected compound identifier."""
        return str(self._param_values["compound"])

    def _set_compound(self, value: Union[str, Any]) -> None:
        """
        Set the selected compound.

        Matching is case-insensitive and whitespace-insensitive. When the compound
        changes, `a_query` is also updated to the selected compound's lattice parameter.
        """
        candidate = self._normalize_compound_name(value)
        if candidate not in self._compound_lookup:
            valid = ", ".join(self._compounds)
            raise ValueError(f"Unknown compound {value!r}. Valid options are: {valid}")

        compound = self._compound_lookup[candidate]
        self._param_values["compound"] = compound

        row = self._compound_to_row[compound]
        self._param_values["a_query"] = float(row["a"])

        # Keep parameter cache consistent when possible.
        if hasattr(self, "a_query"):
            try:
                self.a_query.cache.set(self._param_values["a_query"])
            except Exception:
                pass

    def _get_a_query(self) -> float:
        """Return the current interpolation query value for lattice parameter a."""
        return float(self._param_values["a_query"])

    def _set_a_query(self, value: Union[int, float]) -> None:
        """Set the lattice-parameter query value used for interpolation."""
        value = float(value)
        if not np.isfinite(value):
            raise ValueError("a_query must be a finite number.")
        if value < self._a_min or value > self._a_max:
            raise ValueError(
                f"a_query={value} is outside the valid data range [{self._a_min}, {self._a_max}] Å."
            )
        self._param_values["a_query"] = value

    def _selected_row(self) -> Dict[str, Any]:
        """Return the canonical row dictionary for the currently selected compound."""
        compound = self._param_values["compound"]
        return self._compound_to_row[str(compound)]

    # -------------------------------------------------------------------------
    # Readout parameters for selected compound
    # -------------------------------------------------------------------------

    def _get_a(self) -> float:
        """Current lattice parameter a represented by the active query state."""
        return float(self._param_values["a_query"])

    def _get_TCDW1(self) -> float:
        """First transition temperature TCDW1 at the current lattice parameter."""
        return self._get_TCDW1_from_a()

    def _get_TCDW2(self) -> float:
        """Second transition temperature TCDW2 at the current lattice parameter."""
        return self._get_TCDW2_from_a()

    def _get_second_transition_reported(self) -> int:
        """
        Return 1 if TCDW2 is reported at the current lattice parameter, otherwise 0.
        """
        t2 = self._get_TCDW2()
        return int(np.isfinite(t2))

    # -------------------------------------------------------------------------
    # Interpolated readout parameters from a_query
    # -------------------------------------------------------------------------

    def _get_TCDW1_from_a(self) -> float:
        """Interpolated TCDW1 at the current `a_query`."""
        return self._interpolate_value("TCDW1", self._param_values["a_query"])

    def _get_TCDW2_from_a(self) -> float:
        """Interpolated TCDW2 at the current `a_query`."""
        return self._interpolate_value("TCDW2", self._param_values["a_query"])

    def _get_second_transition_expected(self) -> int:
        """Predicted presence (1) or absence (0) of the second transition at `a_query`."""
        return int(self._predict_second_transition_presence())

    # -------------------------------------------------------------------------
    # Derived trend-analysis parameters
    # -------------------------------------------------------------------------

    def _get_slope_TCDW1_vs_a(self) -> float:
        """Best-fit slope dTCDW1/da across the loaded dataset."""
        return float(self._trend_cache.get("slope_TCDW1_vs_a", float("nan")))

    def _get_slope_TCDW2_vs_a(self) -> float:
        """Best-fit slope dTCDW2/da across the loaded dataset."""
        return float(self._trend_cache.get("slope_TCDW2_vs_a", float("nan")))

    def _get_critical_a_for_second_transition(self) -> float:
        """
        Estimated threshold a separating presence/absence of the second transition,
        if the dataset supports a clean single-threshold interpretation.
        """
        return float(self._trend_cache.get("critical_a_for_second_transition", float("nan")))

    def _get_relationship_summary(self) -> str:
        """
        Human-readable summary of how lattice parameter a relates to TCDW1 and TCDW2.
        """
        return str(self._trend_cache.get("relationship_summary", ""))

    def _get_second_transition_pattern(self) -> str:
        """
        Human-readable summary of the occurrence pattern of the second transition.
        """
        return str(self._trend_cache.get("second_transition_pattern", ""))

    # -------------------------------------------------------------------------
    # Instrument metadata and snapshot support
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-4NAZUKVH5",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard QCoDeS snapshot with data provenance and summary fields.
        """
        snap = super().snapshot_base(
            update=update,
            params_to_skip_update=params_to_skip_update,
        )
        snap["data_file"] = str(self.data_file)
        snap["using_fallback_data"] = bool(self._using_fallback_data)
        snap["load_error"] = str(self._load_error)
        snap["raw_columns"] = list(self._raw_columns)
        snap["n_compounds"] = int(len(self._compounds))
        snap["compounds"] = list(self._compounds)
        snap["a_range"] = [float(self._a_min), float(self._a_max)]
        snap["has_scipy"] = bool(HAS_SCIPY)
        return snap


__all__ = ["Device_QDB_4NAZUKVH5"]

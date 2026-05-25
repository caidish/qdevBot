"""
Auto-generated QCoDeS virtual instrument for
QDB-1Y32UGYAL

This instrument wraps a post-processed CSV export containing temperature/field
setpoints and sampled values together with complex-response quantities reported
in both polar and Cartesian form.

The raw phase-like quantities are treated as radians because the numerical scale
in the provided sample rows is much more consistent with radians than degrees.
"""

from __future__ import annotations

import time
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Enum, Ints, Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import LinearNDInterpolator

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_1Y32UGYAL(
    DummyBase
):
    """
    Virtual instrument backed by a single 11 GPa analysis CSV.

    The instrument exposes:
      - independent controls: perm, setT, setBz
      - direct measured/derived response channels from the CSV
      - analysis parameters that estimate a temperature-dependent onset or
        crossover and quantify robustness across available perm settings

    Interpolation strategy:
      - perm is treated as a discrete selector, not a continuous interpolation axis
      - within the selected perm trace, the response is interpolated versus
        temperature and, if needed, effective magnetic field
      - field interpolation uses an internal effective field column that prefers
        setBz when present and otherwise falls back to sampBz
    """

    DEFAULT_DATA_FILE = (
        r".data\QDB-1Y32UGYAL_11GPa.csv"
    )
    CONTRIBUTION_ID = (
        'QDB-1Y32UGYAL'
    )
    NOMINAL_PRESSURE_GPA = 11.0

    CSV_COLUMNS = [
        "perm",
        "setT",
        "sampT",
        "setBz",
        "sampBz",
        "r",
        "phase",
        "rerr",
        "phierr",
        "x",
        "xerr",
        "y",
        "yerr",
    ]
    MEASUREMENT_COLUMNS = [
        "sampT",
        "sampBz",
        "r",
        "phase",
        "rerr",
        "phierr",
        "x",
        "xerr",
        "y",
        "yerr",
    ]
    INTERNAL_EFFECTIVE_FIELD = "_effectiveBz"
    ANALYSIS_CHANNELS = ("r", "x", "y", "phase")
    ERROR_COLUMN_MAP = {"r": "rerr", "x": "xerr", "y": "yerr", "phase": "phierr"}

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV path. If omitted, the provided default file is used.
            **kwargs: Forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(str(data_file or self.DEFAULT_DATA_FILE))
        self._data: Optional[pd.DataFrame] = None
        self._available_perms = np.array([0], dtype=int)
        self._perm_tables: Dict[int, pd.DataFrame] = {}
        self._interp_cache: Dict[Tuple[int, str], Dict[str, Any]] = {}
        self._feature_cache: Dict[str, Any] = {}

        self._temp_min = 0.0
        self._temp_max = 300.0
        self._field_min = 0.0
        self._field_max = 0.0
        self._global_multifield = False

        self._param_values: Dict[str, Any] = {}
        self._param_timestamps: Dict[str, float] = {}

        self._load_data(data_file or self.DEFAULT_DATA_FILE)
        self._prepare_data()
        self._initialize_state()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and preparation
    # -------------------------------------------------------------------------

    def _candidate_paths(self, raw_path: str) -> List[Any]:
        """Generate candidate file paths to try for CSV loading."""
        candidates: List[Any] = []
        seen = set()

        def _add(candidate: Any) -> None:
            key = str(candidate)
            if key not in seen:
                seen.add(key)
                candidates.append(candidate)

        _add(raw_path)
        try:
            _add(Path(raw_path))
        except Exception:
            pass

        try:
            path_obj = Path(raw_path)
            if not path_obj.is_absolute():
                here = Path(__file__).resolve().parent
                _add(here / path_obj)
                _add(Path.cwd() / path_obj)
        except Exception:
            pass

        return candidates

    def _load_data(self, data_file: str) -> None:
        """Load CSV data into a DataFrame."""
        last_error: Optional[BaseException] = None
        loaded = False

        for candidate in self._candidate_paths(str(data_file)):
            try:
                self._data = pd.read_csv(candidate)
                self.data_file = Path(str(candidate))
                loaded = True
                break
            except FileNotFoundError as exc:
                last_error = exc
            except OSError as exc:
                last_error = exc
            except Exception as exc:
                last_error = exc

        if not loaded:
            self._data = None
            msg = f"Data file '{data_file}' could not be loaded."
            if last_error is not None:
                msg += f" Last error: {last_error}"
            warnings.warn(msg)

    def _prepare_data(self) -> None:
        """Clean, type-cast, and index the loaded data."""
        if self._data is None or self._data.empty:
            self._data = None
            self._available_perms = np.array([0], dtype=int)
            self._perm_tables = {}
            self._temp_min, self._temp_max = 0.0, 300.0
            self._field_min, self._field_max = 0.0, 0.0
            self._global_multifield = False
            return

        df = self._data.copy()
        df.columns = [str(c).strip() for c in df.columns]

        missing = [col for col in self.CSV_COLUMNS if col not in df.columns]
        if missing:
            warnings.warn(f"Missing expected CSV columns {missing}; filling them with NaN.")
            for col in missing:
                df[col] = np.nan

        df = df[self.CSV_COLUMNS].copy()
        for col in self.CSV_COLUMNS:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        df[self.INTERNAL_EFFECTIVE_FIELD] = np.where(
            np.isfinite(df["setBz"].to_numpy(dtype=float)),
            df["setBz"].to_numpy(dtype=float),
            df["sampBz"].to_numpy(dtype=float),
        )

        self._data = df

        perm_values = df["perm"].to_numpy(dtype=float)
        finite_perm_values = perm_values[np.isfinite(perm_values)]
        if finite_perm_values.size > 0:
            self._available_perms = np.unique(np.rint(finite_perm_values).astype(int))
        else:
            self._available_perms = np.array([0], dtype=int)

        setT_values = df["setT"].to_numpy(dtype=float)
        sampT_values = df["sampT"].to_numpy(dtype=float)
        if np.isfinite(setT_values).sum() >= 2:
            self._temp_min, self._temp_max = self._safe_minmax(setT_values, (0.0, 300.0))
        else:
            self._temp_min, self._temp_max = self._safe_minmax(sampT_values, (0.0, 300.0))

        field_values = df[self.INTERNAL_EFFECTIVE_FIELD].to_numpy(dtype=float)
        self._field_min, self._field_max = self._safe_minmax(field_values, (0.0, 0.0))

        finite_field = field_values[np.isfinite(field_values)]
        self._global_multifield = np.unique(finite_field).size > 1

        self._perm_tables = {}
        rounded_perm = np.rint(df["perm"].to_numpy(dtype=float))
        for perm in self._available_perms:
            mask = np.isfinite(rounded_perm) & (rounded_perm.astype(int) == int(perm))
            sub = df.loc[mask].copy()
            if not sub.empty:
                sort_cols = [
                    c for c in ["setT", self.INTERNAL_EFFECTIVE_FIELD, "sampT"] if c in sub.columns
                ]
                sub.sort_values(sort_cols, inplace=True, kind="mergesort")
            self._perm_tables[int(perm)] = sub

    def _initialize_state(self) -> None:
        """Initialize user-facing control values."""
        default_perm = int(self._available_perms[0]) if self._available_perms.size else 0
        default_setT = self._temp_min if np.isfinite(self._temp_min) else 0.0
        default_setBz = self._field_min if np.isfinite(self._field_min) else 0.0

        if self._data is not None and not self._data.empty:
            first_row = self._data.iloc[0]
            if np.isfinite(first_row.get("perm", np.nan)):
                default_perm = int(np.rint(float(first_row["perm"])))
            if np.isfinite(first_row.get("setT", np.nan)):
                default_setT = float(first_row["setT"])
            elif np.isfinite(first_row.get("sampT", np.nan)):
                default_setT = float(first_row["sampT"])
            if np.isfinite(first_row.get(self.INTERNAL_EFFECTIVE_FIELD, np.nan)):
                default_setBz = float(first_row[self.INTERNAL_EFFECTIVE_FIELD])

        self._param_values = {
            "perm": default_perm,
            "setT": float(default_setT),
            "sampT": float(default_setT),
            "setBz": float(default_setBz),
            "analysis_channel": "r",
            "analysis_threshold_sigma": 3.0,
            "analysis_onset_fraction": 0.25,
            "analysis_min_points": 5,
        }

        now = time.time()
        self._param_timestamps = {key: now for key in self._param_values}

    # -------------------------------------------------------------------------
    # QCoDeS parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        perm_min = int(np.min(self._available_perms)) if self._available_perms.size else 0
        perm_max = int(np.max(self._available_perms)) if self._available_perms.size else 0

        self.add_parameter(
            "pressure_gpa",
            label="Nominal pressure",
            unit="GPa",
            get_cmd=lambda: float(self.NOMINAL_PRESSURE_GPA),
        )

        self.add_parameter(
            "perm",
            label="Permutation index",
            unit="1",
            get_cmd=lambda: int(self._param_values["perm"]),
            set_cmd=lambda val: self._set_param("perm", int(val)),
            vals=Ints(perm_min, perm_max),
        )

        self.add_parameter(
            "resolved_perm",
            label="Resolved permutation index",
            unit="1",
            get_cmd=self._get_resolved_perm,
        )

        self.add_parameter(
            "setT",
            label="Temperature setpoint",
            unit="K",
            get_cmd=lambda: float(self._param_values["setT"]),
            set_cmd=lambda val: self._set_param("setT", float(val)),
            vals=self._make_numbers_validator(self._temp_min, self._temp_max),
        )

        self.add_parameter(
            "setBz",
            label="Requested out-of-plane field",
            unit="T",
            get_cmd=lambda: float(self._param_values["setBz"]),
            set_cmd=lambda val: self._set_param("setBz", float(val)),
            vals=self._make_numbers_validator(self._field_min, self._field_max),
        )

        self.add_parameter(
            "resolved_setBz",
            label="Resolved out-of-plane field",
            unit="T",
            get_cmd=self._get_resolved_setBz,
        )

        self.add_parameter(
            "analysis_channel",
            label="Feature-analysis channel",
            get_cmd=lambda: str(self._param_values["analysis_channel"]),
            set_cmd=lambda val: self._set_param("analysis_channel", str(val)),
            vals=Enum(*self.ANALYSIS_CHANNELS),
        )

        self.add_parameter(
            "analysis_threshold_sigma",
            label="Feature threshold",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_threshold_sigma"]),
            set_cmd=lambda val: self._set_param("analysis_threshold_sigma", float(val)),
            vals=Numbers(0.1, 100.0),
        )

        self.add_parameter(
            "analysis_onset_fraction",
            label="Onset fraction of full change",
            unit="1",
            get_cmd=lambda: float(self._param_values["analysis_onset_fraction"]),
            set_cmd=lambda val: self._set_param("analysis_onset_fraction", float(val)),
            vals=Numbers(0.01, 1.0),
        )

        self.add_parameter(
            "analysis_min_points",
            label="Minimum points for feature analysis",
            unit="1",
            get_cmd=lambda: int(self._param_values["analysis_min_points"]),
            set_cmd=lambda val: self._set_param("analysis_min_points", int(val)),
            vals=Ints(3, 10000),
        )

        self.add_parameter(
            "selected_perm_point_count",
            label="Points in selected perm trace",
            unit="1",
            get_cmd=self._get_selected_perm_point_count,
        )

        self.add_parameter(
            "sampT",
            label="Sampled temperature",
            unit="K",
            get_cmd=lambda: self._get_measurement("sampT"),
            set_cmd=lambda val: self._set_param("sampT", float(val)),
            vals=self._make_numbers_validator(self._temp_min, self._temp_max),
        )
        self.add_parameter(
            "sampBz",
            label="Sampled out-of-plane field",
            unit="T",
            get_cmd=lambda: self._get_measurement("sampBz"),
        )
        self.add_parameter(
            "r",
            label="Complex-response magnitude",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("r"),
        )
        self.add_parameter(
            "phase",
            label="Complex-response phase",
            unit="rad",
            get_cmd=lambda: self._get_measurement("phase"),
        )
        self.add_parameter(
            "phase_deg",
            label="Complex-response phase",
            unit="deg",
            get_cmd=lambda: self._get_measurement("phase_deg"),
        )
        self.add_parameter(
            "rerr",
            label="Magnitude uncertainty",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("rerr"),
        )
        self.add_parameter(
            "phierr",
            label="Phase uncertainty",
            unit="rad",
            get_cmd=lambda: self._get_measurement("phierr"),
        )
        self.add_parameter(
            "phierr_deg",
            label="Phase uncertainty",
            unit="deg",
            get_cmd=lambda: self._get_measurement("phierr_deg"),
        )
        self.add_parameter(
            "x",
            label="Cartesian x component",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("x"),
        )
        self.add_parameter(
            "xerr",
            label="Cartesian x uncertainty",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("xerr"),
        )
        self.add_parameter(
            "y",
            label="Cartesian y component",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("y"),
        )
        self.add_parameter(
            "yerr",
            label="Cartesian y uncertainty",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("yerr"),
        )

        self.add_parameter(
            "temperature_offset",
            label="Sample minus set temperature",
            unit="K",
            get_cmd=lambda: self._get_measurement("temperature_offset"),
        )
        self.add_parameter(
            "field_offset",
            label="Sample minus requested field",
            unit="T",
            get_cmd=lambda: self._get_measurement("field_offset"),
        )
        self.add_parameter(
            "recomputed_r",
            label="Magnitude from x and y",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("recomputed_r"),
        )
        self.add_parameter(
            "recomputed_phase",
            label="Phase from x and y",
            unit="rad",
            get_cmd=lambda: self._get_measurement("recomputed_phase"),
        )
        self.add_parameter(
            "magnitude_residual",
            label="r minus sqrt(x^2+y^2)",
            unit="arb. u.",
            get_cmd=lambda: self._get_measurement("magnitude_residual"),
        )

        self.add_parameter(
            "selected_perm_feature_temperature",
            label="Selected-perm feature temperature",
            unit="K",
            get_cmd=self._get_selected_perm_feature_temperature,
        )
        self.add_parameter(
            "selected_perm_onset_temperature",
            label="Selected-perm onset temperature",
            unit="K",
            get_cmd=lambda: self._get_selected_perm_analysis("onset_temperature"),
        )
        self.add_parameter(
            "selected_perm_crossover_temperature",
            label="Selected-perm crossover temperature",
            unit="K",
            get_cmd=lambda: self._get_selected_perm_analysis("crossover_temperature"),
        )
        self.add_parameter(
            "selected_perm_feature_strength",
            label="Selected-perm feature strength",
            unit="1",
            get_cmd=lambda: self._get_selected_perm_analysis("strength"),
        )
        self.add_parameter(
            "selected_perm_feature_present",
            label="Selected-perm feature present",
            unit="1",
            get_cmd=self._get_selected_perm_feature_present,
        )

        self.add_parameter(
            "feature_temperature",
            label="Robust feature temperature",
            unit="K",
            get_cmd=self._get_feature_temperature,
        )
        self.add_parameter(
            "feature_temperature_spread",
            label="Robust feature temperature spread",
            unit="K",
            get_cmd=self._get_feature_temperature_spread,
        )
        self.add_parameter(
            "robust_onset_temperature",
            label="Robust onset temperature",
            unit="K",
            get_cmd=lambda: self._get_global_analysis_value("robust_onset_temperature"),
        )
        self.add_parameter(
            "robust_onset_temperature_std",
            label="Robust onset temperature std",
            unit="K",
            get_cmd=lambda: self._get_global_analysis_value("robust_onset_temperature_std"),
        )
        self.add_parameter(
            "robust_crossover_temperature",
            label="Robust crossover temperature",
            unit="K",
            get_cmd=lambda: self._get_global_analysis_value("robust_crossover_temperature"),
        )
        self.add_parameter(
            "robust_crossover_temperature_std",
            label="Robust crossover temperature std",
            unit="K",
            get_cmd=lambda: self._get_global_analysis_value("robust_crossover_temperature_std"),
        )
        self.add_parameter(
            "onset_support_fraction",
            label="Onset support fraction",
            unit="1",
            get_cmd=lambda: self._get_global_analysis_value("onset_support_fraction"),
        )
        self.add_parameter(
            "onset_support_count",
            label="Onset support count",
            unit="1",
            get_cmd=lambda: self._get_global_analysis_value("onset_support_count"),
        )
        self.add_parameter(
            "crossover_support_fraction",
            label="Crossover support fraction",
            unit="1",
            get_cmd=lambda: self._get_global_analysis_value("crossover_support_fraction"),
        )
        self.add_parameter(
            "crossover_support_count",
            label="Crossover support count",
            unit="1",
            get_cmd=lambda: self._get_global_analysis_value("crossover_support_count"),
        )
        self.add_parameter(
            "total_perm_count",
            label="Total available perm count",
            unit="1",
            get_cmd=lambda: int(self._get_global_analysis_value("total_perm_count")),
        )
        self.add_parameter(
            "consensus_score",
            label="Feature consensus score",
            unit="1",
            get_cmd=lambda: self._get_global_analysis_value("consensus_score"),
        )
        self.add_parameter(
            "feature_kind_code",
            label="Feature kind code",
            unit="1",
            get_cmd=self._get_feature_kind_code,
        )
        self.add_parameter(
            "feature_summary",
            label="Feature summary",
            get_cmd=self._get_feature_summary_text,
        )

    # -------------------------------------------------------------------------
    # Parameter setters / helpers
    # -------------------------------------------------------------------------

    def _set_param(self, param_name: str, value: Any) -> None:
        """Generic internal setter."""
        if param_name == "perm":
            self._param_values[param_name] = int(value)
        elif param_name == "analysis_channel":
            self._param_values[param_name] = str(value)
            self._invalidate_feature_cache()
        elif param_name == "analysis_threshold_sigma":
            self._param_values[param_name] = float(value)
            self._invalidate_feature_cache()
        elif param_name == "analysis_onset_fraction":
            self._param_values[param_name] = float(value)
            self._invalidate_feature_cache()
        elif param_name == "analysis_min_points":
            self._param_values[param_name] = int(value)
            self._invalidate_feature_cache()
        elif param_name in ("setT", "setBz"):
            self._param_values[param_name] = float(value)
            if param_name == "setBz":
                self._invalidate_feature_cache()
        else:
            self._param_values[param_name] = value

        self._param_timestamps[param_name] = time.time()

    def _invalidate_feature_cache(self) -> None:
        """Invalidate cached feature analysis."""
        self._feature_cache = {}

    def _safe_minmax(self, values: np.ndarray, default: Tuple[float, float]) -> Tuple[float, float]:
        """Return finite min/max or a default tuple."""
        arr = np.asarray(values, dtype=float).ravel()
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float(default[0]), float(default[1])
        return float(np.min(arr)), float(np.max(arr))

    def _make_numbers_validator(self, min_value: float, max_value: float) -> Numbers:
        """
        Create a QCoDeS Numbers validator with a strictly increasing range.

        QCoDeS requires max_value > min_value. When the data only provides a
        single setpoint/value or no file is available, min and max can be equal.
        In that case, expand the interval slightly around the value.
        """
        try:
            lo = float(min_value)
            hi = float(max_value)
        except Exception:
            return Numbers()

        if not np.isfinite(lo) or not np.isfinite(hi):
            return Numbers()

        if hi <= lo:
            pad = max(1e-9, abs(lo) * 1e-9)
            lo -= pad
            hi += pad

        return Numbers(lo, hi)

    def _resolve_perm(self, requested_perm: Optional[int] = None) -> int:
        """Resolve a requested perm to the nearest available discrete perm."""
        if self._available_perms.size == 0:
            return 0
        req = int(self._param_values["perm"] if requested_perm is None else requested_perm)
        idx = int(np.argmin(np.abs(self._available_perms - req)))
        return int(self._available_perms[idx])

    def _get_resolved_perm(self) -> int:
        """Read-only parameter: actual nearest available perm."""
        return self._resolve_perm()

    def _resolve_field_value(
        self, requested_field: Optional[float] = None, perm: Optional[int] = None
    ) -> float:
        """Resolve field to nearest available value in the selected perm trace."""
        req = float(self._param_values["setBz"] if requested_field is None else requested_field)

        subset = None
        if perm is not None:
            subset = self._perm_tables.get(int(perm))
        else:
            subset = self._perm_tables.get(self._resolve_perm())

        if subset is None or subset.empty:
            return req

        vals = subset[self.INTERNAL_EFFECTIVE_FIELD].to_numpy(dtype=float)
        vals = vals[np.isfinite(vals)]
        if vals.size == 0:
            return req

        unique_vals = np.unique(vals)
        idx = int(np.argmin(np.abs(unique_vals - req)))
        return float(unique_vals[idx])

    def _get_resolved_setBz(self) -> float:
        """Read-only parameter: actual nearest available field value."""
        return self._resolve_field_value(perm=self._resolve_perm())

    def _get_selected_perm_point_count(self) -> int:
        """Number of rows in the resolved perm trace."""
        perm = self._resolve_perm()
        subset = self._perm_tables.get(perm)
        return int(len(subset)) if subset is not None else 0

    # -------------------------------------------------------------------------
    # Interpolation helpers
    # -------------------------------------------------------------------------

    def _choose_interp_temp_column(self, subset: pd.DataFrame) -> str:
        """Select the best available temperature axis for interpolation."""
        setT_unique = np.unique(
            subset["setT"].to_numpy(dtype=float)[np.isfinite(subset["setT"].to_numpy(dtype=float))]
        )
        sampT_unique = np.unique(
            subset["sampT"].to_numpy(dtype=float)[
                np.isfinite(subset["sampT"].to_numpy(dtype=float))
            ]
        )
        if setT_unique.size >= 2:
            return "setT"
        if sampT_unique.size >= 2:
            return "sampT"
        if setT_unique.size == 1:
            return "setT"
        return "sampT"

    def _circular_mean(self, angles: np.ndarray) -> float:
        """Mean angle for wrapped phase-like data."""
        arr = np.asarray(angles, dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float("nan")
        return float(np.angle(np.mean(np.exp(1j * arr))))

    def _wrap_phase(self, value: float) -> float:
        """Wrap phase to [-pi, pi]."""
        if not np.isfinite(value):
            return float("nan")
        return float(np.angle(np.exp(1j * value)))

    def _build_1d_payload(self, subset: pd.DataFrame, column: str) -> Dict[str, Any]:
        """Build a cached 1D interpolation payload for a single perm and column."""
        temp_col = self._choose_interp_temp_column(subset)
        work = subset[[temp_col, column]].copy()
        work = work.dropna(subset=[temp_col, column])

        if work.empty:
            return {"mode": "none"}

        rows: List[Tuple[float, float]] = []
        if column == "phase":
            for temp_val, grp in work.groupby(temp_col, sort=True):
                phase_val = self._circular_mean(grp[column].to_numpy(dtype=float))
                if np.isfinite(temp_val) and np.isfinite(phase_val):
                    rows.append((float(temp_val), float(phase_val)))
            if not rows:
                return {"mode": "none"}
            x = np.array([row[0] for row in rows], dtype=float)
            y = np.unwrap(np.array([row[1] for row in rows], dtype=float))
            order = np.argsort(x)
            return {
                "mode": "1d",
                "temp_col": temp_col,
                "x": x[order],
                "y": y[order],
                "phase_wrapped": True,
            }

        grouped = work.groupby(temp_col, sort=True, as_index=False)[column].mean()
        x = grouped[temp_col].to_numpy(dtype=float)
        y = grouped[column].to_numpy(dtype=float)

        if x.size == 0:
            return {"mode": "none"}

        order = np.argsort(x)
        return {
            "mode": "1d",
            "temp_col": temp_col,
            "x": x[order],
            "y": y[order],
            "phase_wrapped": False,
        }

    def _build_2d_payload(self, subset: pd.DataFrame, column: str) -> Dict[str, Any]:
        """Build a cached 2D interpolation payload for a single perm and column."""
        temp_col = self._choose_interp_temp_column(subset)
        work = subset[[temp_col, self.INTERNAL_EFFECTIVE_FIELD, column]].copy()
        work = work.dropna(subset=[temp_col, self.INTERNAL_EFFECTIVE_FIELD, column])

        if work.empty:
            return {"mode": "none"}

        rows: List[Tuple[float, float, float]] = []
        if column == "phase":
            for (temp_val, field_val), grp in work.groupby(
                [temp_col, self.INTERNAL_EFFECTIVE_FIELD], sort=True
            ):
                phase_val = self._circular_mean(grp[column].to_numpy(dtype=float))
                if np.isfinite(temp_val) and np.isfinite(field_val) and np.isfinite(phase_val):
                    rows.append((float(temp_val), float(field_val), float(phase_val)))
            if not rows:
                return {"mode": "none"}
            pts_temp = np.array([row[0] for row in rows], dtype=float)
            pts_field = np.array([row[1] for row in rows], dtype=float)
            z = np.unwrap(np.array([row[2] for row in rows], dtype=float))
            phase_wrapped = True
        else:
            grouped = work.groupby(
                [temp_col, self.INTERNAL_EFFECTIVE_FIELD], sort=True, as_index=False
            )[column].mean()
            pts_temp = grouped[temp_col].to_numpy(dtype=float)
            pts_field = grouped[self.INTERNAL_EFFECTIVE_FIELD].to_numpy(dtype=float)
            z = grouped[column].to_numpy(dtype=float)
            phase_wrapped = False

        if z.size < 3:
            return {"mode": "none"}

        tmin, tmax = self._safe_minmax(pts_temp, (0.0, 1.0))
        bmin, bmax = self._safe_minmax(pts_field, (0.0, 1.0))
        tspan = max(tmax - tmin, 1.0)
        bspan = max(bmax - bmin, 1.0)

        norm_points = np.column_stack(
            [
                (pts_temp - tmin) / tspan,
                (pts_field - bmin) / bspan,
            ]
        )

        payload: Dict[str, Any] = {
            "mode": "2d",
            "temp_col": temp_col,
            "points": norm_points,
            "z": z,
            "tmin": tmin,
            "tspan": tspan,
            "bmin": bmin,
            "bspan": bspan,
            "phase_wrapped": phase_wrapped,
        }

        if HAS_SCIPY:
            try:
                payload["interpolator"] = LinearNDInterpolator(norm_points, z, fill_value=np.nan)
            except Exception:
                pass

        return payload

    def _get_interp_payload(self, perm: int, column: str) -> Dict[str, Any]:
        """Get or build interpolation payload for one perm/column pair."""
        key = (int(perm), str(column))
        if key in self._interp_cache:
            return self._interp_cache[key]

        subset = self._perm_tables.get(int(perm))
        if subset is None or subset.empty:
            payload = {"mode": "none"}
        else:
            field_vals = subset[self.INTERNAL_EFFECTIVE_FIELD].to_numpy(dtype=float)
            field_unique = np.unique(field_vals[np.isfinite(field_vals)])
            temp_col = self._choose_interp_temp_column(subset)
            temp_vals = subset[temp_col].to_numpy(dtype=float)
            temp_unique = np.unique(temp_vals[np.isfinite(temp_vals)])

            if field_unique.size > 1 and temp_unique.size > 1:
                payload = self._build_2d_payload(subset, column)
                if payload.get("mode") == "none":
                    payload = self._build_1d_payload(subset, column)
            else:
                payload = self._build_1d_payload(subset, column)

        self._interp_cache[key] = payload
        return payload

    def _interpolate_from_payload(
        self, payload: Dict[str, Any], query_temp: float, query_field: float
    ) -> float:
        """Evaluate a cached interpolation payload."""
        mode = payload.get("mode", "none")
        if mode == "none":
            return float("nan")

        if mode == "1d":
            x = np.asarray(payload["x"], dtype=float)
            y = np.asarray(payload["y"], dtype=float)
            if x.size == 0 or y.size == 0:
                return float("nan")
            if x.size == 1:
                val = float(y[0])
            else:
                val = float(np.interp(query_temp, x, y))
            if payload.get("phase_wrapped", False):
                return self._wrap_phase(val)
            return val

        if mode == "2d":
            tmin = float(payload["tmin"])
            tspan = float(payload["tspan"])
            bmin = float(payload["bmin"])
            bspan = float(payload["bspan"])

            q = np.array(
                [[(query_temp - tmin) / tspan, (query_field - bmin) / bspan]],
                dtype=float,
            )

            if "interpolator" in payload:
                try:
                    interp_val = np.asarray(payload["interpolator"](q)).reshape(-1)
                    if interp_val.size > 0 and np.isfinite(interp_val[0]):
                        val = float(interp_val[0])
                        if payload.get("phase_wrapped", False):
                            return self._wrap_phase(val)
                        return val
                except Exception:
                    pass

            pts = np.asarray(payload["points"], dtype=float)
            z = np.asarray(payload["z"], dtype=float)
            if pts.size == 0 or z.size == 0:
                return float("nan")

            dists = np.hypot(pts[:, 0] - q[0, 0], pts[:, 1] - q[0, 1])
            if not np.isfinite(dists).any():
                return float("nan")
            idx = int(np.nanargmin(dists))
            val = float(z[idx])
            if payload.get("phase_wrapped", False):
                return self._wrap_phase(val)
            return val

        return float("nan")

    def _interpolate_column(
        self, column: str, perm: int, query_temp: float, query_field: float
    ) -> float:
        """Interpolate a base CSV column for the resolved perm."""
        payload = self._get_interp_payload(perm, column)
        return self._interpolate_from_payload(payload, query_temp, query_field)

    # -------------------------------------------------------------------------
    # Measurement getters
    # -------------------------------------------------------------------------

    def _get_measurement(self, param_name: str) -> float:
        """Read a measurement or derived quantity."""
        if self._data is None or self._data.empty:
            return float("nan")

        if param_name == "sampT":
            return float(self._param_values.get("sampT", self._param_values["setT"]))

        if param_name == "phase_deg":
            phase_val = self._get_measurement("phase")
            return float(np.degrees(phase_val)) if np.isfinite(phase_val) else float("nan")

        if param_name == "phierr_deg":
            phierr_val = self._get_measurement("phierr")
            return float(np.degrees(phierr_val)) if np.isfinite(phierr_val) else float("nan")

        if param_name == "temperature_offset":
            sampT = self._get_measurement("sampT")
            setT = float(self._param_values["setT"])
            return float(sampT - setT) if np.isfinite(sampT) else float("nan")

        if param_name == "field_offset":
            sampBz = self._get_measurement("sampBz")
            setBz = float(self._param_values["setBz"])
            return float(sampBz - setBz) if np.isfinite(sampBz) else float("nan")

        if param_name == "recomputed_r":
            x_val = self._get_measurement("x")
            y_val = self._get_measurement("y")
            if np.isfinite(x_val) and np.isfinite(y_val):
                return float(np.hypot(x_val, y_val))
            return float("nan")

        if param_name == "recomputed_phase":
            x_val = self._get_measurement("x")
            y_val = self._get_measurement("y")
            if np.isfinite(x_val) and np.isfinite(y_val):
                return float(np.angle(x_val + 1j * y_val))
            return float("nan")

        if param_name == "magnitude_residual":
            r_val = self._get_measurement("r")
            rr_val = self._get_measurement("recomputed_r")
            if np.isfinite(r_val) and np.isfinite(rr_val):
                return float(r_val - rr_val)
            return float("nan")

        if param_name not in self.MEASUREMENT_COLUMNS:
            return float("nan")

        perm = self._resolve_perm()
        query_temp = float(self._param_values.get("sampT", self._param_values["setT"]))
        query_field = self._resolve_field_value(perm=perm)

        return self._interpolate_column(param_name, perm, query_temp, query_field)

    # -------------------------------------------------------------------------
    # Feature analysis
    # -------------------------------------------------------------------------

    def _robust_mad(self, values: np.ndarray) -> float:
        """Median absolute deviation scaled to Gaussian sigma."""
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]
        if arr.size == 0:
            return float("nan")
        med = np.median(arr)
        return float(1.4826 * np.median(np.abs(arr - med)))

    def _moving_average(self, values: np.ndarray, window: int = 3) -> np.ndarray:
        """Edge-preserving moving average."""
        arr = np.asarray(values, dtype=float)
        if arr.size == 0 or window <= 1 or arr.size < window:
            return arr.copy()
        if window % 2 == 0:
            window += 1
        pad = window // 2
        padded = np.pad(arr, pad_width=pad, mode="edge")
        kernel = np.ones(window, dtype=float) / float(window)
        out = np.convolve(padded, kernel, mode="valid")
        return out[: arr.size]

    def _analysis_cache_key(self) -> Tuple[Any, ...]:
        """Build a cache key for the global feature analysis."""
        return (
            str(self._param_values["analysis_channel"]),
            float(self._param_values["analysis_threshold_sigma"]),
            float(self._param_values["analysis_onset_fraction"]),
            int(self._param_values["analysis_min_points"]),
            float(self._resolve_field_value()),
        )

    def _aggregate_trace_by_temp(
        self,
        temp: np.ndarray,
        signal: np.ndarray,
        error: Optional[np.ndarray] = None,
        phase_like: bool = False,
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Aggregate repeated temperatures into one point per temperature."""
        df = pd.DataFrame({"temp": temp, "signal": signal})
        if error is not None:
            df["error"] = error
        df = df.replace([np.inf, -np.inf], np.nan)
        df = df.dropna(subset=["temp", "signal"])

        if df.empty:
            return np.array([], dtype=float), np.array([], dtype=float), np.array([], dtype=float)

        rows: List[Tuple[float, float, float]] = []
        for temp_val, grp in df.groupby("temp", sort=True):
            sig = grp["signal"].to_numpy(dtype=float)
            if phase_like:
                sig_val = self._circular_mean(sig)
            else:
                sig_val = float(np.nanmean(sig))
            if "error" in grp:
                err = grp["error"].to_numpy(dtype=float)
                err_val = float(np.nanmean(err)) if np.isfinite(err).any() else float("nan")
            else:
                err_val = float("nan")
            if np.isfinite(temp_val) and np.isfinite(sig_val):
                rows.append((float(temp_val), float(sig_val), float(err_val)))

        if not rows:
            return np.array([], dtype=float), np.array([], dtype=float), np.array([], dtype=float)

        t = np.array([row[0] for row in rows], dtype=float)
        y = np.array([row[1] for row in rows], dtype=float)
        e = np.array([row[2] for row in rows], dtype=float)

        order = np.argsort(t)
        t = t[order]
        y = y[order]
        e = e[order]

        if phase_like and y.size > 1:
            y = np.unwrap(y)

        return t, y, e

    def _analyze_perm(self, perm: int) -> Dict[str, Any]:
        """Analyze a single perm trace for onset/crossover behaviour."""
        result: Dict[str, Any] = {
            "perm": int(perm),
            "point_count": 0,
            "onset_temperature": float("nan"),
            "crossover_temperature": float("nan"),
            "strength": float("nan"),
            "crossover_strength": float("nan"),
            "supports_onset": False,
            "supports_crossover": False,
            "temp_min": float("nan"),
            "temp_max": float("nan"),
            "baseline_high": float("nan"),
            "baseline_low": float("nan"),
            "amplitude": float("nan"),
            "noise_sigma": float("nan"),
        }

        subset = self._perm_tables.get(int(perm))
        if subset is None or subset.empty:
            return result

        channel = str(self._param_values["analysis_channel"])
        err_col = self.ERROR_COLUMN_MAP.get(channel)
        temp_col = (
            "sampT" if np.isfinite(subset["sampT"].to_numpy(dtype=float)).sum() >= 3 else "setT"
        )

        cols = [temp_col, channel, self.INTERNAL_EFFECTIVE_FIELD]
        if err_col is not None:
            cols.append(err_col)

        work = subset[cols].copy()
        work = work.replace([np.inf, -np.inf], np.nan)

        field_vals = work[self.INTERNAL_EFFECTIVE_FIELD].to_numpy(dtype=float)
        unique_fields = np.unique(field_vals[np.isfinite(field_vals)])
        resolved_field = self._resolve_field_value(perm=int(perm))
        if unique_fields.size > 1 and np.isfinite(resolved_field):
            closest_field = float(
                unique_fields[int(np.argmin(np.abs(unique_fields - resolved_field)))]
            )
            work = work[
                np.isclose(work[self.INTERNAL_EFFECTIVE_FIELD], closest_field, rtol=0.0, atol=1e-12)
            ]

        work = work.dropna(subset=[temp_col, channel])
        if work.empty:
            return result

        temp = work[temp_col].to_numpy(dtype=float)
        signal = work[channel].to_numpy(dtype=float)
        error = work[err_col].to_numpy(dtype=float) if err_col in work.columns else None

        t, y, e = self._aggregate_trace_by_temp(
            temp=temp,
            signal=signal,
            error=error,
            phase_like=(channel == "phase"),
        )

        result["point_count"] = int(t.size)
        if t.size == 0:
            return result

        result["temp_min"] = float(np.min(t))
        result["temp_max"] = float(np.max(t))

        min_points = int(self._param_values["analysis_min_points"])
        if t.size < min_points:
            return result

        y_smooth = self._moving_average(y, window=3)

        q75 = np.quantile(t, 0.75)
        q25 = np.quantile(t, 0.25)
        high_mask = t >= q75
        low_mask = t <= q25

        if high_mask.sum() < 2:
            high_mask = np.zeros_like(t, dtype=bool)
            high_mask[-min(2, t.size) :] = True
        if low_mask.sum() < 2:
            low_mask = np.zeros_like(t, dtype=bool)
            low_mask[: min(2, t.size)] = True

        baseline_high = float(np.nanmedian(y_smooth[high_mask]))
        baseline_low = float(np.nanmedian(y_smooth[low_mask]))
        amplitude = float(baseline_low - baseline_high)

        high_noise = self._robust_mad(y_smooth[high_mask] - baseline_high)
        all_noise = self._robust_mad(y_smooth - np.nanmedian(y_smooth))
        err_noise = float(np.nanmedian(e)) if np.isfinite(e).any() else float("nan")

        finite_sigmas = [
            val for val in [high_noise, all_noise, err_noise] if np.isfinite(val) and val > 0
        ]
        noise_sigma = float(max(finite_sigmas)) if finite_sigmas else 1e-12
        strength = float(abs(amplitude) / max(noise_sigma, 1e-12))

        sign = 1.0 if amplitude >= 0 else -1.0
        signed_deviation = sign * (y_smooth - baseline_high)
        onset_fraction = float(self._param_values["analysis_onset_fraction"])
        threshold_sigma = float(self._param_values["analysis_threshold_sigma"])

        threshold = max(onset_fraction * abs(amplitude), threshold_sigma * noise_sigma)
        onset_candidates = t[signed_deviation >= threshold]
        onset_temp = float(np.max(onset_candidates)) if onset_candidates.size > 0 else float("nan")

        if t.size >= 3 and np.ptp(t) > 0:
            grad = np.gradient(y_smooth, t)
            if np.isfinite(grad).any():
                grad_abs = np.abs(grad)
                grad_idx = int(np.nanargmax(grad_abs))
                crossover_temp = float(t[grad_idx])
                grad_noise = self._robust_mad(grad)
                if not np.isfinite(grad_noise) or grad_noise <= 0:
                    grad_noise = float(np.nanstd(grad)) if np.isfinite(grad).any() else 1e-12
                grad_noise = max(float(grad_noise), 1e-12)
                crossover_strength = float(grad_abs[grad_idx] / grad_noise)
            else:
                crossover_temp = float("nan")
                crossover_strength = float("nan")
        else:
            crossover_temp = float("nan")
            crossover_strength = float("nan")

        supports_onset = bool(np.isfinite(onset_temp) and strength >= threshold_sigma)
        supports_crossover = bool(
            np.isfinite(crossover_temp)
            and (
                (np.isfinite(crossover_strength) and crossover_strength >= 2.0)
                or (np.isfinite(strength) and strength >= threshold_sigma)
            )
        )

        result.update(
            {
                "onset_temperature": onset_temp,
                "crossover_temperature": crossover_temp,
                "strength": strength,
                "crossover_strength": crossover_strength,
                "supports_onset": supports_onset,
                "supports_crossover": supports_crossover,
                "baseline_high": baseline_high,
                "baseline_low": baseline_low,
                "amplitude": amplitude,
                "noise_sigma": noise_sigma,
            }
        )
        return result

    def _build_feature_cache(self) -> Dict[str, Any]:
        """Build or return cached feature-analysis results across perms."""
        cache_key = self._analysis_cache_key()
        if self._feature_cache.get("key") == cache_key:
            return self._feature_cache

        if self._data is None or self._data.empty:
            self._feature_cache = {
                "key": cache_key,
                "kind": "none",
                "feature_temperature": float("nan"),
                "feature_temperature_spread": float("nan"),
                "robust_onset_temperature": float("nan"),
                "robust_onset_temperature_std": float("nan"),
                "robust_crossover_temperature": float("nan"),
                "robust_crossover_temperature_std": float("nan"),
                "onset_support_count": 0,
                "onset_support_fraction": 0.0,
                "crossover_support_count": 0,
                "crossover_support_fraction": 0.0,
                "total_perm_count": 0,
                "consensus_score": 0.0,
                "summary": "No data loaded; feature inference unavailable.",
                "per_perm": {},
            }
            return self._feature_cache

        per_perm: Dict[int, Dict[str, Any]] = {}
        for perm in self._available_perms:
            per_perm[int(perm)] = self._analyze_perm(int(perm))

        total_perm_count = int(len(self._available_perms))
        onset_temps = np.array(
            [
                res["onset_temperature"]
                for res in per_perm.values()
                if bool(res.get("supports_onset", False))
                and np.isfinite(res.get("onset_temperature", np.nan))
            ],
            dtype=float,
        )
        crossover_temps = np.array(
            [
                res["crossover_temperature"]
                for res in per_perm.values()
                if bool(res.get("supports_crossover", False))
                and np.isfinite(res.get("crossover_temperature", np.nan))
            ],
            dtype=float,
        )
        strengths = np.array(
            [
                res["strength"]
                for res in per_perm.values()
                if np.isfinite(res.get("strength", np.nan))
            ],
            dtype=float,
        )

        onset_support_count = int(onset_temps.size)
        crossover_support_count = int(crossover_temps.size)
        onset_support_fraction = (
            float(onset_support_count / total_perm_count) if total_perm_count > 0 else 0.0
        )
        crossover_support_fraction = (
            float(crossover_support_count / total_perm_count) if total_perm_count > 0 else 0.0
        )

        robust_onset_temperature = (
            float(np.nanmedian(onset_temps)) if onset_temps.size > 0 else float("nan")
        )
        robust_onset_temperature_std = (
            float(np.nanstd(onset_temps)) if onset_temps.size > 0 else float("nan")
        )
        robust_crossover_temperature = (
            float(np.nanmedian(crossover_temps)) if crossover_temps.size > 0 else float("nan")
        )
        robust_crossover_temperature_std = (
            float(np.nanstd(crossover_temps)) if crossover_temps.size > 0 else float("nan")
        )

        onset_spread = self._robust_mad(onset_temps) if onset_temps.size > 0 else float("nan")
        crossover_spread = (
            self._robust_mad(crossover_temps) if crossover_temps.size > 0 else float("nan")
        )

        threshold_sigma = float(self._param_values["analysis_threshold_sigma"])
        median_strength = float(np.nanmedian(strengths)) if strengths.size > 0 else 0.0
        strength_factor = float(np.clip(median_strength / max(threshold_sigma, 1e-12), 0.0, 1.0))

        temp_span = max(self._temp_max - self._temp_min, 1.0)
        onset_consensus = (
            onset_support_fraction
            * float(np.exp(-0.0 if not np.isfinite(onset_spread) else -onset_spread / temp_span))
            * strength_factor
        )
        crossover_consensus = (
            crossover_support_fraction
            * float(
                np.exp(-0.0 if not np.isfinite(crossover_spread) else -crossover_spread / temp_span)
            )
            * max(0.5, strength_factor)
        )

        min_support = max(1, int(np.ceil(0.25 * total_perm_count))) if total_perm_count > 0 else 1
        if onset_support_count >= min_support and onset_consensus >= max(0.15, crossover_consensus):
            kind = "onset"
            feature_temperature = robust_onset_temperature
            feature_temperature_spread = robust_onset_temperature_std
            consensus_score = float(np.clip(onset_consensus, 0.0, 1.0))
        elif crossover_support_count >= min_support and crossover_consensus > 0.0:
            kind = "crossover"
            feature_temperature = robust_crossover_temperature
            feature_temperature_spread = robust_crossover_temperature_std
            consensus_score = float(np.clip(crossover_consensus, 0.0, 1.0))
        else:
            kind = "none"
            feature_temperature = float("nan")
            feature_temperature_spread = float("nan")
            consensus_score = float(np.clip(max(onset_consensus, crossover_consensus), 0.0, 1.0))

        channel = str(self._param_values["analysis_channel"])
        field_text = ""
        if self._global_multifield:
            field_text = f" at Bz≈{self._resolve_field_value():.6g} T"

        if kind == "onset":
            summary = (
                f"Channel {channel} supports an onset near {feature_temperature:.6g} K{field_text}; "
                f"support = {onset_support_count}/{total_perm_count} perms, "
                f"spread = {feature_temperature_spread:.6g} K, "
                f"consensus = {consensus_score:.3f}."
            )
        elif kind == "crossover":
            summary = (
                f"Channel {channel} supports a crossover near {feature_temperature:.6g} K{field_text}; "
                f"support = {crossover_support_count}/{total_perm_count} perms, "
                f"spread = {feature_temperature_spread:.6g} K, "
                f"consensus = {consensus_score:.3f}."
            )
        else:
            summary = (
                f"No robust onset or crossover can be justified from channel {channel}{field_text}; "
                f"onset support = {onset_support_count}/{total_perm_count}, "
                f"crossover support = {crossover_support_count}/{total_perm_count}, "
                f"consensus = {consensus_score:.3f}."
            )

        self._feature_cache = {
            "key": cache_key,
            "kind": kind,
            "feature_temperature": feature_temperature,
            "feature_temperature_spread": feature_temperature_spread,
            "robust_onset_temperature": robust_onset_temperature,
            "robust_onset_temperature_std": robust_onset_temperature_std,
            "robust_crossover_temperature": robust_crossover_temperature,
            "robust_crossover_temperature_std": robust_crossover_temperature_std,
            "onset_support_count": onset_support_count,
            "onset_support_fraction": onset_support_fraction,
            "crossover_support_count": crossover_support_count,
            "crossover_support_fraction": crossover_support_fraction,
            "total_perm_count": total_perm_count,
            "consensus_score": consensus_score,
            "summary": summary,
            "per_perm": per_perm,
        }
        return self._feature_cache

    def _get_selected_perm_analysis(self, key: str) -> float:
        """Return one analysis value for the resolved perm."""
        analysis = self._build_feature_cache()
        perm = self._resolve_perm()
        res = analysis.get("per_perm", {}).get(perm, {})
        val = res.get(key, np.nan)
        try:
            return float(val)
        except Exception:
            return float("nan")

    def _get_selected_perm_feature_present(self) -> float:
        """Return 1 if a feature is present in the resolved perm, else 0."""
        analysis = self._build_feature_cache()
        perm = self._resolve_perm()
        res = analysis.get("per_perm", {}).get(perm, {})
        present = bool(res.get("supports_onset", False) or res.get("supports_crossover", False))
        return 1.0 if present else 0.0

    def _get_selected_perm_feature_temperature(self) -> float:
        """Feature temperature for the resolved perm using the globally chosen kind."""
        analysis = self._build_feature_cache()
        perm = self._resolve_perm()
        res = analysis.get("per_perm", {}).get(perm, {})
        kind = analysis.get("kind", "none")

        if kind == "onset" and np.isfinite(res.get("onset_temperature", np.nan)):
            return float(res["onset_temperature"])
        if kind == "crossover" and np.isfinite(res.get("crossover_temperature", np.nan)):
            return float(res["crossover_temperature"])
        if np.isfinite(res.get("onset_temperature", np.nan)):
            return float(res["onset_temperature"])
        if np.isfinite(res.get("crossover_temperature", np.nan)):
            return float(res["crossover_temperature"])
        return float("nan")

    def _get_global_analysis_value(self, key: str) -> float:
        """Return one global feature-analysis value."""
        val = self._build_feature_cache().get(key, np.nan)
        try:
            return float(val)
        except Exception:
            return float("nan")

    def _get_feature_temperature(self) -> float:
        """Return the most justified robust feature temperature."""
        return self._get_global_analysis_value("feature_temperature")

    def _get_feature_temperature_spread(self) -> float:
        """Return the spread of the most justified robust feature temperature."""
        return self._get_global_analysis_value("feature_temperature_spread")

    def _get_feature_kind_code(self) -> float:
        """Map feature kind to a numeric code: none=0, onset=1, crossover=2."""
        kind = self._build_feature_cache().get("kind", "none")
        mapping = {"none": 0.0, "onset": 1.0, "crossover": 2.0}
        return float(mapping.get(kind, 0.0))

    def _get_feature_summary_text(self) -> str:
        """Human-readable feature summary."""
        return str(self._build_feature_cache().get("summary", ""))

    def infer_feature_summary(self) -> Dict[str, Any]:
        """
        Return a Python dictionary summarizing the inferred temperature feature.

        Returns:
            Dictionary containing consensus metrics and per-perm results.
        """
        analysis = self._build_feature_cache()
        out: Dict[str, Any] = {
            "kind": str(analysis.get("kind", "none")),
            "feature_temperature": float(analysis.get("feature_temperature", np.nan)),
            "feature_temperature_spread": float(analysis.get("feature_temperature_spread", np.nan)),
            "robust_onset_temperature": float(analysis.get("robust_onset_temperature", np.nan)),
            "robust_onset_temperature_std": float(
                analysis.get("robust_onset_temperature_std", np.nan)
            ),
            "robust_crossover_temperature": float(
                analysis.get("robust_crossover_temperature", np.nan)
            ),
            "robust_crossover_temperature_std": float(
                analysis.get("robust_crossover_temperature_std", np.nan)
            ),
            "onset_support_count": int(analysis.get("onset_support_count", 0)),
            "onset_support_fraction": float(analysis.get("onset_support_fraction", 0.0)),
            "crossover_support_count": int(analysis.get("crossover_support_count", 0)),
            "crossover_support_fraction": float(analysis.get("crossover_support_fraction", 0.0)),
            "total_perm_count": int(analysis.get("total_perm_count", 0)),
            "consensus_score": float(analysis.get("consensus_score", 0.0)),
            "summary": str(analysis.get("summary", "")),
            "per_perm": {},
        }

        for perm, res in analysis.get("per_perm", {}).items():
            out["per_perm"][int(perm)] = {
                "point_count": int(res.get("point_count", 0)),
                "onset_temperature": float(res.get("onset_temperature", np.nan)),
                "crossover_temperature": float(res.get("crossover_temperature", np.nan)),
                "strength": float(res.get("strength", np.nan)),
                "crossover_strength": float(res.get("crossover_strength", np.nan)),
                "supports_onset": bool(res.get("supports_onset", False)),
                "supports_crossover": bool(res.get("supports_crossover", False)),
                "temp_min": float(res.get("temp_min", np.nan)),
                "temp_max": float(res.get("temp_max", np.nan)),
            }

        return out

    def list_available_perms(self) -> List[int]:
        """Return available discrete perm identifiers."""
        return [int(v) for v in self._available_perms.tolist()]

    # -------------------------------------------------------------------------
    # Standard instrument metadata
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.1",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Include dataset metadata in the QCoDeS snapshot."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["nominal_pressure_gpa"] = float(self.NOMINAL_PRESSURE_GPA)
        snap["available_perms"] = self.list_available_perms()
        snap["temperature_range_K"] = [float(self._temp_min), float(self._temp_max)]
        snap["field_range_T"] = [float(self._field_min), float(self._field_max)]
        if self._data is not None:
            snap["data_shape"] = tuple(int(v) for v in self._data.shape)
            snap["csv_columns"] = list(self._data.columns)
        snap["feature_summary"] = self._get_feature_summary_text()
        return snap

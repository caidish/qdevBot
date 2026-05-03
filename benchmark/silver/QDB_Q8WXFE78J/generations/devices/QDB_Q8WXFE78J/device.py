"""
Auto-generated QCoDeS virtual instrument for
QDB-Q8WXFE78J.

This device represents a post-processed explicit curve-table dataset containing:
- one measured linewidth-current-slope trace with uncertainties
- two calculated comparison branches on the same angular variable

The instrument exposes the original measured and calculated curves as
interpolated, read-only parameters driven by virtual angle controls.
"""

# pyright: reportGeneralTypeIssues=false, reportAttributeAccessIssue=false, reportOptionalSubscript=false, reportOptionalCall=false, reportAssignmentType=false, reportUnknownMemberType=false, reportUnknownArgumentType=false, reportUnknownVariableType=false, reportMissingImports=false, reportMissingModuleSource=false, reportArgumentType=false, reportCallIssue=false, reportOptionalMemberAccess=false, reportPossiblyUnboundVariable=false

from __future__ import annotations

import time
import warnings
from pathlib import Path
from typing import Any, Dict, Optional, Sequence, Tuple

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


CONTRIBUTION_ID = "QDB-Q8WXFE78J"
DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-Q8WXFE78J_2f_fitdata.csv"


class Device_QDB_Q8WXFE78J(DummyBase):
    """
    Virtual QCoDeS instrument for an angular linewidth-current-slope dataset.

    The source CSV is a processed dataset rather than raw acquisition data.
    It contains:
    - a measured linewidth-current slope d(delta_H)/dI versus experimental angle
    - an uncertainty column for the measured slope
    - two calculation branches evaluated versus separate angular coordinates

    Independent controls
    --------------------
    curve_index
        Selects the measured trace or one of the two calculated comparison branches.
    angle_deg
        Explicit angular coordinate stored in the packaged curve table.
    comparison_angle
        Convenience angle used to compare the measured trace against the two
        calculated branches using periodic angular mapping where possible.

    Dependent outputs
    -----------------
    d_delta_H_dI
        Linewidth-current slope for the selected explicit-curve entry.
    d_delta_H_dI_error
        Uncertainty on the measured linewidth-current slope.
    d_delta_H_dI_calculation
        Model branch 1 evaluated at the comparison angle.
    d_delta_H_dI_calculation_1
        Model branch 2 evaluated at the comparison angle.

    Additional comparison outputs are provided as derived convenience parameters for agreement analysis against the two calculation branches.
    """

    EXPECTED_COLUMNS = (
        "Angle",
        "d(delta_H)/dI",
        "d(delta_H)/dI_error",
        "phyH",
        "d(delta_H)/dI_calculation",
        "phyH.1",
        "d(delta_H)/dI_calculation.1",
    )

    DEFAULT_UNITS = {
        "Angle": "deg",
        "d(delta_H)/dI": "mT mA^-1",
        "d(delta_H)/dI_error": "mT mA^-1",
        "phyH": "deg",
        "d(delta_H)/dI_calculation": "mT mA^-1",
        "phyH.1": "deg",
        "d(delta_H)/dI_calculation.1": "mT mA^-1",
    }

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the
                contribution default path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or DEFAULT_DATA_FILE)
        self._data: Optional[pd.DataFrame] = None
        self._data_loaded_from_file = False
        self._source_mode = "uninitialized"
        self._units_from_file: Dict[str, str] = {}
        self._column_units: Dict[str, str] = {}
        self._curves: Dict[str, Dict[str, Any]] = {}
        self._uses_explicit_curve_table = False

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._param_rates: Dict[str, float] = {}

        self._load_data()
        self._prepare_curves()
        self._setup_parameters()

    # ---------------------------------------------------------------------
    # Data loading and preprocessing
    # ---------------------------------------------------------------------

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the data file path.

        Windows-style absolute paths are preserved as provided, even on
        non-Windows systems, to keep the path faithful to the contribution.
        """
        path = Path(data_file).expanduser()
        looks_like_windows_absolute = (
            len(data_file) >= 3 and data_file[1] == ":" and data_file[2] in ("\\", "/")
        )
        if not path.is_absolute() and not looks_like_windows_absolute:
            path = (Path.cwd() / path).resolve()
        return path

    def _load_data(self) -> None:
        """Load the CSV file and strip the unit row if present."""
        if self.data_file.exists():
            try:
                try:
                    raw = pd.read_csv(self.data_file)
                except Exception:
                    raw = pd.read_csv(self.data_file, sep=None, engine="python")

                raw.columns = [str(col).strip().lstrip("\ufeff") for col in raw.columns]
                if self._looks_like_explicit_curve_table(raw):
                    raw = self._load_explicit_curve_table(raw)
                    self._units_from_file = dict(self.DEFAULT_UNITS)
                    self._uses_explicit_curve_table = True
                else:
                    raw = self._rename_columns_to_expected(raw)
                    self._uses_explicit_curve_table = False

                if (
                    not self._uses_explicit_curve_table
                    and len(raw) > 0
                    and self._row_looks_like_units(raw.iloc[0])
                ):
                    self._units_from_file = {
                        col: str(raw.iloc[0][col]).strip() for col in raw.columns
                    }
                    raw = raw.iloc[1:].reset_index(drop=True)
                else:
                    self._units_from_file = {}

                for col in raw.columns:
                    raw[col] = pd.to_numeric(raw[col], errors="coerce")

                raw = raw.dropna(how="all").reset_index(drop=True)

                if not self._uses_explicit_curve_table:
                    for expected_col in self.EXPECTED_COLUMNS:
                        if expected_col not in raw.columns:
                            raw[expected_col] = np.nan

                    raw = raw[list(self.EXPECTED_COLUMNS)]
                self._data = raw
                self._data_loaded_from_file = True
                self._source_mode = "file"
            except Exception as exc:
                warnings.warn(
                    f"Failed to load data from '{self.data_file}'. "
                    f"Falling back to synthetic data. Error: {exc}",
                    RuntimeWarning,
                )
                self._data = self._generate_synthetic_data()
                self._data_loaded_from_file = False
                self._source_mode = "synthetic"
                self._units_from_file = dict(self.DEFAULT_UNITS)
        else:
            warnings.warn(
                f"Data file '{self.data_file}' not found. Using synthetic fallback data.",
                RuntimeWarning,
            )
            self._data = self._generate_synthetic_data()
            self._data_loaded_from_file = False
            self._source_mode = "synthetic"
            self._units_from_file = dict(self.DEFAULT_UNITS)

        self._column_units = {
            col: self._canonical_unit(
                self._units_from_file.get(col, self.DEFAULT_UNITS[col]), self.DEFAULT_UNITS[col]
            )
            for col in self.EXPECTED_COLUMNS
        }

    @staticmethod
    def _looks_like_explicit_curve_table(df: pd.DataFrame) -> bool:
        normalized = {str(col).strip().lower() for col in df.columns}
        required = {"curve_index", "angle_deg", "d_delta_h_di"}
        return required.issubset(normalized)

    def _load_explicit_curve_table(self, df: pd.DataFrame) -> pd.DataFrame:
        rename_map = {
            "curve_index": "curve_index",
            "curve_name": "curve_name",
            "angle_deg": "angle_deg",
            "d_delta_h_di": "d_delta_H_dI",
            "d_delta_h_di_error": "d_delta_H_dI_error",
        }
        normalized_columns = {str(col).strip().lower(): col for col in df.columns}
        working = pd.DataFrame()
        for normalized_name, target in rename_map.items():
            source = normalized_columns.get(normalized_name)
            if source is not None:
                working[target] = df[source]

        if (
            "curve_index" not in working.columns
            or "angle_deg" not in working.columns
            or "d_delta_H_dI" not in working.columns
        ):
            raise ValueError("Explicit curve table is missing required columns.")

        if "curve_name" not in working.columns:
            working["curve_name"] = working["curve_index"].map(
                {0: "measured", 1: "calc_branch1", 2: "calc_branch2"}
            )
        if "d_delta_H_dI_error" not in working.columns:
            working["d_delta_H_dI_error"] = np.nan

        working["curve_index"] = pd.to_numeric(working["curve_index"], errors="coerce")
        working["angle_deg"] = pd.to_numeric(working["angle_deg"], errors="coerce")
        working["d_delta_H_dI"] = pd.to_numeric(working["d_delta_H_dI"], errors="coerce")
        working["d_delta_H_dI_error"] = pd.to_numeric(
            working["d_delta_H_dI_error"], errors="coerce"
        )
        working = working.dropna(subset=["curve_index", "angle_deg", "d_delta_H_dI"]).reset_index(
            drop=True
        )
        working["curve_index"] = working["curve_index"].astype(int)
        return working

    def _rename_columns_to_expected(self, df: pd.DataFrame) -> pd.DataFrame:
        """Rename close-matching columns to the expected canonical names."""
        existing = {self._sanitize_column_name(col): col for col in df.columns}
        rename_map: Dict[str, str] = {}
        for expected in self.EXPECTED_COLUMNS:
            key = self._sanitize_column_name(expected)
            if expected not in df.columns and key in existing:
                rename_map[existing[key]] = expected
        if rename_map:
            df = df.rename(columns=rename_map)
        return df

    @staticmethod
    def _sanitize_column_name(name: str) -> str:
        """Create a comparison-friendly version of a column name."""
        return str(name).strip().lower().replace(" ", "").replace("Δ", "delta")

    @staticmethod
    def _canonical_unit(unit: str, default: str) -> str:
        """Normalize common unit spellings."""
        if unit is None:
            return default
        text = str(unit).strip()
        lowered = text.lower()
        if lowered in {"deg", "degree", "degrees"}:
            return "deg"
        if lowered.replace(" ", "") in {"oe/ma", "oe/milliamp", "oe/milliamps"}:
            return "mT mA^-1"
        if text == "":
            return default
        return text

    @staticmethod
    def _row_looks_like_units(row: pd.Series) -> bool:
        """
        Detect a unit row.

        The contribution sample shows a first data row like:
        deg, mT mA^-1, mT mA^-1, degree, mT mA^-1, degree, mT mA^-1
        which is entirely non-numeric.
        """
        numeric = pd.to_numeric(pd.Series(row.values), errors="coerce")
        return int(np.isfinite(numeric).sum()) == 0

    def _generate_synthetic_data(self) -> pd.DataFrame:
        """
        Generate deterministic synthetic data when the CSV is unavailable.

        The synthetic structure mirrors the expected CSV columns so the
        instrument remains usable and importable in simulation contexts.
        """
        branch1_angles = np.linspace(-45.0, 135.0, 91)
        calc1 = 0.30 * np.cos(np.deg2rad(branch1_angles + 45.0))

        branch2_angles = branch1_angles - 180.0
        calc2 = -0.30 * np.cos(np.deg2rad(branch2_angles + 225.0))

        measured_angles = np.linspace(-225.0, 135.0, 121)
        combined_model = np.full_like(measured_angles, np.nan, dtype=float)

        mask_branch2 = measured_angles <= -45.0
        mask_branch1 = measured_angles >= -45.0

        combined_model[mask_branch2] = np.interp(
            measured_angles[mask_branch2], branch2_angles, calc2
        )
        combined_model[mask_branch1] = np.interp(
            measured_angles[mask_branch1], branch1_angles, calc1
        )

        measured = 0.15 * combined_model + 0.02 * np.sin(np.deg2rad(measured_angles + 20.0))
        measured_error = 0.02 + 0.01 * (1.0 + np.cos(np.deg2rad(measured_angles))) / 2.0

        return pd.DataFrame(
            {
                "Angle": measured_angles,
                "d(delta_H)/dI": measured,
                "d(delta_H)/dI_error": measured_error,
                "phyH": branch1_angles,
                "d(delta_H)/dI_calculation": calc1,
                "phyH.1": branch2_angles,
                "d(delta_H)/dI_calculation.1": calc2,
            }
        )

    # ---------------------------------------------------------------------
    # Curve preparation and interpolation
    # ---------------------------------------------------------------------

    def _prepare_curves(self) -> None:
        """Prepare interpolation-ready 1D curves from the cleaned dataframe."""
        if self._data is None:
            self._curves = {}
            return

        if self._uses_explicit_curve_table:
            self._curves = {
                "measured": self._build_curve_from_frame(curve_index=0, fallback_name="measured"),
                "measured_error": self._build_curve_from_frame(
                    curve_index=0, y_column="d_delta_H_dI_error", fallback_name="measured"
                ),
                "calc_branch1": self._build_curve_from_frame(
                    curve_index=1, fallback_name="calc_branch1"
                ),
                "calc_branch2": self._build_curve_from_frame(
                    curve_index=2, fallback_name="calc_branch2"
                ),
            }
            return

        self._curves = {
            "measured": self._build_curve("Angle", "d(delta_H)/dI"),
            "measured_error": self._build_curve("Angle", "d(delta_H)/dI_error"),
            "calc_branch1": self._build_curve("phyH", "d(delta_H)/dI_calculation"),
            "calc_branch2": self._build_curve("phyH.1", "d(delta_H)/dI_calculation.1"),
        }

    def _build_curve_from_frame(
        self,
        curve_index: int,
        y_column: str = "d_delta_H_dI",
        fallback_name: str = "measured",
    ) -> Dict[str, Any]:
        if self._data is None:
            return self._build_curve_from_arrays(
                np.array([], dtype=float), np.array([], dtype=float), "angle_deg", y_column
            )

        subset = self._data[self._data["curve_index"] == int(curve_index)].copy()
        if subset.empty:
            subset = self._data[
                self._data["curve_name"].astype(str).str.lower() == fallback_name
            ].copy()

        x = subset.get("angle_deg", pd.Series(dtype=float)).to_numpy(dtype=float)
        y = subset.get(y_column, pd.Series(dtype=float)).to_numpy(dtype=float)
        return self._build_curve_from_arrays(x, y, "angle_deg", y_column)

    def _build_curve_from_arrays(
        self,
        x: np.ndarray,
        y: np.ndarray,
        x_column: str,
        y_column: str,
    ) -> Dict[str, Any]:
        mask = np.isfinite(x) & np.isfinite(y)
        x = np.asarray(x[mask], dtype=float)
        y = np.asarray(y[mask], dtype=float)

        if x.size:
            order = np.argsort(x)
            x = x[order]
            y = y[order]
            grouped = pd.DataFrame({"x": x, "y": y}).groupby("x", as_index=False).mean()
            x = grouped["x"].to_numpy(dtype=float)
            y = grouped["y"].to_numpy(dtype=float)

        curve: Dict[str, Any] = {
            "x_column": x_column,
            "y_column": y_column,
            "x": x,
            "y": y,
            "x_unit": "deg",
            "y_unit": self.DEFAULT_UNITS.get("d(delta_H)/dI", "mT mA^-1"),
            "interpolator": None,
        }

        if HAS_SCIPY and x.size >= 2:
            curve["interpolator"] = interp1d(
                x,
                y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

        return curve

    def _build_curve(self, x_column: str, y_column: str) -> Dict[str, Any]:
        """
        Build a single 1D curve with sorted, deduplicated x values and an
        optional scipy interpolator.
        """
        x, y = self._extract_numeric_curve(x_column, y_column)

        curve: Dict[str, Any] = {
            "x_column": x_column,
            "y_column": y_column,
            "x": x,
            "y": y,
            "x_unit": self._column_units.get(x_column, self.DEFAULT_UNITS.get(x_column, "")),
            "y_unit": self._column_units.get(y_column, self.DEFAULT_UNITS.get(y_column, "")),
            "interpolator": None,
        }

        if HAS_SCIPY and x.size >= 2:
            curve["interpolator"] = interp1d(
                x,
                y,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

        return curve

    def _extract_numeric_curve(self, x_column: str, y_column: str) -> Tuple[np.ndarray, np.ndarray]:
        """Extract finite numeric x/y data and average over duplicate x values."""
        if (
            self._data is None
            or x_column not in self._data.columns
            or y_column not in self._data.columns
        ):
            return np.array([], dtype=float), np.array([], dtype=float)

        x = self._data[x_column].to_numpy(dtype=float)
        y = self._data[y_column].to_numpy(dtype=float)

        mask = np.isfinite(x) & np.isfinite(y)
        if not np.any(mask):
            return np.array([], dtype=float), np.array([], dtype=float)

        x = x[mask]
        y = y[mask]

        order = np.argsort(x)
        x = x[order]
        y = y[order]

        if x.size == 0:
            return x, y

        grouped = pd.DataFrame({"x": x, "y": y}).groupby("x", as_index=False).mean()
        return grouped["x"].to_numpy(dtype=float), grouped["y"].to_numpy(dtype=float)

    def _interpolate_curve(self, curve_name: str, x_value: float, periodic: bool = False) -> float:
        """
        Interpolate a named curve at a requested x value.

        If periodic=True, the method attempts to map the query into the
        available domain by adding or subtracting 360 degrees.
        """
        curve = self._curves.get(curve_name)
        if curve is None:
            return float("nan")

        x_data = curve["x"]
        y_data = curve["y"]

        if x_data.size == 0 or not np.isfinite(x_value):
            return float("nan")

        query = float(x_value)

        if periodic:
            mapped = self._map_periodic_query_to_domain(query, x_data, period=360.0)
            if mapped is None:
                return float("nan")
            query = mapped

        if x_data.size == 1:
            return float(y_data[0])

        if curve["interpolator"] is not None:
            value = curve["interpolator"](query)
            return float(np.asarray(value))

        # Numpy fallback for 1D interpolation when scipy is unavailable.
        return float(np.interp(query, x_data, y_data, left=np.nan, right=np.nan))

    @staticmethod
    def _map_periodic_query_to_domain(
        query: float, x_data: np.ndarray, period: float = 360.0
    ) -> Optional[float]:
        """
        Map a query angle into a finite domain using integer multiples of
        a periodic angle.

        Returns None if no periodic equivalent lies inside the available data
        domain.
        """
        if x_data.size == 0 or not np.isfinite(query):
            return None

        x_min = float(np.min(x_data))
        x_max = float(np.max(x_data))
        center = 0.5 * (x_min + x_max)

        k0 = int(np.round((center - query) / period))
        ks = np.arange(k0 - 4, k0 + 5, dtype=int)
        candidates = query + period * ks
        valid = candidates[(candidates >= x_min) & (candidates <= x_max)]

        if valid.size == 0:
            return None

        best = valid[np.argmin(np.abs(valid - query))]
        return float(best)

    # ---------------------------------------------------------------------
    # Parameter setup
    # ---------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for controls, outputs, and comparisons."""
        self._param_values["angle"] = self._default_x_value("measured")
        self._param_values["angle_deg"] = self._param_values["angle"]
        self._param_values["curve_index"] = 0.0
        self._param_values["phyH"] = self._default_x_value("calc_branch1")
        self._param_values["phyH_1"] = self._default_x_value("calc_branch2")
        self._param_values["comparison_angle"] = self._param_values["angle"]

        now = time.time()
        self._param_timestamps["angle"] = now
        self._param_timestamps["angle_deg"] = now
        self._param_timestamps["curve_index"] = now
        self._param_timestamps["phyH"] = now
        self._param_timestamps["phyH_1"] = now
        self._param_timestamps["comparison_angle"] = now

        self.add_parameter(
            "curve_index",
            label="Curve index",
            unit="",
            get_cmd=self._get_curve_index,
            set_cmd=self._set_curve_index,
            vals=Numbers(0.0, 2.0),
        )

        self.add_parameter(
            "angle_deg",
            label="Angle",
            unit="deg",
            get_cmd=self._get_angle_deg,
            set_cmd=self._set_angle_deg,
            vals=Numbers(-225.0, 315.0003),
        )

        self.add_parameter(
            "angle",
            label="Angle",
            unit=self._column_units["Angle"],
            get_cmd=self._get_angle,
            set_cmd=self._set_angle,
            vals=self._validator_for_curve("measured", fallback=(-360.0, 360.0)),
        )

        self.add_parameter(
            "d_delta_H_dI",
            label="d(delta_H)/dI",
            unit=self._column_units["d(delta_H)/dI"],
            get_cmd=self._get_d_delta_H_dI,
        )

        self.add_parameter(
            "d_delta_H_dI_error",
            label="d(delta_H)/dI_error",
            unit=self._column_units["d(delta_H)/dI_error"],
            get_cmd=self._get_d_delta_H_dI_error,
        )

        self.add_parameter(
            "phyH",
            label="phyH",
            unit=self._column_units["phyH"],
            get_cmd=self._get_phyH,
            set_cmd=self._set_phyH,
            vals=self._validator_for_curve("calc_branch1", fallback=(-360.0, 360.0)),
        )

        self.add_parameter(
            "d_delta_H_dI_calculation",
            label="d(delta_H)/dI_calculation",
            unit=self._column_units["d(delta_H)/dI_calculation"],
            get_cmd=self._get_d_delta_H_dI_calculation,
        )

        self.add_parameter(
            "phyH_1",
            label="phyH.1",
            unit=self._column_units["phyH.1"],
            get_cmd=self._get_phyH_1,
            set_cmd=self._set_phyH_1,
            vals=self._validator_for_curve("calc_branch2", fallback=(-360.0, 360.0)),
        )

        self.add_parameter(
            "d_delta_H_dI_calculation_1",
            label="d(delta_H)/dI_calculation.1",
            unit=self._column_units["d(delta_H)/dI_calculation.1"],
            get_cmd=self._get_d_delta_H_dI_calculation_1,
        )

        # Convenience comparison angle: larger allowed range, periodic mapping.
        self.add_parameter(
            "comparison_angle",
            label="Comparison angle",
            unit="deg",
            get_cmd=self._get_comparison_angle,
            set_cmd=self._set_comparison_angle,
            vals=Numbers(-1080.0, 1080.0),
        )

        self.add_parameter(
            "comparison_d_delta_H_dI",
            label="Measured d(delta_H)/dI at comparison angle",
            unit=self._column_units["d(delta_H)/dI"],
            get_cmd=self._get_comparison_d_delta_H_dI,
        )

        self.add_parameter(
            "comparison_d_delta_H_dI_calculation",
            label="Calculation branch 1 at comparison angle",
            unit=self._column_units["d(delta_H)/dI_calculation"],
            get_cmd=self._get_comparison_d_delta_H_dI_calculation,
        )

        self.add_parameter(
            "comparison_d_delta_H_dI_calculation_1",
            label="Calculation branch 2 at comparison angle",
            unit=self._column_units["d(delta_H)/dI_calculation.1"],
            get_cmd=self._get_comparison_d_delta_H_dI_calculation_1,
        )

        self.add_parameter(
            "comparison_residual_branch1",
            label="Branch 1 residual (calculation - measurement)",
            unit=self._column_units["d(delta_H)/dI"],
            get_cmd=self._get_comparison_residual_branch1,
        )

        self.add_parameter(
            "comparison_residual_branch2",
            label="Branch 2 residual (calculation - measurement)",
            unit=self._column_units["d(delta_H)/dI"],
            get_cmd=self._get_comparison_residual_branch2,
        )

        self.add_parameter(
            "comparison_best_abs_residual",
            label="Best absolute residual across branches",
            unit=self._column_units["d(delta_H)/dI"],
            get_cmd=self._get_comparison_best_abs_residual,
        )

        self.add_parameter(
            "comparison_best_branch_index",
            label="Best matching branch index",
            unit="",
            get_cmd=self._get_comparison_best_branch_index,
        )

    def _validator_for_curve(
        self, curve_name: str, fallback: Tuple[float, float] = (-360.0, 360.0)
    ) -> Numbers:
        """Create a numeric validator from the x range of a curve."""
        curve = self._curves.get(curve_name)
        if curve is None or curve["x"].size == 0:
            return Numbers(float(fallback[0]), float(fallback[1]))

        x = curve["x"]
        lo = float(np.min(x))
        hi = float(np.max(x))

        if not np.isfinite(lo) or not np.isfinite(hi):
            return Numbers(float(fallback[0]), float(fallback[1]))

        if lo == hi:
            lo -= 1.0
            hi += 1.0

        return Numbers(lo, hi)

    def _default_x_value(self, curve_name: str) -> float:
        """Pick a stable initial control value from a curve domain."""
        curve = self._curves.get(curve_name)
        if curve is None or curve["x"].size == 0:
            return 0.0

        x = curve["x"]
        idx = int(np.argmin(np.abs(x)))
        return float(x[idx])

    # ---------------------------------------------------------------------
    # Generic setters/getters for independent controls
    # ---------------------------------------------------------------------

    def _set_param(self, param_name: str, value: float) -> None:
        """
        Set an independent parameter value.

        Sweep-rate limiting infrastructure is supported through the internal
        _param_rates dictionary, but no rate limits are imposed by default for
        this dataset-backed virtual instrument.
        """
        new_value = float(value)
        current_time = time.time()

        if param_name in self._param_rates:
            previous_time = self._param_timestamps.get(param_name, current_time)
            previous_value = self._param_values.get(param_name, new_value)
            delta_t = current_time - previous_time
            if delta_t > 0:
                rate = abs(new_value - previous_value) / delta_t
                max_rate = float(self._param_rates[param_name])
                if rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {rate:.6g} exceeds allowed maximum "
                        f"{max_rate:.6g} for parameter '{param_name}'."
                    )

        self._param_values[param_name] = new_value
        self._param_timestamps[param_name] = current_time

    def _get_param(self, param_name: str) -> float:
        """Return the cached value of an independent parameter."""
        return float(self._param_values.get(param_name, 0.0))

    # ---------------------------------------------------------------------
    # Independent parameter methods
    # ---------------------------------------------------------------------

    def _get_angle(self) -> float:
        return (
            self._get_param("angle_deg")
            if self._uses_explicit_curve_table
            else self._get_param("angle")
        )

    def _set_angle(self, value: float) -> None:
        if self._uses_explicit_curve_table:
            self._set_param("angle_deg", value)
            self._param_values["angle"] = self._param_values["angle_deg"]
        else:
            self._set_param("angle", value)

    def _get_angle_deg(self) -> float:
        return self._get_param("angle_deg")

    def _set_angle_deg(self, value: float) -> None:
        self._set_param("angle_deg", value)
        self._param_values["angle"] = self._param_values["angle_deg"]

    def _get_curve_index(self) -> float:
        return self._get_param("curve_index")

    def _set_curve_index(self, value: float) -> None:
        clipped = min(max(round(float(value)), 0.0), 2.0)
        self._set_param("curve_index", clipped)

    def _get_phyH(self) -> float:
        return self._get_param("phyH")

    def _set_phyH(self, value: float) -> None:
        self._set_param("phyH", value)

    def _get_phyH_1(self) -> float:
        return self._get_param("phyH_1")

    def _set_phyH_1(self, value: float) -> None:
        self._set_param("phyH_1", value)

    def _get_comparison_angle(self) -> float:
        return self._get_param("comparison_angle")

    def _set_comparison_angle(self, value: float) -> None:
        self._set_param("comparison_angle", value)

    # ---------------------------------------------------------------------
    # Primary measured and calculated outputs
    # ---------------------------------------------------------------------

    def _get_d_delta_H_dI(self) -> float:
        if self._uses_explicit_curve_table:
            curve_name = {0: "measured", 1: "calc_branch1", 2: "calc_branch2"}.get(
                int(round(self._get_param("curve_index"))), "measured"
            )
            return self._interpolate_curve(curve_name, self._get_param("angle_deg"), periodic=False)
        return self._interpolate_curve("measured", self._get_param("angle"), periodic=False)

    def _get_d_delta_H_dI_error(self) -> float:
        if self._uses_explicit_curve_table:
            if int(round(self._get_param("curve_index"))) != 0:
                return float("nan")
            return self._interpolate_curve(
                "measured_error", self._get_param("angle_deg"), periodic=False
            )
        return self._interpolate_curve("measured_error", self._get_param("angle"), periodic=False)

    def _get_d_delta_H_dI_calculation(self) -> float:
        return self._interpolate_curve("calc_branch1", self._get_param("phyH"), periodic=False)

    def _get_d_delta_H_dI_calculation_1(self) -> float:
        return self._interpolate_curve("calc_branch2", self._get_param("phyH_1"), periodic=False)

    # ---------------------------------------------------------------------
    # Comparison outputs on a common convenience angle
    # ---------------------------------------------------------------------

    def _get_comparison_d_delta_H_dI(self) -> float:
        return self._interpolate_curve(
            "measured", self._get_param("comparison_angle"), periodic=True
        )

    def _get_comparison_d_delta_H_dI_calculation(self) -> float:
        return self._interpolate_curve(
            "calc_branch1", self._get_param("comparison_angle"), periodic=True
        )

    def _get_comparison_d_delta_H_dI_calculation_1(self) -> float:
        return self._interpolate_curve(
            "calc_branch2", self._get_param("comparison_angle"), periodic=True
        )

    def _get_comparison_residual_branch1(self) -> float:
        measured = self._get_comparison_d_delta_H_dI()
        calculated = self._get_comparison_d_delta_H_dI_calculation()
        if np.isfinite(measured) and np.isfinite(calculated):
            return float(calculated - measured)
        return float("nan")

    def _get_comparison_residual_branch2(self) -> float:
        measured = self._get_comparison_d_delta_H_dI()
        calculated = self._get_comparison_d_delta_H_dI_calculation_1()
        if np.isfinite(measured) and np.isfinite(calculated):
            return float(calculated - measured)
        return float("nan")

    def _get_comparison_best_abs_residual(self) -> float:
        residuals = np.array(
            [
                self._get_comparison_residual_branch1(),
                self._get_comparison_residual_branch2(),
            ],
            dtype=float,
        )
        finite = residuals[np.isfinite(residuals)]
        if finite.size == 0:
            return float("nan")
        return float(np.min(np.abs(finite)))

    def _get_comparison_best_branch_index(self) -> float:
        r1 = self._get_comparison_residual_branch1()
        r2 = self._get_comparison_residual_branch2()

        a1 = abs(r1) if np.isfinite(r1) else np.inf
        a2 = abs(r2) if np.isfinite(r2) else np.inf

        if np.isinf(a1) and np.isinf(a2):
            return float("nan")
        return 1.0 if a1 <= a2 else 2.0

    # ---------------------------------------------------------------------
    # Instrument identity and snapshot
    # ---------------------------------------------------------------------

    def get_idn(self) -> Dict[str, Optional[str]]:
        """Return instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: Optional[bool] = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with data-source metadata."""
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["contribution_id"] = CONTRIBUTION_ID
        snap["data_file"] = str(self.data_file)
        snap["data_loaded_from_file"] = self._data_loaded_from_file
        snap["source_mode"] = self._source_mode
        snap["has_data"] = self._data is not None
        snap["source_columns"] = list(self._data.columns) if self._data is not None else []
        snap["column_units"] = dict(self._column_units)
        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
        return snap

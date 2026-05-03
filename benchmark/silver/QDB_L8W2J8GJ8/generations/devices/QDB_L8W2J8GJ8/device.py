from __future__ import annotations

"""
Auto-generated QCoDeS virtual instrument for bare κ-ET MFM Meissner force-gradient data.

Contribution ID:
QDB-L8W2J8GJ8
"""

import re
import time
import warnings
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, List, Optional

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


class Device_QDB_L8W2J8GJ8(
    DummyBase
):
    """
    Virtual QCoDeS instrument for the bare κ-ET MFM approach-curve dataset.

    The underlying tabular data contain:
      - z_bare: tip height coordinate from the source file
      - dfdz_bare: Meissner force gradient ∂Fz/∂z

    Instrument behavior:
      - `z_bare` is the primary independent parameter and follows the raw CSV axis.
      - `z_bare_um` is a convenience alias converted to micrometres.
      - `dfdz_bare` is interpolated from the loaded dataset.
      - Additional read-only parameters expose baseline characteristics such as
        extrema, sign-change behavior, and fixed-height reference values.

    Notes on units:
      - The raw `z_bare` axis is inferred from the dataset magnitude. For this
        dataset the values are very likely stored in millimetres while the
        physical tip-height interpretation is more naturally expressed in µm.
      - To make both interpretations available, the instrument exposes both
        `z_bare` (raw axis) and `z_bare_um` (converted micrometre axis).
    """

    DEFAULT_DATA_FILE = r".data\QDB-L8W2J8GJ8_Bare.csv"
    REFERENCE_HEIGHTS_UM = (0.0, 1.0, 2.0, 5.0, 10.0)

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        use_synthetic_if_missing: bool = True,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to a CSV/XLSX data file. If omitted, the
                default contribution path is used.
            use_synthetic_if_missing: If True, instantiate with a synthetic
                monotonic baseline when the requested file cannot be loaded.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.requested_data_file = str(data_file or self.DEFAULT_DATA_FILE)
        self.use_synthetic_if_missing = bool(use_synthetic_if_missing)

        self.data_file = Path(self.requested_data_file)
        self._resolved_data_file: Optional[Path] = None
        self._loaded_from_file = False
        self._using_synthetic_data = False

        self._raw_input_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        self._z_raw = np.array([], dtype=float)
        self._z_um = np.array([], dtype=float)
        self._dfdz = np.array([], dtype=float)

        self._z_raw_unit = ""
        self._z_raw_to_um = 1.0

        self._z_min_raw = np.nan
        self._z_max_raw = np.nan
        self._z_min_um = np.nan
        self._z_max_um = np.nan

        self._interp_raw = None

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}

        # Optional sweep-rate limit for z_bare. Disabled by default.
        self._z_sweep_rate_limit_raw_per_s: Optional[float] = None

        self._dfdz_max = np.nan
        self._dfdz_min = np.nan
        self._z_at_dfdz_max_raw = np.nan
        self._z_at_dfdz_min_raw = np.nan
        self._z_at_dfdz_max_um = np.nan
        self._z_at_dfdz_min_um = np.nan
        self._sign_change_heights_um: List[float] = []
        self._monotonic_decreasing = False
        self._monotonic_increasing = False
        self._functional_form_text = ""

        self._load_and_prepare_data()
        self._setup_interpolation()
        self._analyze_curve()
        self._setup_parameters()

    @staticmethod
    def _module_dir() -> Path:
        """Return the directory containing this module, or the CWD if unavailable."""
        try:
            return Path(__file__).resolve().parent
        except NameError:
            return Path.cwd()

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """Normalize a column name for fuzzy matching."""
        return re.sub(r"[^a-z0-9]+", "", str(name).strip().lower())

    @staticmethod
    def _reference_height_token(height_um: float) -> str:
        """Convert a reference height to a safe parameter-name token."""
        if float(height_um).is_integer():
            return str(int(height_um))
        return str(height_um).replace("-", "m").replace(".", "p")

    def _build_candidate_paths(self, requested: str) -> List[Path]:
        """
        Build a list of candidate file locations.

        This supports:
          - direct absolute/relative paths
          - Windows-style paths provided on non-Windows systems
          - basename lookups beside the module and in the current directory
          - CSV/XLSX/XLS alternate suffixes
        """
        raw = str(requested)
        module_dir = self._module_dir()
        cwd = Path.cwd()
        candidates: List[Path] = []

        def add_path(path: Path) -> None:
            if path not in candidates:
                candidates.append(path)

        direct = Path(raw).expanduser()
        add_path(direct)

        if re.match(r"^[A-Za-z]:[\\/]", raw):
            win_path = PureWindowsPath(raw)
            add_path(Path(win_path.name))
            add_path(module_dir / win_path.name)
            add_path(cwd / win_path.name)
        else:
            if not direct.is_absolute():
                add_path(module_dir / direct)
                add_path(cwd / direct)
            add_path(module_dir / direct.name)
            add_path(cwd / direct.name)

        with_suffixes: List[Path] = []
        for base in candidates:
            for suffix in ("", ".csv", ".xlsx", ".xls"):
                if suffix == "":
                    candidate = base
                else:
                    candidate = base if base.suffix.lower() == suffix else base.with_suffix(suffix)
                if candidate not in with_suffixes:
                    with_suffixes.append(candidate)

        return with_suffixes

    def _read_tabular_file(self, path: Path) -> pd.DataFrame:
        """Load a CSV or Excel file into a DataFrame."""
        suffix = path.suffix.lower()

        if suffix in {".xlsx", ".xls"}:
            df = pd.read_excel(path)
        else:
            try:
                df = pd.read_csv(path, sep=None, engine="python")
            except Exception:
                df = pd.read_csv(path)

        df.columns = [str(col).strip() for col in df.columns]
        return df

    def _generate_synthetic_data(self) -> pd.DataFrame:
        """
        Generate a smooth synthetic fallback curve.

        The synthetic axis is expressed in raw units chosen to resemble the
        apparent scale of the provided sample data: millimetres corresponding
        to a 0–12 µm approach range.
        """
        z_um = np.linspace(0.0, 12.0, 241)
        dfdz = (
            113.2816319749176
            - 0.13 * z_um
            - 0.02 * z_um**2
            + 0.0005 * z_um**3
        )
        z_raw_mm = z_um / 1000.0
        return pd.DataFrame({"z_bare": z_raw_mm, "dfdz_bare": dfdz})

    def _standardize_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        """
        Standardize and validate the dataframe columns.

        Required canonical columns:
          - z_bare
          - dfdz_bare
        """
        if df is None or df.empty:
            raise ValueError("Input dataframe is empty.")

        df = df.copy()
        df.columns = [str(col).strip() for col in df.columns]

        normalized_lookup = {
            self._normalize_column_name(col): col for col in df.columns
        }

        required = {}
        for canonical in ("z_bare", "dfdz_bare"):
            normalized = self._normalize_column_name(canonical)
            if normalized in normalized_lookup:
                required[canonical] = normalized_lookup[normalized]
                continue

            # Fallback fuzzy lookup.
            matches = [
                col
                for col in df.columns
                if normalized in self._normalize_column_name(col)
            ]
            if matches:
                required[canonical] = matches[0]
                continue

            raise KeyError(
                f"Required column '{canonical}' not found. "
                f"Available columns: {list(df.columns)}"
            )

        df = df.rename(
            columns={
                required["z_bare"]: "z_bare",
                required["dfdz_bare"]: "dfdz_bare",
            }
        )
        df = df[["z_bare", "dfdz_bare"]].copy()

        df["z_bare"] = pd.to_numeric(df["z_bare"], errors="coerce")
        df["dfdz_bare"] = pd.to_numeric(df["dfdz_bare"], errors="coerce")
        df = df.dropna(subset=["z_bare", "dfdz_bare"])

        if df.empty:
            raise ValueError("No valid numeric rows remain after cleaning.")

        # Average duplicate x-values before interpolation.
        df = (
            df.groupby("z_bare", as_index=False)["dfdz_bare"]
            .mean()
            .sort_values("z_bare", kind="mergesort")
            .reset_index(drop=True)
        )

        if len(df) < 2:
            raise ValueError("At least two valid data points are required for interpolation.")

        return df

    def _infer_z_axis_unit(self, z_raw: np.ndarray) -> Dict[str, Any]:
        """
        Infer the raw z-axis unit from value magnitude.

        Heuristic:
          - very small values with small step size are treated as mm
          - very large values are treated as nm
          - otherwise values are treated as µm
        """
        z_raw = np.asarray(z_raw, dtype=float)
        z_abs_max = float(np.nanmax(np.abs(z_raw)))

        unique_z = np.unique(z_raw)
        diffs = np.diff(unique_z)
        positive_diffs = diffs[diffs > 0]
        median_step = (
            float(np.nanmedian(positive_diffs)) if positive_diffs.size > 0 else np.nan
        )

        if z_abs_max <= 0.1 and (not np.isfinite(median_step) or median_step < 0.05):
            return {"raw_unit": "mm", "raw_to_um": 1000.0}

        if z_abs_max >= 1e3 and (not np.isfinite(median_step) or median_step >= 0.5):
            return {"raw_unit": "nm", "raw_to_um": 1e-3}

        return {"raw_unit": "µm", "raw_to_um": 1.0}

    def _load_and_prepare_data(self) -> None:
        """Load the data file, or synthesize a fallback dataset if needed."""
        last_error: Optional[Exception] = None
        loaded_df: Optional[pd.DataFrame] = None

        for candidate in self._build_candidate_paths(self.requested_data_file):
            try:
                if candidate.exists():
                    loaded_df = self._read_tabular_file(candidate)
                    self._resolved_data_file = candidate
                    self.data_file = candidate
                    self._loaded_from_file = True
                    self._using_synthetic_data = False
                    break
            except Exception as exc:
                last_error = exc

        if loaded_df is None:
            if self.use_synthetic_if_missing:
                warnings.warn(
                    f"Could not load data file '{self.requested_data_file}'. "
                    "Using a synthetic fallback approach curve.",
                    RuntimeWarning,
                )
                loaded_df = self._generate_synthetic_data()
                self._resolved_data_file = None
                self.data_file = Path(self.requested_data_file)
                self._loaded_from_file = False
                self._using_synthetic_data = True
            else:
                if last_error is not None:
                    raise FileNotFoundError(
                        f"Could not load '{self.requested_data_file}'."
                    ) from last_error
                raise FileNotFoundError(f"Could not load '{self.requested_data_file}'.")

        self._raw_input_data = loaded_df.copy()

        try:
            prepared = self._standardize_dataframe(loaded_df)
        except Exception as exc:
            if self.use_synthetic_if_missing and not self._using_synthetic_data:
                warnings.warn(
                    "Loaded file could not be standardized; using synthetic fallback data. "
                    f"Original error: {exc}",
                    RuntimeWarning,
                )
                prepared = self._standardize_dataframe(self._generate_synthetic_data())
                self._loaded_from_file = False
                self._using_synthetic_data = True
                self._resolved_data_file = None
            else:
                raise

        unit_info = self._infer_z_axis_unit(prepared["z_bare"].to_numpy(dtype=float))
        self._z_raw_unit = str(unit_info["raw_unit"])
        self._z_raw_to_um = float(unit_info["raw_to_um"])

        self._z_raw = prepared["z_bare"].to_numpy(dtype=float)
        self._z_um = self._z_raw * self._z_raw_to_um
        self._dfdz = prepared["dfdz_bare"].to_numpy(dtype=float)

        self._z_min_raw = float(np.nanmin(self._z_raw))
        self._z_max_raw = float(np.nanmax(self._z_raw))
        self._z_min_um = float(np.nanmin(self._z_um))
        self._z_max_um = float(np.nanmax(self._z_um))

        self._data = pd.DataFrame(
            {
                "z_bare": self._z_raw,
                "z_bare_um": self._z_um,
                "dfdz_bare": self._dfdz,
            }
        )

    def _setup_interpolation(self) -> None:
        """Create the 1D interpolator for dfdz_bare(z_bare)."""
        if self._z_raw.size < 2:
            raise ValueError("Interpolation requires at least two data points.")

        if HAS_SCIPY:
            self._interp_raw = interp1d(
                self._z_raw,
                self._dfdz,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )
        else:
            self._interp_raw = None

    def _interpolate_raw(self, z_raw: float) -> float:
        """Interpolate the force gradient at a raw-axis z value."""
        z_raw = float(z_raw)

        if HAS_SCIPY and self._interp_raw is not None:
            value = self._interp_raw(z_raw)
            value = float(np.asarray(value).squeeze())
        else:
            value = float(
                np.interp(
                    z_raw,
                    self._z_raw,
                    self._dfdz,
                    left=np.nan,
                    right=np.nan,
                )
            )

        return float(value) if np.isfinite(value) else float("nan")

    def evaluate_dfdz_bare(self, z_value: float, unit: str = "raw") -> float:
        """
        Evaluate the tabulated bare approach curve at an arbitrary height.

        Args:
            z_value: Query height.
            unit: Either "raw" for the source-file axis or one of
                {"um", "µm"} for micrometres.

        Returns:
            Interpolated ∂Fz/∂z value in µN/m, or NaN if queried out of range.
        """
        unit_key = str(unit).strip().lower()

        if unit_key in {"raw", self._z_raw_unit.lower(), "z_bare"}:
            z_raw = float(z_value)
        elif unit_key in {"um", "µm", "micrometer", "micrometre", "z_bare_um"}:
            z_raw = float(z_value) / self._z_raw_to_um
        else:
            raise ValueError(
                f"Unsupported unit '{unit}'. Use 'raw' or 'um'."
            )

        return self._interpolate_raw(z_raw)

    def _compute_sign_change_heights_um(self) -> List[float]:
        """Find zero crossings of dfdz_bare(z) in micrometre coordinates."""
        z = self._z_um
        y = self._dfdz

        crossings: List[float] = []
        if len(z) < 2:
            return crossings

        z_span = max(float(np.nanmax(z) - np.nanmin(z)), 1.0)
        atol = 1e-12 * z_span

        for i in range(len(z) - 1):
            z0 = float(z[i])
            z1 = float(z[i + 1])
            y0 = float(y[i])
            y1 = float(y[i + 1])

            if not (np.isfinite(z0) and np.isfinite(z1) and np.isfinite(y0) and np.isfinite(y1)):
                continue

            if np.isclose(y0, 0.0):
                crossings.append(z0)

            if y0 * y1 < 0.0:
                frac = -y0 / (y1 - y0)
                z_cross = z0 + frac * (z1 - z0)
                crossings.append(float(z_cross))

        if np.isclose(float(y[-1]), 0.0):
            crossings.append(float(z[-1]))

        deduped: List[float] = []
        for value in sorted(crossings):
            if not deduped or not np.isclose(value, deduped[-1], atol=atol, rtol=0.0):
                deduped.append(float(value))

        return deduped

    def _analyze_curve(self) -> None:
        """Extract baseline descriptive metrics from the loaded curve."""
        idx_max = int(np.nanargmax(self._dfdz))
        idx_min = int(np.nanargmin(self._dfdz))

        self._dfdz_max = float(self._dfdz[idx_max])
        self._dfdz_min = float(self._dfdz[idx_min])

        self._z_at_dfdz_max_raw = float(self._z_raw[idx_max])
        self._z_at_dfdz_min_raw = float(self._z_raw[idx_min])

        self._z_at_dfdz_max_um = float(self._z_um[idx_max])
        self._z_at_dfdz_min_um = float(self._z_um[idx_min])

        diffs = np.diff(self._dfdz)
        tol = 1e-12 * max(1.0, float(np.nanmax(np.abs(self._dfdz))))
        self._monotonic_decreasing = bool(np.all(diffs <= tol))
        self._monotonic_increasing = bool(np.all(diffs >= -tol))

        self._sign_change_heights_um = self._compute_sign_change_heights_um()
        self._functional_form_text = self._compose_functional_form_text()

    def _compose_functional_form_text(self) -> str:
        """Build a concise text description of the curve characteristics."""
        if self._monotonic_decreasing:
            trend = "monotonic decreasing"
        elif self._monotonic_increasing:
            trend = "monotonic increasing"
        else:
            trend = "non-monotonic"

        sign_change_count = len(self._sign_change_heights_um)
        if sign_change_count == 0:
            sign_text = "no zero crossing within the sampled height range"
        elif sign_change_count == 1:
            sign_text = (
                f"one zero crossing near {self._sign_change_heights_um[0]:.6g} µm"
            )
        else:
            sign_text = (
                f"{sign_change_count} zero crossings between "
                f"{self._sign_change_heights_um[0]:.6g} µm and "
                f"{self._sign_change_heights_um[-1]:.6g} µm"
            )

        return (
            "1D piecewise-linear interpolation of the tabulated bare κ-ET "
            f"MFM force-gradient approach curve; {trend}; {sign_text}; "
            f"global maximum {self._dfdz_max:.6g} µN/m at {self._z_at_dfdz_max_um:.6g} µm; "
            f"global minimum {self._dfdz_min:.6g} µN/m at {self._z_at_dfdz_min_um:.6g} µm."
        )

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters for control and analysis."""
        self._param_values["z_bare"] = float(self._z_min_raw)
        self._param_timestamps["z_bare"] = time.time()

        # Primary independent parameter matching the raw CSV column.
        self.add_parameter(
            "z_bare",
            label="Tip height above bare κ-ET surface (raw axis)",
            unit=self._z_raw_unit,
            get_cmd=self._get_z_bare,
            set_cmd=self._set_z_bare,
            vals=Numbers(self._z_min_raw, self._z_max_raw),
        )

        # Convenience micrometre alias for the same coordinate.
        self.add_parameter(
            "z_bare_um",
            label="Tip height above bare κ-ET surface",
            unit="µm",
            get_cmd=self._get_z_bare_um,
            set_cmd=self._set_z_bare_um,
            vals=Numbers(self._z_min_um, self._z_max_um),
        )

        # Dependent interpolated response.
        self.add_parameter(
            "dfdz_bare",
            label="∂Fz/∂z (bare κ-ET)",
            unit="µN/m",
            get_cmd=self._get_dfdz_bare,
        )

        # Descriptive metadata and baseline metrics.
        self.add_parameter(
            "functional_form",
            label="Approach-curve functional form",
            unit="",
            get_cmd=self._get_functional_form,
        )
        self.add_parameter(
            "monotonic_decreasing",
            label="Monotonic decreasing",
            unit="",
            get_cmd=self._get_monotonic_decreasing,
        )
        self.add_parameter(
            "monotonic_increasing",
            label="Monotonic increasing",
            unit="",
            get_cmd=self._get_monotonic_increasing,
        )
        self.add_parameter(
            "sign_change_count",
            label="Number of ∂Fz/∂z sign changes",
            unit="",
            get_cmd=self._get_sign_change_count,
        )
        self.add_parameter(
            "first_sign_change_z_bare_um",
            label="First sign-change height",
            unit="µm",
            get_cmd=self._get_first_sign_change_z_bare_um,
        )
        self.add_parameter(
            "last_sign_change_z_bare_um",
            label="Last sign-change height",
            unit="µm",
            get_cmd=self._get_last_sign_change_z_bare_um,
        )

        self.add_parameter(
            "dfdz_bare_max",
            label="Maximum ∂Fz/∂z",
            unit="µN/m",
            get_cmd=self._get_dfdz_bare_max,
        )
        self.add_parameter(
            "dfdz_bare_min",
            label="Minimum ∂Fz/∂z",
            unit="µN/m",
            get_cmd=self._get_dfdz_bare_min,
        )
        self.add_parameter(
            "z_at_dfdz_bare_max_um",
            label="Height of maximum ∂Fz/∂z",
            unit="µm",
            get_cmd=self._get_z_at_dfdz_bare_max_um,
        )
        self.add_parameter(
            "z_at_dfdz_bare_min_um",
            label="Height of minimum ∂Fz/∂z",
            unit="µm",
            get_cmd=self._get_z_at_dfdz_bare_min_um,
        )

        self.add_parameter(
            "z_bare_min",
            label="Minimum z_bare (raw axis)",
            unit=self._z_raw_unit,
            get_cmd=lambda: float(self._z_min_raw),
        )
        self.add_parameter(
            "z_bare_max",
            label="Maximum z_bare (raw axis)",
            unit=self._z_raw_unit,
            get_cmd=lambda: float(self._z_max_raw),
        )
        self.add_parameter(
            "z_bare_um_min",
            label="Minimum tip height",
            unit="µm",
            get_cmd=lambda: float(self._z_min_um),
        )
        self.add_parameter(
            "z_bare_um_max",
            label="Maximum tip height",
            unit="µm",
            get_cmd=lambda: float(self._z_max_um),
        )
        self.add_parameter(
            "data_points",
            label="Number of tabulated points",
            unit="",
            get_cmd=lambda: int(len(self._z_raw)),
        )

        # Fixed-height baseline reference values.
        for z_ref_um in self.REFERENCE_HEIGHTS_UM:
            token = self._reference_height_token(z_ref_um)
            self.add_parameter(
                f"dfdz_bare_ref_z{token}_um",
                label=f"∂Fz/∂z at z={z_ref_um:g} µm",
                unit="µN/m",
                get_cmd=lambda z_ref_um=z_ref_um: self.evaluate_dfdz_bare(z_ref_um, unit="um"),
            )

    def _enforce_sweep_rate(
        self, param_name: str, new_value: float, max_rate_per_s: Optional[float]
    ) -> None:
        """Apply an optional sweep-rate limit using the stored timestamp history."""
        if max_rate_per_s is None:
            return

        now = time.time()
        old_value = self._param_values.get(param_name, None)
        old_time = self._param_timestamps.get(param_name, None)

        if old_value is not None and old_time is not None:
            dt = now - old_time
            if dt > 0:
                rate = abs(float(new_value) - float(old_value)) / dt
                if rate > max_rate_per_s:
                    raise ValueError(
                        f"Sweep rate for {param_name} is {rate:.6g} {self._z_raw_unit}/s, "
                        f"which exceeds the configured limit of {max_rate_per_s:.6g} "
                        f"{self._z_raw_unit}/s."
                    )

    def set_z_sweep_rate_limit(self, rate: Optional[float], unit: str = "raw") -> None:
        """
        Optionally configure a sweep-rate limit for the height coordinate.

        Args:
            rate: Maximum allowed sweep rate. Use None to disable limiting.
            unit: "raw" for the native dataset axis or "um" for micrometres.
        """
        if rate is None:
            self._z_sweep_rate_limit_raw_per_s = None
            return

        unit_key = str(unit).strip().lower()
        rate = float(rate)

        if rate <= 0:
            raise ValueError("Sweep-rate limit must be positive.")

        if unit_key in {"raw", self._z_raw_unit.lower(), "z_bare"}:
            self._z_sweep_rate_limit_raw_per_s = rate
        elif unit_key in {"um", "µm", "micrometer", "micrometre", "z_bare_um"}:
            self._z_sweep_rate_limit_raw_per_s = rate / self._z_raw_to_um
        else:
            raise ValueError(f"Unsupported unit '{unit}'. Use 'raw' or 'um'.")

    # -------------------------------------------------------------------------
    # Primary independent/dependent parameter methods
    # -------------------------------------------------------------------------

    def _get_z_bare(self) -> float:
        """Return the current raw-axis tip height."""
        return float(self._param_values["z_bare"])

    def _set_z_bare(self, value: float) -> None:
        """Set the current raw-axis tip height."""
        value = float(value)
        self._enforce_sweep_rate("z_bare", value, self._z_sweep_rate_limit_raw_per_s)
        self._param_values["z_bare"] = value
        self._param_timestamps["z_bare"] = time.time()

    def _get_z_bare_um(self) -> float:
        """Return the current tip height in micrometres."""
        return float(self._param_values["z_bare"] * self._z_raw_to_um)

    def _set_z_bare_um(self, value: float) -> None:
        """Set the current tip height in micrometres."""
        value = float(value)
        raw_value = value / self._z_raw_to_um
        self._set_z_bare(raw_value)

    def _get_dfdz_bare(self) -> float:
        """Return the interpolated force gradient at the current z_bare."""
        return self.evaluate_dfdz_bare(self._get_z_bare(), unit="raw")

    # -------------------------------------------------------------------------
    # Analysis parameter getters
    # -------------------------------------------------------------------------

    def _get_functional_form(self) -> str:
        """Return a concise textual description of the curve."""
        return str(self._functional_form_text)

    def _get_monotonic_decreasing(self) -> bool:
        """Return whether the tabulated curve is monotonic decreasing."""
        return bool(self._monotonic_decreasing)

    def _get_monotonic_increasing(self) -> bool:
        """Return whether the tabulated curve is monotonic increasing."""
        return bool(self._monotonic_increasing)

    def _get_sign_change_count(self) -> int:
        """Return the number of zero crossings."""
        return int(len(self._sign_change_heights_um))

    def _get_first_sign_change_z_bare_um(self) -> float:
        """Return the first zero-crossing height in µm, or NaN if absent."""
        if not self._sign_change_heights_um:
            return float("nan")
        return float(self._sign_change_heights_um[0])

    def _get_last_sign_change_z_bare_um(self) -> float:
        """Return the last zero-crossing height in µm, or NaN if absent."""
        if not self._sign_change_heights_um:
            return float("nan")
        return float(self._sign_change_heights_um[-1])

    def _get_dfdz_bare_max(self) -> float:
        """Return the maximum tabulated force gradient."""
        return float(self._dfdz_max)

    def _get_dfdz_bare_min(self) -> float:
        """Return the minimum tabulated force gradient."""
        return float(self._dfdz_min)

    def _get_z_at_dfdz_bare_max_um(self) -> float:
        """Return the micrometre height at which dfdz_bare is maximal."""
        return float(self._z_at_dfdz_max_um)

    def _get_z_at_dfdz_bare_min_um(self) -> float:
        """Return the micrometre height at which dfdz_bare is minimal."""
        return float(self._z_at_dfdz_min_um)

    # -------------------------------------------------------------------------
    # Convenience reporting
    # -------------------------------------------------------------------------

    def get_curve_summary(self) -> Dict[str, Any]:
        """
        Return a dictionary summarizing the baseline approach-curve characteristics.
        """
        reference_values = {
            f"z_{self._reference_height_token(z_ref)}_um": float(
                self.evaluate_dfdz_bare(z_ref, unit="um")
            )
            for z_ref in self.REFERENCE_HEIGHTS_UM
        }

        return {
            "loaded_from_file": bool(self._loaded_from_file),
            "using_synthetic_data": bool(self._using_synthetic_data),
            "requested_data_file": self.requested_data_file,
            "resolved_data_file": str(self._resolved_data_file) if self._resolved_data_file else None,
            "raw_z_unit": self._z_raw_unit,
            "z_raw_to_um": float(self._z_raw_to_um),
            "data_points": int(len(self._z_raw)),
            "z_range_raw": [float(self._z_min_raw), float(self._z_max_raw)],
            "z_range_um": [float(self._z_min_um), float(self._z_max_um)],
            "dfdz_min": float(self._dfdz_min),
            "dfdz_max": float(self._dfdz_max),
            "z_at_dfdz_min_um": float(self._z_at_dfdz_min_um),
            "z_at_dfdz_max_um": float(self._z_at_dfdz_max_um),
            "monotonic_decreasing": bool(self._monotonic_decreasing),
            "monotonic_increasing": bool(self._monotonic_increasing),
            "sign_change_count": int(len(self._sign_change_heights_um)),
            "sign_change_heights_um": [float(v) for v in self._sign_change_heights_um],
            "functional_form": str(self._functional_form_text),
            "reference_values_um": reference_values,
        }

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-L8W2J8GJ8",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Create a snapshot of the instrument state including dataset metadata."""
        snap = super().snapshot_base(
            update=update, params_to_skip_update=params_to_skip_update
        )
        snap["requested_data_file"] = self.requested_data_file
        snap["resolved_data_file"] = (
            str(self._resolved_data_file) if self._resolved_data_file else None
        )
        snap["loaded_from_file"] = bool(self._loaded_from_file)
        snap["using_synthetic_data"] = bool(self._using_synthetic_data)
        snap["raw_z_unit"] = self._z_raw_unit
        snap["z_raw_to_um"] = float(self._z_raw_to_um)
        snap["data_shape"] = tuple(self._data.shape) if self._data is not None else None
        snap["data_columns"] = list(self._data.columns) if self._data is not None else []
        snap["curve_summary"] = self.get_curve_summary()
        return snap
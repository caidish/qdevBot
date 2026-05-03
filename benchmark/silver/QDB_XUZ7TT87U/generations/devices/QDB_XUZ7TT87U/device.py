"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-XUZ7TT87U.

This device represents a reduced cryogenic magnetic-force-microscopy dataset
for the bare κ-ET region, with the independent variable ``z_bare`` and the
dependent response ``dfdz_bare`` loaded from CSV data.

The instrument exposes:
- z_bare: controllable tip height above the bare surface
- dfdz_bare: interpolated MFM response at the current z_bare
- read-only summary parameters describing whether the trace decreases/increases
  and whether it remains one sign or changes sign over the sampled range

The workbook appears to contain processed curve data rather than raw cantilever
telemetry, so dfdz_bare is treated operationally as a derived response with
units of Hz/µm.
"""

from __future__ import annotations

import warnings
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.validators import Numbers

    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        try:
            from qcodes.instrument import Instrument
        except Exception:
            from qcodes.instrument.base import Instrument

        class DummyBase(Instrument):
            """Compatibility fallback when qcodes DummyBase is unavailable."""
            pass

except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    interp1d = None
    HAS_SCIPY = False


class Device_QDB_XUZ7TT87U(DummyBase):
    """
    Virtual QCoDeS instrument for the bare-region MFM height sweep dataset.

    CSV columns:
    - z_bare
    - dfdz_bare

    Behavior:
    - ``z_bare`` is the independent settable coordinate.
    - ``dfdz_bare`` is returned by 1D interpolation of the loaded CSV trace.
    - The instrument also classifies the loaded trace by monotonic trend and
      sign behavior, so the user can query whether the response stays one sign
      or changes sign over the measured range.
    """

    CONTRIBUTION_ID = "QDB-XUZ7TT87U"
    DEFAULT_DATA_FILE = r".data\QDB-XUZ7TT87U_Bare.csv"
    REQUIRED_COLUMNS = ("z_bare", "dfdz_bare")

    # Embedded fallback based only on the provided sample rows so the instrument
    # remains importable and usable even when the external CSV is unavailable.
    EMBEDDED_SAMPLE_ROWS = [
        {
            "z_bare": 0.0,
            "dfdz_bare": 113.2816319749176,
        },
        {
            "z_bare": 0.0009781799999999,
            "dfdz_bare": 113.158014321615,
        },
        {
            "z_bare": 0.0019563699999998,
            "dfdz_bare": 112.735745098647,
        },
    ]

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV path. If not supplied, the default path for
                this contribution is used.
            **kwargs: Extra keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.requested_data_file = str(data_file or self.DEFAULT_DATA_FILE)
        self.data_file = self._resolve_existing_path(self.requested_data_file)

        self._using_embedded_data = False
        self._load_warning: Optional[str] = None

        self._data = pd.DataFrame(columns=list(self.REQUIRED_COLUMNS))
        self._z_data = np.array([], dtype=float)
        self._dfdz_data = np.array([], dtype=float)
        self._interp = None

        self._z_value = 0.0

        self._z_min: Optional[float] = None
        self._z_max: Optional[float] = None
        self._dfdz_min: Optional[float] = None
        self._dfdz_max: Optional[float] = None

        self._trace_trend = "unknown"
        self._trace_sign_behavior = "unknown"
        self._trace_changes_sign: Optional[int] = None
        self._trace_summary = "No data loaded."
        self._n_points = 0

        self._load_data()
        self._setup_interpolator()

        if self._z_data.size > 0:
            self._z_value = float(self._z_data[0])

        self._setup_parameters()

    @staticmethod
    def _resolve_existing_path(path_string: str) -> Path:
        """
        Resolve the first existing candidate path for the supplied file name.

        This handles absolute Windows paths, translated slash variants, and
        common fallback locations such as the current working directory and the
        directory containing this Python file.
        """
        raw = str(path_string)
        basename = PureWindowsPath(raw).name if ("\\" in raw or ":" in raw) else Path(raw).name

        candidates = [Path(raw)]
        if "\\" in raw:
            candidates.append(Path(raw.replace("\\", "/")))
        if basename:
            candidates.append(Path.cwd() / basename)
            try:
                candidates.append(Path(__file__).resolve().parent / basename)
            except Exception:
                pass

        seen = set()
        unique_candidates = []
        for candidate in candidates:
            key = str(candidate)
            if key not in seen:
                seen.add(key)
                unique_candidates.append(candidate)

        for candidate in unique_candidates:
            try:
                if candidate.exists():
                    return candidate.resolve()
            except Exception:
                continue

        return Path(raw)

    @staticmethod
    def _normalize_columns(df: pd.DataFrame) -> pd.DataFrame:
        """Normalize column names by stripping whitespace and BOM characters."""
        cleaned = df.copy()
        cleaned.columns = [str(col).replace("\ufeff", "").strip() for col in cleaned.columns]
        return cleaned

    def _read_dataframe(self, path: Path) -> pd.DataFrame:
        """
        Read the CSV file with a couple of parsing strategies.

        Returns the first parse that exposes the required columns after column
        normalization. If no parse exposes the required columns, the last
        successfully parsed dataframe is returned and later validation will fail.
        """
        attempts = [
            {},
            {"sep": None, "engine": "python"},
        ]

        last_df: Optional[pd.DataFrame] = None
        last_error: Optional[Exception] = None

        for kwargs in attempts:
            try:
                df = pd.read_csv(path, **kwargs)
                df = self._normalize_columns(df)
                last_df = df
                if all(col in df.columns for col in self.REQUIRED_COLUMNS):
                    return df
            except Exception as exc:
                last_error = exc

        if last_df is not None:
            return last_df

        if last_error is not None:
            raise last_error

        raise FileNotFoundError(f"Unable to read data file: {path}")

    def _clean_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        """
        Validate, sanitize, and sort the dataset.

        - Keeps only the required columns
        - Converts values to numeric
        - Removes NaN/Inf rows
        - Sorts by z_bare
        - Averages duplicate z_bare points
        """
        df = self._normalize_columns(df)

        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(
                f"CSV is missing required columns {missing}. "
                f"Available columns: {list(df.columns)}"
            )

        cleaned = df.loc[:, list(self.REQUIRED_COLUMNS)].copy()

        for col in self.REQUIRED_COLUMNS:
            cleaned[col] = pd.to_numeric(cleaned[col], errors="coerce")

        cleaned = cleaned.replace([np.inf, -np.inf], np.nan).dropna()

        if cleaned.empty:
            raise ValueError("No valid numeric rows remain after cleaning the CSV data.")

        cleaned = (
            cleaned.sort_values("z_bare")
            .groupby("z_bare", as_index=False)
            .agg({"dfdz_bare": "mean"})
            .sort_values("z_bare")
            .reset_index(drop=True)
        )

        return cleaned

    def _load_data(self) -> None:
        """Load CSV data or fall back to the embedded sample rows."""
        df: Optional[pd.DataFrame] = None

        if self.data_file.exists():
            try:
                raw_df = self._read_dataframe(self.data_file)
                df = self._clean_dataframe(raw_df)
            except Exception as exc:
                self._load_warning = (
                    f"Failed to load CSV data from {self.data_file!s}; "
                    f"falling back to embedded sample rows. Reason: {exc}"
                )
                warnings.warn(self._load_warning)
        else:
            self._load_warning = (
                f"Data file not found at {self.data_file!s}; "
                "falling back to embedded sample rows."
            )
            warnings.warn(self._load_warning)

        if df is None:
            self._using_embedded_data = True
            df = self._clean_dataframe(pd.DataFrame(self.EMBEDDED_SAMPLE_ROWS))

        self._data = df
        self._z_data = df["z_bare"].to_numpy(dtype=float)
        self._dfdz_data = df["dfdz_bare"].to_numpy(dtype=float)

        self._n_points = int(self._z_data.size)
        self._z_min = float(np.min(self._z_data)) if self._n_points else None
        self._z_max = float(np.max(self._z_data)) if self._n_points else None
        self._dfdz_min = float(np.min(self._dfdz_data)) if self._n_points else None
        self._dfdz_max = float(np.max(self._dfdz_data)) if self._n_points else None

        self._analyze_trace()

    def _setup_interpolator(self) -> None:
        """Create a 1D interpolator for dfdz_bare(z_bare)."""
        self._interp = None

        if self._z_data.size < 2:
            return

        if HAS_SCIPY:
            self._interp = interp1d(
                self._z_data,
                self._dfdz_data,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

    def _analyze_trace(self) -> None:
        """
        Classify the loaded trace.

        This determines:
        - monotonic trend versus z_bare
        - whether the response remains one sign or changes sign
        - a human-readable summary sentence
        """
        if self._dfdz_data.size == 0:
            self._trace_trend = "unknown"
            self._trace_sign_behavior = "unknown"
            self._trace_changes_sign = None
            self._trace_summary = "No valid data loaded."
            return

        y = self._dfdz_data
        atol = max(1e-12, 1e-12 * float(np.max(np.abs(y))))

        has_pos = bool(np.any(y > atol))
        has_neg = bool(np.any(y < -atol))
        has_zero = bool(np.any(np.abs(y) <= atol))

        if has_pos and has_neg:
            sign_behavior = "changes_sign"
            changes_sign = 1
        elif has_pos and has_zero:
            sign_behavior = "nonnegative_with_zero"
            changes_sign = 0
        elif has_neg and has_zero:
            sign_behavior = "nonpositive_with_zero"
            changes_sign = 0
        elif has_pos:
            sign_behavior = "positive_only"
            changes_sign = 0
        elif has_neg:
            sign_behavior = "negative_only"
            changes_sign = 0
        else:
            sign_behavior = "zero_only"
            changes_sign = 0

        if y.size < 2:
            trend = "single_point"
        else:
            dy = np.diff(y)
            if np.all(dy < -atol):
                trend = "strictly_decreasing"
            elif np.all(dy <= atol):
                trend = "nonincreasing"
            elif np.all(dy > atol):
                trend = "strictly_increasing"
            elif np.all(dy >= -atol):
                trend = "nondecreasing"
            else:
                trend = "nonmonotonic"

        self._trace_trend = trend
        self._trace_sign_behavior = sign_behavior
        self._trace_changes_sign = changes_sign
        self._trace_summary = self._build_trace_summary(trend, sign_behavior)

    @staticmethod
    def _build_trace_summary(trend: str, sign_behavior: str) -> str:
        """Build a concise natural-language summary of the trace."""
        if trend in ("strictly_decreasing", "nonincreasing"):
            trend_phrase = "decreases with increasing z_bare"
        elif trend in ("strictly_increasing", "nondecreasing"):
            trend_phrase = "increases with increasing z_bare"
        elif trend == "nonmonotonic":
            trend_phrase = "varies nonmonotonically with z_bare"
        elif trend == "single_point":
            trend_phrase = "is only defined at a single sampled z_bare point"
        else:
            trend_phrase = "has an undetermined trend versus z_bare"

        if sign_behavior == "positive_only":
            sign_phrase = "remains positive over the sampled range"
        elif sign_behavior == "negative_only":
            sign_phrase = "remains negative over the sampled range"
        elif sign_behavior == "nonnegative_with_zero":
            sign_phrase = "stays nonnegative and touches zero over the sampled range"
        elif sign_behavior == "nonpositive_with_zero":
            sign_phrase = "stays nonpositive and touches zero over the sampled range"
        elif sign_behavior == "changes_sign":
            sign_phrase = "changes sign over the sampled range"
        elif sign_behavior == "zero_only":
            sign_phrase = "stays at zero over the sampled range"
        else:
            sign_phrase = "has an undetermined sign behavior"

        return f"dfdz_bare {trend_phrase} and {sign_phrase}."

    def _build_z_validator(self) -> Numbers:
        """
        Build a validator for z_bare.

        If the actual CSV was loaded, constrain to the measured range.
        If the instrument is running from embedded fallback rows, use a broad
        validator so the class remains usable in simulation mode.
        """
        if self._using_embedded_data or self._z_min is None or self._z_max is None:
            return Numbers(-1e6, 1e6)

        if self._z_max > self._z_min:
            pad = max(1e-15, abs(self._z_max - self._z_min) * 1e-12)
            return Numbers(self._z_min - pad, self._z_max + pad)

        pad = max(1e-15, abs(self._z_min) * 1e-12 + 1e-15)
        return Numbers(self._z_min - pad, self._z_max + pad)

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        z_validator = self._build_z_validator()

        self.add_parameter(
            "z_bare",
            label="Bare-region tip height",
            unit="µm",
            get_cmd=self._get_z_bare,
            set_cmd=self._set_z_bare,
            vals=z_validator,
        )

        self.add_parameter(
            "dfdz_bare",
            label="Bare-region df/dz response",
            unit="Hz/µm",
            get_cmd=self._get_dfdz_bare,
        )

        self.add_parameter(
            "z_bare_min",
            label="Minimum measured z_bare",
            unit="µm",
            get_cmd=self._get_z_bare_min,
        )

        self.add_parameter(
            "z_bare_max",
            label="Maximum measured z_bare",
            unit="µm",
            get_cmd=self._get_z_bare_max,
        )

        self.add_parameter(
            "dfdz_bare_min",
            label="Minimum measured dfdz_bare",
            unit="Hz/µm",
            get_cmd=self._get_dfdz_bare_min,
        )

        self.add_parameter(
            "dfdz_bare_max",
            label="Maximum measured dfdz_bare",
            unit="Hz/µm",
            get_cmd=self._get_dfdz_bare_max,
        )

        self.add_parameter(
            "dfdz_bare_changes_sign",
            label="dfdz_bare changes sign",
            unit="",
            get_cmd=self._get_dfdz_bare_changes_sign,
        )

        self.add_parameter(
            "dfdz_bare_sign_behavior",
            label="dfdz_bare sign behavior",
            unit="",
            get_cmd=self._get_dfdz_bare_sign_behavior,
        )

        self.add_parameter(
            "dfdz_bare_trend",
            label="dfdz_bare trend",
            unit="",
            get_cmd=self._get_dfdz_bare_trend,
        )

        self.add_parameter(
            "trace_summary",
            label="Trace summary",
            unit="",
            get_cmd=self._get_trace_summary,
        )

        self.add_parameter(
            "n_points",
            label="Number of loaded data points",
            unit="",
            get_cmd=self._get_n_points,
        )

        self.add_parameter(
            "data_source",
            label="Data source",
            unit="",
            get_cmd=self._get_data_source,
        )

    def _set_z_bare(self, value: float) -> None:
        """Set the current z_bare value."""
        self._z_value = float(value)

    def _get_z_bare(self) -> float:
        """Return the current z_bare setpoint."""
        return float(self._z_value)

    def _get_dfdz_bare(self) -> float:
        """
        Return the interpolated dfdz_bare at the current z_bare.

        Out-of-range queries return NaN.
        """
        if self._z_data.size == 0:
            return float("nan")

        z = float(self._z_value)

        if self._z_data.size == 1:
            if np.isclose(z, self._z_data[0]):
                return float(self._dfdz_data[0])
            return float("nan")

        if self._interp is not None:
            value = self._interp(z)
            return float(np.asarray(value))

        value = np.interp(z, self._z_data, self._dfdz_data, left=np.nan, right=np.nan)
        return float(value)

    @staticmethod
    def _to_float_or_nan(value: Optional[float]) -> float:
        """Convert an optional float to float, using NaN when value is None."""
        return float("nan") if value is None else float(value)

    def _get_z_bare_min(self) -> float:
        """Return the minimum measured z_bare."""
        return self._to_float_or_nan(self._z_min)

    def _get_z_bare_max(self) -> float:
        """Return the maximum measured z_bare."""
        return self._to_float_or_nan(self._z_max)

    def _get_dfdz_bare_min(self) -> float:
        """Return the minimum measured dfdz_bare."""
        return self._to_float_or_nan(self._dfdz_min)

    def _get_dfdz_bare_max(self) -> float:
        """Return the maximum measured dfdz_bare."""
        return self._to_float_or_nan(self._dfdz_max)

    def _get_dfdz_bare_changes_sign(self) -> float:
        """Return 1 if the trace changes sign, 0 if it does not, NaN if unknown."""
        if self._trace_changes_sign is None:
            return float("nan")
        return float(self._trace_changes_sign)

    def _get_dfdz_bare_sign_behavior(self) -> str:
        """Return the sign classification of the loaded trace."""
        return str(self._trace_sign_behavior)

    def _get_dfdz_bare_trend(self) -> str:
        """Return the monotonic trend classification of the loaded trace."""
        return str(self._trace_trend)

    def _get_trace_summary(self) -> str:
        """Return a human-readable description of the loaded trace."""
        return str(self._trace_summary)

    def _get_n_points(self) -> int:
        """Return the number of valid loaded data points."""
        return int(self._n_points)

    def _get_data_source(self) -> str:
        """Return whether data came from the CSV file or the embedded sample."""
        return "embedded_sample" if self._using_embedded_data else "csv_file"

    def describe_trace(self) -> str:
        """
        Return a plain-language description of how dfdz_bare varies with z_bare.
        """
        return self._trace_summary

    def get_idn(self) -> Dict[str, str]:
        """Return standard instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """Create a snapshot of instrument state and dataset metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["contribution_id"] = self.CONTRIBUTION_ID
        snap["requested_data_file"] = self.requested_data_file
        snap["resolved_data_file"] = str(self.data_file)
        snap["data_source"] = self._get_data_source()
        snap["has_data"] = bool(self._n_points > 0)
        snap["data_shape"] = tuple(self._data.shape)
        snap["trace_characteristics"] = {
            "trend": self._trace_trend,
            "sign_behavior": self._trace_sign_behavior,
            "changes_sign": self._trace_changes_sign,
            "summary": self._trace_summary,
        }
        if self._load_warning is not None:
            snap["load_warning"] = self._load_warning
        return snap


__all__ = ["Device_QDB_XUZ7TT87U"]
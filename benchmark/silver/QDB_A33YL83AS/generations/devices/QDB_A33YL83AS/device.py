"""
Auto-generated QCoDeS virtual instrument for
QDB-A33YL83AS.

This instrument represents a processed comparison dataset relating
Debye Temperature Ratio (arb.u.) to thermal boundary conductance,
TBC (MW/m2K). It is intended as a high-level, data-driven virtual
instrument for lookup and interpolation over derived material-analysis
results rather than raw ultrafast pump-probe acquisition channels.

If the requested CSV file is unavailable, the instrument falls back to
the sample rows provided in the prompt so that it remains importable and
usable in simulation environments.
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    from qcodes.instrument import Instrument

    class DummyBase(Instrument):
        """Fallback DummyBase-compatible base class."""

        pass

from qcodes.validators import Numbers

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_A33YL83AS(DummyBase):
    """
    Virtual QCoDeS instrument for a processed Debye-temperature-ratio vs TBC dataset.

    The instrument exposes:
    - debye_temperature_ratio: independent lookup/setpoint coordinate
    - tbc: interpolated thermal boundary conductance at the current setpoint
    - nearest_debye_temperature_ratio / nearest_tbc: nearest measured observation
    - correlation and linear-fit summary parameters for the loaded dataset

    This is a data-driven analysis instrument, not a raw hardware driver.
    """

    DEFAULT_DATA_FILE = (
        r".data\QDB-A33YL83AS_3b Measurments.csv"
    )

    FALLBACK_SAMPLE_DATA = [
        {
            "Debye Temperature Ratio (arb.u.)": 0.1076,
            "TBC (MW/m2K)": 170.4998,
        },
        {
            "Debye Temperature Ratio (arb.u.)": 0.1919,
            "TBC (MW/m2K)": 60.1043,
        },
        {
            "Debye Temperature Ratio (arb.u.)": 0.1988,
            "TBC (MW/m2K)": 69.9172,
        },
    ]

    X_COLUMN_CANDIDATES = (
        "Debye Temperature Ratio (arb.u.)",
        "Debye Temperature Ratio",
        "debye_temperature_ratio",
        "debye temperature ratio",
    )

    Y_COLUMN_CANDIDATES = (
        "TBC (MW/m2K)",
        "TBC (MW/m²K)",
        "TBC",
        "tbc",
    )

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument instance name.
            data_file: Optional path to a CSV/XLSX file. If omitted, the default
                dataset path from the benchmark specification is used.
            **kwargs: Extra keyword arguments passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(data_file) if data_file is not None else Path(self.DEFAULT_DATA_FILE)

        self._data: pd.DataFrame = pd.DataFrame()
        self._clean_data: pd.DataFrame = pd.DataFrame()
        self._using_fallback_data: bool = False
        self._data_file_found: bool = False

        self._x_column: str = "Debye Temperature Ratio (arb.u.)"
        self._y_column: str = "TBC (MW/m2K)"

        self._x_data: np.ndarray = np.array([], dtype=float)
        self._y_data: np.ndarray = np.array([], dtype=float)

        self._debye_min: float = 0.0
        self._debye_max: float = 1.0
        self._debye_validator_min: float = 0.0
        self._debye_validator_max: float = 1.0

        self._debye_temperature_ratio_value: float = 0.0
        self._last_set_timestamp: float = time.time()

        self._interp_func = None
        self._interpolation_backend: str = "none"

        self._point_count: int = 0
        self._unique_point_count: int = 0
        self._pearson_r: float = float("nan")
        self._spearman_rho: float = float("nan")
        self._linear_fit_slope: float = float("nan")
        self._linear_fit_intercept: float = float("nan")
        self._fit_r_squared: float = float("nan")

        self._load_data()
        self._prepare_dataset()
        self._build_interpolator()
        self._setup_parameters()

    @staticmethod
    def _normalize_column_name(name: Any) -> str:
        """Normalize a column name for robust matching."""
        text = str(name).strip().lower()
        return "".join(ch for ch in text if ch.isalnum())

    def _match_column(self, df: pd.DataFrame, candidates: tuple[str, ...]) -> Optional[str]:
        """Return the best-matching column name from a dataframe."""
        exact_columns = {str(col).strip(): col for col in df.columns}
        normalized_columns = {
            self._normalize_column_name(col): col for col in df.columns
        }

        for candidate in candidates:
            if candidate in exact_columns:
                return exact_columns[candidate]

        for candidate in candidates:
            normalized = self._normalize_column_name(candidate)
            if normalized in normalized_columns:
                return normalized_columns[normalized]

        return None

    def _read_dataframe(self, path: Path) -> pd.DataFrame:
        """
        Read a tabular file with a few robust fallbacks.

        Supports CSV primarily, with Excel fallback if needed.
        """
        last_error: Optional[Exception] = None

        for encoding in ("utf-8", "utf-8-sig", "latin-1"):
            try:
                df = pd.read_csv(
                    path,
                    sep=None,
                    engine="python",
                    encoding=encoding,
                )
                if not df.empty:
                    df.columns = [str(col).strip() for col in df.columns]
                    return df
            except Exception as exc:
                last_error = exc

        try:
            df = pd.read_excel(path)
            if not df.empty:
                df.columns = [str(col).strip() for col in df.columns]
                return df
        except Exception as exc:
            last_error = exc

        if last_error is not None:
            raise last_error

        raise ValueError(f"Could not read data file: {path}")

    def _load_data(self) -> None:
        """Load the source data, or use embedded fallback rows if unavailable."""
        df: Optional[pd.DataFrame] = None

        try:
            if self.data_file.exists():
                df = self._read_dataframe(self.data_file)
                self._data_file_found = True
            else:
                self._data_file_found = False
        except Exception:
            df = None
            self._data_file_found = False

        if df is None or df.empty:
            df = pd.DataFrame(self.FALLBACK_SAMPLE_DATA)
            self._using_fallback_data = True
        else:
            self._using_fallback_data = False

        df.columns = [str(col).strip() for col in df.columns]
        self._data = df

    def _prepare_dataset(self) -> None:
        """Identify required columns, sanitize numeric data, and compute summary statistics."""
        if self._data.empty:
            raise ValueError("No data available for instrument initialization.")

        x_col = self._match_column(self._data, self.X_COLUMN_CANDIDATES)
        y_col = self._match_column(self._data, self.Y_COLUMN_CANDIDATES)

        numeric_cols = self._data.select_dtypes(include=[np.number]).columns.tolist()

        if x_col is None and numeric_cols:
            x_col = numeric_cols[0]

        if y_col is None:
            remaining_numeric = [col for col in numeric_cols if col != x_col]
            if remaining_numeric:
                y_col = remaining_numeric[0]

        if x_col is None or y_col is None:
            raise ValueError(
                "Could not identify independent/dependent columns in the dataset."
            )

        self._x_column = str(x_col)
        self._y_column = str(y_col)

        clean = self._data[[self._x_column, self._y_column]].copy()
        clean[self._x_column] = pd.to_numeric(clean[self._x_column], errors="coerce")
        clean[self._y_column] = pd.to_numeric(clean[self._y_column], errors="coerce")
        clean = clean.dropna().reset_index(drop=True)

        if clean.empty:
            raise ValueError("Dataset does not contain valid numeric values.")

        self._clean_data = clean

        grouped = (
            clean.groupby(self._x_column, as_index=False)[self._y_column]
            .mean()
            .sort_values(self._x_column)
            .reset_index(drop=True)
        )

        self._x_data = grouped[self._x_column].to_numpy(dtype=float)
        self._y_data = grouped[self._y_column].to_numpy(dtype=float)

        self._point_count = int(len(clean))
        self._unique_point_count = int(len(grouped))

        self._debye_min = float(np.min(self._x_data))
        self._debye_max = float(np.max(self._x_data))

        if self._debye_min == self._debye_max:
            self._debye_validator_min = self._debye_min - 1e-12
            self._debye_validator_max = self._debye_max + 1e-12
        else:
            self._debye_validator_min = self._debye_min
            self._debye_validator_max = self._debye_max

        self._debye_temperature_ratio_value = float(np.median(self._x_data))
        self._last_set_timestamp = time.time()

        x_raw = clean[self._x_column].to_numpy(dtype=float)
        y_raw = clean[self._y_column].to_numpy(dtype=float)

        self._pearson_r = self._compute_pearson_r(x_raw, y_raw)
        self._spearman_rho = self._compute_spearman_rho(x_raw, y_raw)
        (
            self._linear_fit_slope,
            self._linear_fit_intercept,
            self._fit_r_squared,
        ) = self._compute_linear_fit(x_raw, y_raw)

    def _build_interpolator(self) -> None:
        """Create a 1D interpolator for TBC as a function of Debye temperature ratio."""
        if self._x_data.size == 0:
            self._interp_func = None
            self._interpolation_backend = "none"
            return

        if self._x_data.size == 1:
            self._interp_func = None
            self._interpolation_backend = "constant"
            return

        if HAS_SCIPY:
            self._interp_func = interp1d(
                self._x_data,
                self._y_data,
                kind="linear",
                bounds_error=False,
                fill_value=(float(self._y_data[0]), float(self._y_data[-1])),
                assume_sorted=True,
            )
            self._interpolation_backend = "scipy.interp1d"
        else:
            self._interp_func = None
            self._interpolation_backend = "numpy.interp"

    @staticmethod
    def _compute_pearson_r(x: np.ndarray, y: np.ndarray) -> float:
        """Compute Pearson correlation coefficient."""
        if x.size < 2:
            return float("nan")
        if np.allclose(np.std(x), 0.0) or np.allclose(np.std(y), 0.0):
            return float("nan")
        return float(np.corrcoef(x, y)[0, 1])

    @staticmethod
    def _compute_spearman_rho(x: np.ndarray, y: np.ndarray) -> float:
        """Compute Spearman rank correlation coefficient without requiring scipy.stats."""
        if x.size < 2:
            return float("nan")

        x_rank = pd.Series(x).rank(method="average").to_numpy(dtype=float)
        y_rank = pd.Series(y).rank(method="average").to_numpy(dtype=float)

        if np.allclose(np.std(x_rank), 0.0) or np.allclose(np.std(y_rank), 0.0):
            return float("nan")

        return float(np.corrcoef(x_rank, y_rank)[0, 1])

    @staticmethod
    def _compute_linear_fit(x: np.ndarray, y: np.ndarray) -> tuple[float, float, float]:
        """Compute slope, intercept, and R^2 of a simple linear fit."""
        if x.size < 2:
            return float("nan"), float("nan"), float("nan")
        if np.allclose(np.std(x), 0.0):
            return float("nan"), float("nan"), float("nan")

        slope, intercept = np.polyfit(x, y, 1)
        y_fit = slope * x + intercept
        ss_res = float(np.sum((y - y_fit) ** 2))
        ss_tot = float(np.sum((y - np.mean(y)) ** 2))

        if np.isclose(ss_tot, 0.0):
            r_squared = 1.0 if np.isclose(ss_res, 0.0) else float("nan")
        else:
            r_squared = 1.0 - ss_res / ss_tot

        return float(slope), float(intercept), float(r_squared)

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for the virtual instrument."""
        self.add_parameter(
            "debye_temperature_ratio",
            label="Debye Temperature Ratio",
            unit="arb.u.",
            get_cmd=self._get_debye_temperature_ratio,
            set_cmd=self._set_debye_temperature_ratio,
            vals=Numbers(self._debye_validator_min, self._debye_validator_max),
        )

        self.add_parameter(
            "tbc",
            label="Thermal Boundary Conductance",
            unit="MW/m2K",
            get_cmd=self._get_tbc,
        )

        self.add_parameter(
            "nearest_debye_temperature_ratio",
            label="Nearest Measured Debye Temperature Ratio",
            unit="arb.u.",
            get_cmd=self._get_nearest_debye_temperature_ratio,
        )

        self.add_parameter(
            "nearest_tbc",
            label="Nearest Measured Thermal Boundary Conductance",
            unit="MW/m2K",
            get_cmd=self._get_nearest_tbc,
        )

        self.add_parameter(
            "pearson_r",
            label="Pearson Correlation Coefficient",
            unit="",
            get_cmd=self._get_pearson_r,
        )

        self.add_parameter(
            "spearman_rho",
            label="Spearman Rank Correlation Coefficient",
            unit="",
            get_cmd=self._get_spearman_rho,
        )

        self.add_parameter(
            "linear_fit_slope",
            label="Linear Fit Slope",
            unit="MW/m2K/arb.u.",
            get_cmd=self._get_linear_fit_slope,
        )

        self.add_parameter(
            "linear_fit_intercept",
            label="Linear Fit Intercept",
            unit="MW/m2K",
            get_cmd=self._get_linear_fit_intercept,
        )

        self.add_parameter(
            "fit_r_squared",
            label="Linear Fit R Squared",
            unit="",
            get_cmd=self._get_fit_r_squared,
        )

        self.add_parameter(
            "point_count",
            label="Number of Paired Observations",
            unit="",
            get_cmd=self._get_point_count,
        )

        self.add_parameter(
            "unique_point_count",
            label="Number of Unique Debye Ratio Points",
            unit="",
            get_cmd=self._get_unique_point_count,
        )

    def _get_debye_temperature_ratio(self) -> float:
        """Get the current Debye temperature ratio setpoint."""
        return float(self._debye_temperature_ratio_value)

    def _set_debye_temperature_ratio(self, value: float) -> None:
        """
        Set the Debye temperature ratio lookup coordinate.

        This is the independent virtual setpoint used to query the dataset.
        """
        numeric_value = float(value)

        if not np.isfinite(numeric_value):
            raise ValueError("debye_temperature_ratio must be a finite numeric value.")

        if numeric_value < self._debye_validator_min or numeric_value > self._debye_validator_max:
            raise ValueError(
                "debye_temperature_ratio is outside the allowed data range: "
                f"[{self._debye_validator_min}, {self._debye_validator_max}]"
            )

        self._debye_temperature_ratio_value = numeric_value
        self._last_set_timestamp = time.time()

    def _interpolate_tbc(self, debye_ratio: float) -> float:
        """Interpolate or look up TBC at the requested Debye temperature ratio."""
        if self._x_data.size == 0:
            return float("nan")

        if self._x_data.size == 1:
            return float(self._y_data[0])

        query = float(np.clip(debye_ratio, self._debye_min, self._debye_max))

        if self._interpolation_backend == "scipy.interp1d" and self._interp_func is not None:
            value = self._interp_func(query)
            return float(np.asarray(value).reshape(()))

        return float(np.interp(query, self._x_data, self._y_data))

    def _nearest_index(self, debye_ratio: float) -> int:
        """Return the index of the nearest measured x-value."""
        if self._x_data.size == 0:
            return 0
        return int(np.argmin(np.abs(self._x_data - float(debye_ratio))))

    def _get_tbc(self) -> float:
        """Get interpolated TBC at the current Debye temperature ratio setpoint."""
        return self._interpolate_tbc(self._debye_temperature_ratio_value)

    def _get_nearest_debye_temperature_ratio(self) -> float:
        """Get the nearest measured Debye temperature ratio to the current setpoint."""
        idx = self._nearest_index(self._debye_temperature_ratio_value)
        return float(self._x_data[idx])

    def _get_nearest_tbc(self) -> float:
        """Get the measured TBC at the nearest observed Debye temperature ratio."""
        idx = self._nearest_index(self._debye_temperature_ratio_value)
        return float(self._y_data[idx])

    def _get_pearson_r(self) -> float:
        """Get Pearson correlation coefficient for the loaded dataset."""
        return float(self._pearson_r)

    def _get_spearman_rho(self) -> float:
        """Get Spearman rank correlation coefficient for the loaded dataset."""
        return float(self._spearman_rho)

    def _get_linear_fit_slope(self) -> float:
        """Get the slope of the linear fit y = m*x + b."""
        return float(self._linear_fit_slope)

    def _get_linear_fit_intercept(self) -> float:
        """Get the intercept of the linear fit y = m*x + b."""
        return float(self._linear_fit_intercept)

    def _get_fit_r_squared(self) -> float:
        """Get R^2 for the linear fit."""
        return float(self._fit_r_squared)

    def _get_point_count(self) -> int:
        """Get the number of paired observations in the cleaned dataset."""
        return int(self._point_count)

    def _get_unique_point_count(self) -> int:
        """Get the number of unique x-values after grouping duplicates."""
        return int(self._unique_point_count)

    def get_tbc_at(self, debye_ratio: float) -> float:
        """
        Convenience method to query interpolated TBC directly.

        Args:
            debye_ratio: Debye temperature ratio in arb.u.

        Returns:
            Interpolated TBC in MW/m2K.
        """
        return self._interpolate_tbc(float(debye_ratio))

    def get_relationship_summary(self) -> str:
        """
        Return a concise text summary of the loaded Debye-ratio vs TBC relationship.
        """
        r = self._pearson_r
        r2 = self._fit_r_squared
        n = self._point_count

        if not np.isfinite(r):
            return f"Relationship unavailable: insufficient valid data points (n={n})."

        magnitude = abs(r)
        if magnitude >= 0.8:
            strength = "strong"
        elif magnitude >= 0.5:
            strength = "moderate"
        elif magnitude >= 0.2:
            strength = "weak"
        else:
            strength = "little or no"

        if r > 0.1:
            direction = "positive"
        elif r < -0.1:
            direction = "negative"
        else:
            direction = "clear linear"

        if strength == "little or no":
            phrase = "little or no linear relationship"
        elif direction == "clear linear":
            phrase = f"{strength} linear relationship"
        else:
            phrase = f"{strength} {direction} relationship"

        return f"{phrase} (Pearson r={r:.3f}, R^2={r2:.3f}, n={n})."

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_A33YL83AS",
            "serial": "QDB-A33YL83AS",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list[str]] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with data-source metadata."""
        snap = super().snapshot_base(
            update=update,
            params_to_skip_update=params_to_skip_update,
        )
        snap["data_file"] = str(self.data_file)
        snap["data_file_found"] = bool(self._data_file_found)
        snap["using_fallback_data"] = bool(self._using_fallback_data)
        snap["data_shape"] = tuple(self._data.shape)
        snap["x_column"] = self._x_column
        snap["y_column"] = self._y_column
        snap["point_count"] = int(self._point_count)
        snap["unique_point_count"] = int(self._unique_point_count)
        snap["x_range"] = [float(self._debye_min), float(self._debye_max)]
        snap["interpolation_backend"] = self._interpolation_backend
        snap["relationship_summary"] = self.get_relationship_summary()
        return snap
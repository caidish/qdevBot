"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-AOJQCR6RG.

This instrument represents a temperature-dependent longitudinal conductance
trace, using CSV columns:
    - T   : temperature in K
    - Gxx : longitudinal conductance in 1/Ohm

The underlying dataset is described as a processed transport-data table for an
alpha-Bi4Br4 device. Only the exported T-Gxx relationship is directly
represented here; magnetic-field, angular, bias, and other acquisition
metadata are not explicitly encoded in the file and therefore are not treated
as controllable instrument dimensions.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional

import math
import numpy as np
import pandas as pd

try:
    from qcodes.validators import Numbers

    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        from qcodes.instrument import Instrument as DummyBase
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


__all__ = ["Device_QDB_AOJQCR6RG"]


class Device_QDB_AOJQCR6RG(DummyBase):
    """Virtual QCoDeS instrument for the T-Gxx transport dataset."""

    DEFAULT_DATA_FILE = '.data/QDB-AOJQCR6RG_Sheet1.csv'
    REQUIRED_COLUMNS = ("T", "Gxx")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)

        self.data_file = str(self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE))
        self._data_file_used: str = ""
        self._using_fallback_data: bool = False
        self._load_errors: List[str] = []

        self._data: pd.DataFrame = pd.DataFrame(columns=["T", "Gxx"])
        self._T_data = np.array([], dtype=float)
        self._Gxx_data = np.array([], dtype=float)
        self._interpolator = None

        self._temperature_min = 0.0
        self._temperature_max = 0.0
        self._gxx_min = float("nan")
        self._gxx_max = float("nan")
        self._net_gxx_change = float("nan")
        self._mean_slope = float("nan")
        self._point_count = 0

        self._observed_temperature_dependence = ""
        self._limited_conclusion = ""

        self._load_data()
        self._setup_interpolator()
        self._current_T = float(self._temperature_min)
        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute(path_str: str) -> bool:
        return len(path_str) >= 2 and path_str[1] == ":"

    @staticmethod
    def _golden_root() -> Path:
        return Path(__file__).resolve().parents[3]

    def _resolve_data_file(self, data_file: str) -> Path:
        path_str = str(data_file).strip()
        candidate = Path(path_str).expanduser()

        if (
            candidate.is_absolute()
            or self._looks_like_windows_absolute(path_str)
            or path_str.startswith("\\\\")
        ):
            return candidate

        return (self._golden_root() / candidate).resolve()

    def _candidate_paths(self, raw_path: str) -> List[str]:
        candidates: List[str] = []
        raw = str(raw_path).strip()
        if raw:
            candidates.append(raw)

        try:
            p = Path(raw).expanduser()
            candidates.append(str(p))
        except Exception:
            pass

        if "\\" in raw:
            candidates.append(raw.replace("\\", "/"))

        unique: List[str] = []
        seen = set()
        for candidate in candidates:
            if candidate not in seen:
                seen.add(candidate)
                unique.append(candidate)
        return unique

    def _build_fallback_dataframe(self) -> pd.DataFrame:
        return pd.DataFrame(
            {"T": [2.0001, 2.03876, 2.07752], "Gxx": [1 / 2.95216, 1 / 2.95106, 1 / 2.94547]}
        )

    def _prepare_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        if df is None or df.empty:
            raise ValueError("Input dataframe is empty.")

        cleaned = df.copy()
        cleaned.columns = [str(col).strip() for col in cleaned.columns]
        normalized = {str(col).strip().lower(): str(col).strip() for col in cleaned.columns}
        if "t" not in normalized or "gxx" not in normalized:
            raise ValueError(
                f"CSV must contain columns {self.REQUIRED_COLUMNS}, but found {list(cleaned.columns)}"
            )

        cleaned = cleaned.rename(columns={normalized["t"]: "T", normalized["gxx"]: "Gxx"})[
            ["T", "Gxx"]
        ].copy()
        cleaned["T"] = pd.to_numeric(cleaned["T"], errors="coerce")
        cleaned["Gxx"] = pd.to_numeric(cleaned["Gxx"], errors="coerce")
        cleaned = cleaned.dropna(subset=["T", "Gxx"]).sort_values("T")
        cleaned = cleaned.groupby("T", as_index=False, sort=True)["Gxx"].mean()
        if cleaned.empty:
            raise ValueError("No valid numeric T/Gxx rows remain after cleaning.")
        return cleaned.reset_index(drop=True)

    def _load_data(self) -> None:
        try:
            loaded_df = self._prepare_dataframe(pd.read_csv(self.data_file))
        except FileNotFoundError as exc:
            self._load_errors.append(f"{self.data_file}: {exc}")
            raise FileNotFoundError(
                f"Required packaged data file not found: {self.data_file}"
            ) from exc
        except OSError as exc:
            self._load_errors.append(f"{self.data_file}: {exc}")
            raise OSError(f"Required packaged data file is unreadable: {self.data_file}") from exc
        except Exception as exc:
            self._load_errors.append(f"{self.data_file}: {exc}")
            raise RuntimeError(
                f"Failed to load required packaged data from {self.data_file}: {exc}"
            ) from exc

        self._data_file_used = self.data_file
        self._using_fallback_data = False

        self._data = loaded_df
        self._T_data = self._data["T"].to_numpy(dtype=float)
        self._Gxx_data = self._data["Gxx"].to_numpy(dtype=float)
        self._temperature_min = float(np.min(self._T_data))
        self._temperature_max = float(np.max(self._T_data))
        self._gxx_min = float(np.min(self._Gxx_data))
        self._gxx_max = float(np.max(self._Gxx_data))
        self._point_count = int(len(self._data))

        if self._point_count >= 2:
            self._net_gxx_change = float(self._Gxx_data[-1] - self._Gxx_data[0])
            dT = np.diff(self._T_data)
            dG = np.diff(self._Gxx_data)
            mask = np.isfinite(dT) & np.isfinite(dG) & (np.abs(dT) > 0)
            self._mean_slope = float(np.mean(dG[mask] / dT[mask])) if np.any(mask) else float("nan")
        else:
            self._net_gxx_change = 0.0
            self._mean_slope = float("nan")

        self._derive_descriptive_conclusions()

    def _derive_descriptive_conclusions(self) -> None:
        tmin = self._temperature_min
        tmax = self._temperature_max
        if self._point_count <= 1:
            observed = f"Only one T-Gxx point is available at T={tmin:.6g} K, so no temperature dependence can be established."
        else:
            dT = np.diff(self._T_data)
            dG = np.diff(self._Gxx_data)
            valid = np.isfinite(dT) & np.isfinite(dG) & (np.abs(dT) > 0)
            if not np.any(valid):
                observed = f"The trace spans {tmin:.6g} to {tmax:.6g} K, but finite slope information could not be evaluated."
            else:
                slopes = dG[valid] / dT[valid]
                dynamic_range = max(abs(self._gxx_max - self._gxx_min), 1e-12)
                tol = 1e-6 * dynamic_range
                frac_positive = float(np.mean(slopes > tol))
                frac_negative = float(np.mean(slopes < -tol))
                if frac_positive >= 0.999 and frac_negative == 0.0:
                    observed = f"Over the measured range {tmin:.6g} to {tmax:.6g} K, Gxx increases monotonically with increasing temperature."
                elif self._net_gxx_change > tol and frac_positive > frac_negative:
                    observed = f"Over the measured range {tmin:.6g} to {tmax:.6g} K, Gxx shows an overall increase with temperature, though the trace is not strictly monotonic."
                elif frac_negative >= 0.999 and frac_positive == 0.0:
                    observed = f"Over the measured range {tmin:.6g} to {tmax:.6g} K, Gxx decreases monotonically with increasing temperature."
                elif self._net_gxx_change < -tol and frac_negative > frac_positive:
                    observed = f"Over the measured range {tmin:.6g} to {tmax:.6g} K, Gxx shows an overall decrease with temperature, though the trace is not strictly monotonic."
                else:
                    observed = f"Over the measured range {tmin:.6g} to {tmax:.6g} K, the exported Gxx(T) trace is not well described by a single monotonic trend."

        limitation = (
            "From this table alone, only the descriptive temperature dependence of longitudinal conductance can be stated. "
            "Without magnetic-field magnitude, field orientation, angle-resolved data, transverse transport, or raw acquisition metadata, "
            "the dataset does not by itself support direct claims about magnetoresistance, Hall response, anisotropy, carrier type, "
            "or specific transport mechanisms."
        )
        self._observed_temperature_dependence = observed
        self._limited_conclusion = f"{observed} {limitation}"

    def _setup_interpolator(self) -> None:
        self._interpolator = None
        if self._point_count >= 2 and HAS_SCIPY:
            self._interpolator = interp1d(
                self._T_data,
                self._Gxx_data,
                kind="linear",
                bounds_error=False,
                fill_value=np.nan,
                assume_sorted=True,
            )

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "T",
            label="Temperature",
            unit="K",
            get_cmd=self._get_T,
            set_cmd=self._set_T,
            vals=Numbers(self._temperature_min, self._temperature_max),
        )
        self.add_parameter(
            "Gxx", label="Longitudinal conductance", unit="1/Ohm", get_cmd=self._get_Gxx
        )
        self.add_parameter(
            "T_min", label="Minimum measured temperature", unit="K", get_cmd=self._get_T_min
        )
        self.add_parameter(
            "T_max", label="Maximum measured temperature", unit="K", get_cmd=self._get_T_max
        )
        self.add_parameter(
            "Gxx_min",
            label="Minimum measured longitudinal conductance",
            unit="1/Ohm",
            get_cmd=self._get_Gxx_min,
        )
        self.add_parameter(
            "Gxx_max",
            label="Maximum measured longitudinal conductance",
            unit="1/Ohm",
            get_cmd=self._get_Gxx_max,
        )
        self.add_parameter(
            "dGxx_total",
            label="Net change in longitudinal conductance across measured range",
            unit="1/Ohm",
            get_cmd=self._get_dGxx_total,
        )
        self.add_parameter(
            "mean_dGxx_dT",
            label="Mean slope of longitudinal conductance versus temperature",
            unit="1/Ohm/K",
            get_cmd=self._get_mean_dGxx_dT,
        )
        self.add_parameter("n_points", label="Number of data points", get_cmd=self._get_n_points)
        self.add_parameter(
            "observed_temperature_dependence",
            label="Observed temperature dependence",
            get_cmd=self._get_observed_temperature_dependence,
        )
        self.add_parameter(
            "limited_conclusion",
            label="Limited descriptive conclusion",
            get_cmd=self._get_limited_conclusion,
        )
        self.add_parameter("data_source", label="Loaded data source", get_cmd=self._get_data_source)
        self.add_parameter(
            "using_fallback_data",
            label="Using fallback data",
            get_cmd=self._get_using_fallback_data,
        )

    def _set_T(self, value: float) -> None:
        numeric_value = float(value)
        if not math.isfinite(numeric_value):
            raise ValueError("Temperature must be a finite numeric value.")
        if numeric_value < self._temperature_min or numeric_value > self._temperature_max:
            raise ValueError(
                f"Temperature {numeric_value} K is outside the valid range {self._temperature_min} K to {self._temperature_max} K."
            )
        self._current_T = numeric_value

    def _get_T(self) -> float:
        return float(self._current_T)

    def _get_Gxx(self) -> float:
        if self._point_count == 0:
            return float("nan")
        if self._point_count == 1:
            return float(self._Gxx_data[0])
        t_val = float(self._current_T)
        if self._interpolator is not None:
            value = float(np.asarray(self._interpolator(t_val)).squeeze())
            return value if np.isfinite(value) else float("nan")
        if t_val < self._temperature_min or t_val > self._temperature_max:
            return float("nan")
        return float(np.interp(t_val, self._T_data, self._Gxx_data))

    def _get_T_min(self) -> float:
        return float(self._temperature_min)

    def _get_T_max(self) -> float:
        return float(self._temperature_max)

    def _get_Gxx_min(self) -> float:
        return float(self._gxx_min)

    def _get_Gxx_max(self) -> float:
        return float(self._gxx_max)

    def _get_dGxx_total(self) -> float:
        return float(self._net_gxx_change)

    def _get_mean_dGxx_dT(self) -> float:
        return float(self._mean_slope)

    def _get_n_points(self) -> int:
        return int(self._point_count)

    def _get_observed_temperature_dependence(self) -> str:
        return self._observed_temperature_dependence

    def _get_limited_conclusion(self) -> str:
        return self._limited_conclusion

    def _get_data_source(self) -> str:
        return self._data_file_used

    def _get_using_fallback_data(self) -> bool:
        return bool(self._using_fallback_data)

    def get_idn(self) -> Dict[str, str]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-AOJQCR6RG",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self, update: bool = False, params_to_skip_update: Optional[list] = None
    ) -> Dict[str, Any]:
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file_requested"] = self.data_file
        snap["data_file_used"] = self._data_file_used
        snap["using_fallback_data"] = self._using_fallback_data
        snap["data_shape"] = tuple(self._data.shape)
        snap["required_columns"] = list(self.REQUIRED_COLUMNS)
        snap["load_errors"] = list(self._load_errors)
        return snap

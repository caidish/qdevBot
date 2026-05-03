"""
Virtual QCoDeS instrument for the 50 K thermopower-versus-filling trace from a
magic-angle twisted bilayer graphene device.

Contribution ID:
QDB-64EYC7J46

This instrument treats the CSV as a post-processed 1D transport trace with:
- filling: derived moiré-band filling factor
- thermopower: Seebeck coefficient / thermopower at fixed temperature (50 K)

The instrument exposes:
- filling as the controllable independent parameter
- thermopower as an interpolated dependent parameter
- simple read-only analysis parameters describing sign changes, extrema,
  and prominent anomalies extracted from the trace
"""

from __future__ import annotations

import copy
import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


__all__ = [
    "Device_QDB_64EYC7J46"
]


class Device_QDB_64EYC7J46(
    DummyBase
):
    """
    Virtual QCoDeS instrument for the 50 K thermopower-versus-filling dataset.

    The underlying CSV is treated as a 1D trace:
        thermopower = f(filling) at fixed temperature = 50 K

    Parameters
    ----------
    filling:
        Independent settable parameter in units of e/moire unit cell.
    thermopower:
        Interpolated thermopower in uV/K.
    temperature:
        Fixed read-only temperature, 50 K.

    Additional read-only analysis parameters summarize:
    - data range
    - global extrema
    - zero-crossings
    - strongest curvature anomaly

    Notes
    -----
    This file is interpreted as source-data-level output tied to a figure panel,
    not raw acquisition output. Control mappings from gate voltage to filling are
    not recoverable from this CSV alone.
    """

    DEFAULT_DATA_FILE = r".data\QDB-64EYC7J46_50K Thermopower.csv"
    FIXED_TEMPERATURE_K = 50.0
    DEFAULT_FILLING_LIMITS = (-4.5, 4.5)
    MAX_EXPOSED_ZERO_CROSSINGS = 6

    COLUMN_ALIASES = {
        "filling": [
            "filling",
            "nu",
            "ν",
            "filling_factor",
            "fill",
            "carrier_filling",
        ],
        "thermopower": [
            "thermopower",
            "seebeck",
            "seebeck_coefficient",
            "s",
        ],
    }

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        max_filling_sweep_rate: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Parameters
        ----------
        name:
            QCoDeS instrument name.
        data_file:
            Optional CSV path. If omitted, the contribution-default path is used.
        max_filling_sweep_rate:
            Optional sweep-rate limit for filling in
            (e/moire unit cell) / second. If set, too-fast changes raise ValueError.
        **kwargs:
            Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        if max_filling_sweep_rate is not None and max_filling_sweep_rate <= 0:
            raise ValueError("max_filling_sweep_rate must be positive when provided.")

        self.data_file = self._resolve_data_file(
            data_file if data_file is not None else self.DEFAULT_DATA_FILE
        )
        self._max_filling_sweep_rate = max_filling_sweep_rate
        self._last_set_timestamp: Optional[float] = None

        self._raw_data: Optional[pd.DataFrame] = None
        self._column_map: Dict[str, str] = {}

        self._filling_data = np.array([], dtype=float)
        self._thermopower_data = np.array([], dtype=float)

        self._filling_min = float(self.DEFAULT_FILLING_LIMITS[0])
        self._filling_max = float(self.DEFAULT_FILLING_LIMITS[1])
        self._filling_validator_min = float(self.DEFAULT_FILLING_LIMITS[0])
        self._filling_validator_max = float(self.DEFAULT_FILLING_LIMITS[1])

        self._current_filling = 0.0

        self._features = self._empty_features()

        self._load_data()
        self._prepare_trace()
        self._analyze_trace_features()
        self._set_default_operating_point()
        self._setup_parameters()

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """
        Normalize a column name to improve robust matching.

        Examples:
            'Thermopower (uV/K)' -> 'thermopower_uv_k'
            ' filling ' -> 'filling'
        """
        normalized = str(name).strip().lower()
        normalized = normalized.replace("-", "_")
        normalized = re.sub(r"\s+", "_", normalized)
        normalized = re.sub(r"[^\w]+", "_", normalized)
        return normalized.strip("_")

    def _resolve_data_file(self, data_file: str) -> str:
        """
        Resolve the data file path.

        Windows absolute paths are preserved as-is even on non-Windows systems.
        Relative paths are resolved relative to this module's directory.
        """
        data_file_str = str(data_file)

        # Preserve Windows absolute paths verbatim.
        if re.match(r"^[A-Za-z]:[\\/]", data_file_str):
            return data_file_str

        path_obj = Path(data_file_str).expanduser()
        if path_obj.is_absolute():
            return str(path_obj)

        module_dir = Path(__file__).resolve().parent
        for base in (module_dir, *module_dir.parents):
            if (base / "station.yaml").exists():
                return str((base / path_obj).resolve())

        return str((module_dir / path_obj).resolve())

    def _empty_features(self) -> Dict[str, Any]:
        """Return the default empty feature-analysis structure."""
        return {
            "zero_crossings": [],
            "global_min": {"filling": np.nan, "thermopower": np.nan},
            "global_max": {"filling": np.nan, "thermopower": np.nan},
            "local_minima": [],
            "local_maxima": [],
            "anomalies": [],
            "summary": "No data loaded.",
        }

    def _load_data(self) -> None:
        """Load the CSV data into a pandas DataFrame."""
        try:
            self._raw_data = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will operate with "
                "no dataset loaded and return NaN for data-driven measurements.",
                RuntimeWarning,
            )
            self._raw_data = None
        except Exception as exc:
            warnings.warn(
                f"Failed to load CSV data from {self.data_file}: {exc}. "
                "Instrument will operate with no dataset loaded.",
                RuntimeWarning,
            )
            self._raw_data = None

    def _find_column(self, canonical_name: str) -> Optional[str]:
        """
        Find the actual DataFrame column that best matches a canonical name.
        """
        if self._raw_data is None:
            return None

        norm_to_original = {
            self._normalize_column_name(col): str(col) for col in self._raw_data.columns
        }
        aliases = self.COLUMN_ALIASES.get(canonical_name, [canonical_name])

        # Exact normalized alias match.
        for alias in aliases:
            alias_norm = self._normalize_column_name(alias)
            if alias_norm in norm_to_original:
                return norm_to_original[alias_norm]

        # Prefix or containment match, useful for names like 'thermopower_uv_k'.
        normalized_columns = list(norm_to_original.keys())
        for alias in aliases:
            alias_norm = self._normalize_column_name(alias)
            for norm_col in normalized_columns:
                if norm_col.startswith(alias_norm) or alias_norm in norm_col:
                    return norm_to_original[norm_col]

        return None

    def _prepare_trace(self) -> None:
        """
        Extract, clean, and sort the filling/thermopower trace.

        Duplicate filling values are averaged.
        """
        self._filling_data = np.array([], dtype=float)
        self._thermopower_data = np.array([], dtype=float)
        self._column_map = {}

        if self._raw_data is None:
            return

        filling_col = self._find_column("filling")
        thermopower_col = self._find_column("thermopower")

        if filling_col is None or thermopower_col is None:
            warnings.warn(
                "Required columns were not found in the CSV. "
                f"Available columns: {list(self._raw_data.columns)}",
                RuntimeWarning,
            )
            return

        self._column_map = {
            "filling": filling_col,
            "thermopower": thermopower_col,
        }

        df = self._raw_data[[filling_col, thermopower_col]].copy()
        df.columns = ["filling", "thermopower"]

        df["filling"] = pd.to_numeric(df["filling"], errors="coerce")
        df["thermopower"] = pd.to_numeric(df["thermopower"], errors="coerce")
        df = df.dropna(subset=["filling", "thermopower"])

        if df.empty:
            warnings.warn(
                "CSV was loaded, but no valid numeric rows remained after cleaning.",
                RuntimeWarning,
            )
            return

        # Average duplicate filling values to guarantee a well-defined 1D interpolation.
        df = df.groupby("filling", as_index=False)["thermopower"].mean()
        df = df.sort_values("filling").reset_index(drop=True)

        self._filling_data = df["filling"].to_numpy(dtype=float)
        self._thermopower_data = df["thermopower"].to_numpy(dtype=float)

        if self._filling_data.size > 0:
            self._filling_min = float(np.nanmin(self._filling_data))
            self._filling_max = float(np.nanmax(self._filling_data))

            span = max(self._filling_max - self._filling_min, 1.0)
            pad = 1e-9 * span + 1e-12
            self._filling_validator_min = self._filling_min - pad
            self._filling_validator_max = self._filling_max + pad

    def _set_default_operating_point(self) -> None:
        """
        Set the default current filling.

        Preference:
        1. nearest available point to filling = 0
        2. midpoint of allowed range
        """
        if self._filling_data.size > 0:
            idx = int(np.argmin(np.abs(self._filling_data)))
            self._current_filling = float(self._filling_data[idx])
        else:
            self._current_filling = float(
                0.5 * (self._filling_validator_min + self._filling_validator_max)
            )

    def _setup_parameters(self) -> None:
        """Register all QCoDeS parameters."""
        # Independent parameter: derived moiré-band filling.
        self.add_parameter(
            "filling",
            label="Filling",
            unit="e/moire unit cell",
            get_cmd=self._get_filling,
            set_cmd=self._set_filling,
            vals=Numbers(self._filling_validator_min, self._filling_validator_max),
        )

        # Dependent parameter: thermopower / Seebeck coefficient.
        self.add_parameter(
            "thermopower",
            label="Thermopower",
            unit="uV/K",
            get_cmd=self._get_thermopower,
        )

        # Fixed environmental parameter.
        self.add_parameter(
            "temperature",
            label="Temperature",
            unit="K",
            get_cmd=self._get_temperature,
        )

        # Helpful derived readouts.
        self.add_parameter(
            "abs_thermopower",
            label="|Thermopower|",
            unit="uV/K",
            get_cmd=self._get_abs_thermopower,
        )

        self.add_parameter(
            "thermopower_sign",
            label="Thermopower sign",
            unit="",
            get_cmd=self._get_thermopower_sign,
        )

        # Trace metadata.
        self.add_parameter(
            "trace_point_count",
            label="Trace point count",
            unit="",
            get_cmd=self._get_trace_point_count,
        )

        self.add_parameter(
            "trace_filling_min",
            label="Trace filling min",
            unit="e/moire unit cell",
            get_cmd=self._get_trace_filling_min,
        )

        self.add_parameter(
            "trace_filling_max",
            label="Trace filling max",
            unit="e/moire unit cell",
            get_cmd=self._get_trace_filling_max,
        )

        # Global extrema.
        self.add_parameter(
            "global_max_filling",
            label="Global max filling",
            unit="e/moire unit cell",
            get_cmd=self._get_global_max_filling,
        )

        self.add_parameter(
            "global_max_thermopower",
            label="Global max thermopower",
            unit="uV/K",
            get_cmd=self._get_global_max_thermopower,
        )

        self.add_parameter(
            "global_min_filling",
            label="Global min filling",
            unit="e/moire unit cell",
            get_cmd=self._get_global_min_filling,
        )

        self.add_parameter(
            "global_min_thermopower",
            label="Global min thermopower",
            unit="uV/K",
            get_cmd=self._get_global_min_thermopower,
        )

        # Sign-change information.
        self.add_parameter(
            "zero_crossing_count",
            label="Zero-crossing count",
            unit="",
            get_cmd=self._get_zero_crossing_count,
        )

        for idx in range(self.MAX_EXPOSED_ZERO_CROSSINGS):
            self.add_parameter(
                f"zero_crossing_{idx + 1}",
                label=f"Zero crossing {idx + 1}",
                unit="e/moire unit cell",
                get_cmd=lambda idx=idx: self._get_zero_crossing(idx),
            )

        # Prominent anomaly / strongest curvature feature.
        self.add_parameter(
            "anomaly_count",
            label="Anomaly count",
            unit="",
            get_cmd=self._get_anomaly_count,
        )

        self.add_parameter(
            "strongest_anomaly_filling",
            label="Strongest anomaly filling",
            unit="e/moire unit cell",
            get_cmd=self._get_strongest_anomaly_filling,
        )

        self.add_parameter(
            "strongest_anomaly_thermopower",
            label="Strongest anomaly thermopower",
            unit="uV/K",
            get_cmd=self._get_strongest_anomaly_thermopower,
        )

        self.add_parameter(
            "strongest_anomaly_strength",
            label="Strongest anomaly curvature magnitude",
            unit="uV/K/(e/moire unit cell)^2",
            get_cmd=self._get_strongest_anomaly_strength,
        )

    def _get_filling(self) -> float:
        """Return the currently set filling."""
        return float(self._current_filling)

    def _set_filling(self, value: float) -> None:
        """
        Set the filling value.

        If a max filling sweep rate was provided at initialization, enforce it here.
        """
        value = float(value)
        now = time.time()

        if self._max_filling_sweep_rate is not None and self._last_set_timestamp is not None:
            dt = max(now - self._last_set_timestamp, 1e-12)
            dv = abs(value - self._current_filling)
            actual_rate = dv / dt
            if actual_rate > self._max_filling_sweep_rate:
                raise ValueError(
                    f"Requested filling change exceeds max_filling_sweep_rate. "
                    f"Actual rate: {actual_rate:.6g} (e/moire unit cell)/s, "
                    f"allowed: {self._max_filling_sweep_rate:.6g} (e/moire unit cell)/s."
                )

        self._current_filling = value
        self._last_set_timestamp = now

    def _interpolate_thermopower(self, filling: float) -> float:
        """
        Linearly interpolate the thermopower at a requested filling.

        Returns NaN if no data are loaded or if the requested point lies outside
        the trace range.
        """
        if self._filling_data.size == 0 or self._thermopower_data.size == 0:
            return float("nan")

        if self._filling_data.size == 1:
            if np.isclose(filling, self._filling_data[0]):
                return float(self._thermopower_data[0])
            return float("nan")

        interpolated = np.interp(
            filling,
            self._filling_data,
            self._thermopower_data,
            left=np.nan,
            right=np.nan,
        )
        return float(interpolated)

    def _get_thermopower(self) -> float:
        """Return thermopower interpolated at the current filling."""
        return self._interpolate_thermopower(self._current_filling)

    def _get_temperature(self) -> float:
        """Return the fixed temperature of this trace."""
        return float(self.FIXED_TEMPERATURE_K)

    def _get_abs_thermopower(self) -> float:
        """Return the absolute thermopower at the current filling."""
        value = self._get_thermopower()
        return float(np.abs(value)) if np.isfinite(value) else float("nan")

    def _get_thermopower_sign(self) -> float:
        """
        Return the sign of thermopower at the current filling.

        Returns:
            -1.0 for negative thermopower
             0.0 for zero thermopower
             1.0 for positive thermopower
             NaN if no data are available
        """
        value = self._get_thermopower()
        if not np.isfinite(value):
            return float("nan")
        if value > 0:
            return 1.0
        if value < 0:
            return -1.0
        return 0.0

    def _get_trace_point_count(self) -> int:
        """Return the number of cleaned points in the trace."""
        return int(self._filling_data.size)

    def _get_trace_filling_min(self) -> float:
        """Return the minimum filling present in the trace."""
        if self._filling_data.size == 0:
            return float("nan")
        return float(self._filling_min)

    def _get_trace_filling_max(self) -> float:
        """Return the maximum filling present in the trace."""
        if self._filling_data.size == 0:
            return float("nan")
        return float(self._filling_max)

    @staticmethod
    def _choose_smoothing_window(n_points: int) -> int:
        """
        Choose a small odd smoothing window for robust feature extraction.
        """
        if n_points < 3:
            return 1
        if n_points < 11:
            return 3
        if n_points < 51:
            return 5
        if n_points < 201:
            return 9
        if n_points < 1001:
            return 15
        return 21

    @staticmethod
    def _moving_average(y: np.ndarray, window: int) -> np.ndarray:
        """
        Apply edge-padded moving-average smoothing.
        """
        if window <= 1 or y.size < 3:
            return y.astype(float).copy()

        window = int(window)
        if window % 2 == 0:
            window += 1
        if window >= y.size:
            window = y.size if y.size % 2 == 1 else y.size - 1
        if window <= 1:
            return y.astype(float).copy()

        pad = window // 2
        y_padded = np.pad(y.astype(float), (pad, pad), mode="edge")
        kernel = np.ones(window, dtype=float) / float(window)
        return np.convolve(y_padded, kernel, mode="valid")

    @staticmethod
    def _fill_zero_signs(signs: np.ndarray) -> np.ndarray:
        """
        Replace zero entries in a sign array with neighboring nonzero signs.
        """
        filled = signs.astype(float).copy()
        if filled.size == 0:
            return filled

        for i in range(1, filled.size):
            if filled[i] == 0 and filled[i - 1] != 0:
                filled[i] = filled[i - 1]

        for i in range(filled.size - 2, -1, -1):
            if filled[i] == 0 and filled[i + 1] != 0:
                filled[i] = filled[i + 1]

        return filled

    @staticmethod
    def _deduplicate_positions(values: List[float], tolerance: float) -> List[float]:
        """
        Merge nearly identical positions into single averaged entries.
        """
        if not values:
            return []

        sorted_values = sorted(float(v) for v in values)
        deduped = [sorted_values[0]]

        for value in sorted_values[1:]:
            if abs(value - deduped[-1]) <= tolerance:
                deduped[-1] = 0.5 * (deduped[-1] + value)
            else:
                deduped.append(value)

        return deduped

    def _build_extrema_list(
        self,
        x: np.ndarray,
        y: np.ndarray,
        y_smooth: np.ndarray,
        candidate_indices: List[int],
        kind: str,
        max_count: int = 6,
    ) -> List[Dict[str, float]]:
        """
        Build a ranked list of local extrema with a simple prominence estimate.
        """
        results: List[Dict[str, float]] = []
        if x.size < 5:
            return results

        span = max(5, min(50, x.size // 20))
        min_spacing = max(3, x.size // 50)

        for idx in candidate_indices:
            left0 = max(0, idx - span)
            right1 = min(x.size, idx + span + 1)

            if idx - left0 < 2 or right1 - idx - 1 < 2:
                continue

            left = y_smooth[left0:idx]
            right = y_smooth[idx + 1 : right1]
            if left.size == 0 or right.size == 0:
                continue

            if kind == "max":
                baseline = 0.5 * (np.min(left) + np.min(right))
                prominence = y_smooth[idx] - baseline
            else:
                baseline = 0.5 * (np.max(left) + np.max(right))
                prominence = baseline - y_smooth[idx]

            if not np.isfinite(prominence) or prominence <= 0:
                continue

            results.append(
                {
                    "idx": float(idx),
                    "filling": float(x[idx]),
                    "thermopower": float(y[idx]),
                    "prominence": float(prominence),
                }
            )

        results.sort(
            key=lambda rec: (rec["prominence"], abs(rec["thermopower"])),
            reverse=True,
        )

        selected: List[Dict[str, float]] = []
        for rec in results:
            idx = int(rec["idx"])
            if all(abs(idx - int(sel["idx"])) >= min_spacing for sel in selected):
                selected.append(rec)
            if len(selected) >= max_count:
                break

        for rec in selected:
            rec.pop("idx", None)

        return selected

    def _analyze_trace_features(self) -> None:
        """
        Extract simple filling-dependent features from the trace:
        - zero crossings
        - global extrema
        - local extrema
        - strongest curvature anomalies
        """
        self._features = self._empty_features()

        x = self._filling_data
        y = self._thermopower_data

        if x.size == 0 or y.size == 0:
            self._features["summary"] = "No data loaded."
            return

        # Global extrema.
        min_idx = int(np.nanargmin(y))
        max_idx = int(np.nanargmax(y))
        self._features["global_min"] = {
            "filling": float(x[min_idx]),
            "thermopower": float(y[min_idx]),
        }
        self._features["global_max"] = {
            "filling": float(x[max_idx]),
            "thermopower": float(y[max_idx]),
        }

        # Zero crossings of thermopower.
        zero_crossings: List[float] = []
        if x.size >= 2:
            dx = np.diff(x)
            positive_dx = dx[np.isfinite(dx) & (dx > 0)]
            tolerance = float(0.5 * np.nanmedian(positive_dx)) if positive_dx.size > 0 else 1e-9

            for i in range(x.size - 1):
                x1, x2 = float(x[i]), float(x[i + 1])
                y1, y2 = float(y[i]), float(y[i + 1])

                if not (
                    np.isfinite(x1) and np.isfinite(x2) and np.isfinite(y1) and np.isfinite(y2)
                ):
                    continue

                if y1 == 0.0:
                    zero_crossings.append(x1)

                if y1 == 0.0 and y2 == 0.0:
                    continue

                if y1 * y2 < 0.0:
                    crossing = x1 - y1 * (x2 - x1) / (y2 - y1)
                    zero_crossings.append(float(crossing))
                elif y1 != 0.0 and y2 == 0.0:
                    zero_crossings.append(x2)

            self._features["zero_crossings"] = self._deduplicate_positions(
                zero_crossings, tolerance
            )

        # Smoothed trace for local feature extraction.
        y_smooth = self._moving_average(y, self._choose_smoothing_window(x.size))

        if x.size >= 5:
            dy = np.diff(y_smooth)
            slope_sign = self._fill_zero_signs(np.sign(dy))

            max_candidates: List[int] = []
            min_candidates: List[int] = []

            for i in range(1, slope_sign.size):
                if slope_sign[i - 1] > 0 and slope_sign[i] < 0:
                    max_candidates.append(i)
                elif slope_sign[i - 1] < 0 and slope_sign[i] > 0:
                    min_candidates.append(i)

            self._features["local_maxima"] = self._build_extrema_list(
                x=x,
                y=y,
                y_smooth=y_smooth,
                candidate_indices=max_candidates,
                kind="max",
                max_count=6,
            )
            self._features["local_minima"] = self._build_extrema_list(
                x=x,
                y=y,
                y_smooth=y_smooth,
                candidate_indices=min_candidates,
                kind="min",
                max_count=6,
            )

            # Strongest curvature anomalies.
            d1 = np.gradient(y_smooth, x)
            d2 = np.gradient(d1, x)
            curvature_mag = np.abs(d2)

            candidate_order = np.argsort(curvature_mag)[::-1]
            min_spacing = max(5, x.size // 40)
            anomalies: List[Dict[str, float]] = []

            for idx in candidate_order:
                idx = int(idx)
                if idx <= 0 or idx >= x.size - 1:
                    continue
                if not np.isfinite(curvature_mag[idx]):
                    continue
                if all(abs(idx - int(a["idx"])) >= min_spacing for a in anomalies):
                    anomalies.append(
                        {
                            "idx": float(idx),
                            "filling": float(x[idx]),
                            "thermopower": float(y[idx]),
                            "strength": float(curvature_mag[idx]),
                        }
                    )
                if len(anomalies) >= 3:
                    break

            for anomaly in anomalies:
                anomaly.pop("idx", None)

            self._features["anomalies"] = anomalies

        self._features["summary"] = self._build_feature_summary()

    def _build_feature_summary(self) -> str:
        """
        Build a human-readable summary of the trace features.
        """
        if self._filling_data.size == 0:
            return "No data loaded."

        parts: List[str] = []
        parts.append(
            f"50 K thermopower trace spanning filling {self._filling_min:.3f} to "
            f"{self._filling_max:.3f} with {self._filling_data.size} cleaned points."
        )

        zero_crossings = self._features.get("zero_crossings", [])
        if zero_crossings:
            zc_text = ", ".join(
                f"{z:.3f}" for z in zero_crossings[: self.MAX_EXPOSED_ZERO_CROSSINGS]
            )
            parts.append(
                f"Thermopower changes sign {len(zero_crossings)} time(s), near filling {zc_text}."
            )
        else:
            parts.append("No thermopower sign change is resolved within the loaded trace.")

        global_max = self._features.get("global_max", {})
        global_min = self._features.get("global_min", {})
        if np.isfinite(global_max.get("filling", np.nan)) and np.isfinite(
            global_max.get("thermopower", np.nan)
        ):
            parts.append(
                f"Global maximum is {global_max['thermopower']:.3f} uV/K at filling "
                f"{global_max['filling']:.3f}."
            )
        if np.isfinite(global_min.get("filling", np.nan)) and np.isfinite(
            global_min.get("thermopower", np.nan)
        ):
            parts.append(
                f"Global minimum is {global_min['thermopower']:.3f} uV/K at filling "
                f"{global_min['filling']:.3f}."
            )

        local_maxima = self._features.get("local_maxima", [])
        local_minima = self._features.get("local_minima", [])
        if local_maxima:
            top_max = local_maxima[0]
            parts.append(
                f"Strongest local maximum appears near filling {top_max['filling']:.3f} "
                f"with thermopower {top_max['thermopower']:.3f} uV/K."
            )
        if local_minima:
            top_min = local_minima[0]
            parts.append(
                f"Strongest local minimum appears near filling {top_min['filling']:.3f} "
                f"with thermopower {top_min['thermopower']:.3f} uV/K."
            )

        anomalies = self._features.get("anomalies", [])
        if anomalies:
            top_anomaly = anomalies[0]
            parts.append(
                f"Strongest curvature anomaly occurs near filling {top_anomaly['filling']:.3f}."
            )

        return " ".join(parts)

    def trace_features(self) -> Dict[str, Any]:
        """
        Return a deep copy of the extracted feature dictionary.
        """
        return copy.deepcopy(self._features)

    def describe_trace_features(self) -> str:
        """
        Return a concise human-readable summary of the trace features.
        """
        return str(self._features.get("summary", "No feature summary available."))

    def _get_global_max_filling(self) -> float:
        """Return the filling of the global thermopower maximum."""
        return float(self._features["global_max"].get("filling", np.nan))

    def _get_global_max_thermopower(self) -> float:
        """Return the thermopower value at the global maximum."""
        return float(self._features["global_max"].get("thermopower", np.nan))

    def _get_global_min_filling(self) -> float:
        """Return the filling of the global thermopower minimum."""
        return float(self._features["global_min"].get("filling", np.nan))

    def _get_global_min_thermopower(self) -> float:
        """Return the thermopower value at the global minimum."""
        return float(self._features["global_min"].get("thermopower", np.nan))

    def _get_zero_crossing_count(self) -> int:
        """Return the number of resolved zero crossings."""
        return int(len(self._features.get("zero_crossings", [])))

    def _get_zero_crossing(self, index: int) -> float:
        """
        Return one resolved zero crossing by index, or NaN if unavailable.
        """
        zero_crossings = self._features.get("zero_crossings", [])
        if 0 <= index < len(zero_crossings):
            return float(zero_crossings[index])
        return float("nan")

    def _get_anomaly_count(self) -> int:
        """Return the number of retained prominent anomalies."""
        return int(len(self._features.get("anomalies", [])))

    def _get_strongest_anomaly_filling(self) -> float:
        """Return the filling position of the strongest curvature anomaly."""
        anomalies = self._features.get("anomalies", [])
        if anomalies:
            return float(anomalies[0].get("filling", np.nan))
        return float("nan")

    def _get_strongest_anomaly_thermopower(self) -> float:
        """Return the thermopower at the strongest curvature anomaly."""
        anomalies = self._features.get("anomalies", [])
        if anomalies:
            return float(anomalies[0].get("thermopower", np.nan))
        return float("nan")

    def _get_strongest_anomaly_strength(self) -> float:
        """Return the curvature magnitude of the strongest anomaly."""
        anomalies = self._features.get("anomalies", [])
        if anomalies:
            return float(anomalies[0].get("strength", np.nan))
        return float("nan")

    def get_idn(self) -> Dict[str, str]:
        """Return a standard instrument identification dictionary."""
        return {
            "vendor": "QDevBench",
            "model": (
                "Device_QDB_64EYC7J46"
            ),
            "serial": (
                "QDB-64EYC7J46"
            ),
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Extend the QCoDeS snapshot with dataset and feature-analysis metadata.
        """
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = bool(self._filling_data.size > 0)
        snap["trace_point_count"] = int(self._filling_data.size)
        snap["column_map"] = dict(self._column_map)
        snap["feature_summary"] = self.describe_trace_features()
        snap["feature_analysis"] = self.trace_features()
        return snap

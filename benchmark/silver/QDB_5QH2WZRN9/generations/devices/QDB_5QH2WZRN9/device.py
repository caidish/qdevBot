# -*- coding: utf-8 -*-
"""
Auto-generated QCoDeS virtual instrument for
QDB-5QH2WZRN9.

This instrument exposes a reciprocal-space intensity map with CSV columns:
- kc*       -> parameter name: kc_star
- kx        -> parameter name: kx
- Intensity -> parameter name: intensity

The underlying data are treated as a processed reciprocal-space surface in
(kc*, kx), with intensity returned by interpolation.
"""

from __future__ import annotations

import math
import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import LinearNDInterpolator, NearestNDInterpolator, RegularGridInterpolator

    HAS_SCIPY = True
except Exception:
    LinearNDInterpolator = None
    NearestNDInterpolator = None
    RegularGridInterpolator = None
    HAS_SCIPY = False


__all__ = ["Device_QDB_5QH2WZRN9"]


class Device_QDB_5QH2WZRN9(DummyBase):
    """
    Virtual QCoDeS instrument for a reciprocal-space intensity map in (kc*, kx).

    The CSV columns are mapped to QCoDeS-safe parameter names:
    - kc*       -> kc_star
    - kx        -> kx
    - Intensity -> intensity

    Independent parameters:
    - kc_star [Å^-1]
    - kx [Å^-1]

    Dependent parameters:
    - intensity [arb. u.]
    - normalized_intensity [dimensionless]
    - log10_intensity [dimensionless]

    Additional read-only global descriptors derived from the loaded map:
    - peak_intensity
    - peak_kc_star
    - peak_kx
    - intensity_center_kc_star
    - intensity_center_kx
    - anisotropy_ratio
    - center_offset
    - peak_to_mean_ratio
    - interpolation_mode
    - pattern_summary
    """

    CONTRIBUTION_ID = "QDB-5QH2WZRN9"
    MODEL = "Device_QDB_5QH2WZRN9"
    DEFAULT_DATA_FILE = (
        r".data\QDB-5QH2WZRN9_ED Fig.7a.csv"
    )

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        kc_star_rate_limit: Optional[float] = None,
        kx_rate_limit: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional path to CSV data. If omitted, the default
                contribution data path is used.
            kc_star_rate_limit: Optional max sweep rate for kc_star in Å^-1/s.
            kx_rate_limit: Optional max sweep rate for kx in Å^-1/s.
            **kwargs: Extra keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Raw / processed data containers
        self._data: Optional[pd.DataFrame] = None
        self._column_map: Dict[str, str] = {}
        self._original_columns = []

        # Interpolation state
        self._interpolation_mode = "simulation"
        self._grid_interpolator = None
        self._linear_nd_interpolator = None
        self._nearest_nd_interpolator = None
        self._grid_kc_axis = np.array([], dtype=float)
        self._grid_kx_axis = np.array([], dtype=float)
        self._grid_values: Optional[np.ndarray] = None
        self._raw_points = np.empty((0, 2), dtype=float)
        self._raw_points_norm = np.empty((0, 2), dtype=float)
        self._raw_intensity = np.array([], dtype=float)

        # Normalization for scattered interpolation / nearest-neighbor fallback
        self._norm_kc_min = 0.0
        self._norm_kc_range = 1.0
        self._norm_kx_min = 0.0
        self._norm_kx_range = 1.0

        # Bounds and derived statistics
        self._kc_star_min = -5.0
        self._kc_star_max = 5.0
        self._kx_min = -8.0
        self._kx_max = 8.0
        self._stats = self._default_stats()
        self._pattern_summary = "No valid data loaded."

        # Load and configure model
        self._load_data()
        self._configure_data_model()
        self._setup_interpolation()

        # Parameter state and optional rate limits
        self._param_values = {
            "kc_star": float(self._default_coordinate(self._stats.get("peak_kc_star"), self._kc_star_min, self._kc_star_max)),
            "kx": float(self._default_coordinate(self._stats.get("peak_kx"), self._kx_min, self._kx_max)),
        }
        now = time.time()
        self._param_timestamps = {"kc_star": now, "kx": now}
        self._param_rates: Dict[str, float] = {}

        if kc_star_rate_limit is not None:
            kc_star_rate_limit = float(kc_star_rate_limit)
            if kc_star_rate_limit <= 0:
                raise ValueError("kc_star_rate_limit must be positive when provided.")
            self._param_rates["kc_star"] = kc_star_rate_limit

        if kx_rate_limit is not None:
            kx_rate_limit = float(kx_rate_limit)
            if kx_rate_limit <= 0:
                raise ValueError("kx_rate_limit must be positive when provided.")
            self._param_rates["kx"] = kx_rate_limit

        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute_path(path_str: str) -> bool:
        """Return True if a path string looks like an absolute Windows path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", str(path_str)))

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve a data file path.

        Absolute POSIX paths and Windows drive-letter paths are preserved.
        Relative paths are searched from the current working directory and the
        directory containing this file.
        """
        path_str = str(data_file)
        candidate = Path(path_str).expanduser()

        if candidate.is_absolute() or self._looks_like_windows_absolute_path(path_str):
            return candidate

        cwd_candidate = Path.cwd() / candidate
        if cwd_candidate.exists():
            return cwd_candidate

        try:
            file_dir_candidate = Path(__file__).resolve().parent / candidate
            if file_dir_candidate.exists():
                return file_dir_candidate
            return file_dir_candidate
        except Exception:
            return cwd_candidate

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """
        Normalize a column name for tolerant matching.
        """
        normalized = str(name).strip().lower()
        normalized = normalized.replace("*", "star")
        normalized = normalized.replace("^", "")
        normalized = normalized.replace("å", "a")
        normalized = normalized.replace(" ", "")
        normalized = normalized.replace("_", "")
        normalized = normalized.replace("-", "")
        normalized = normalized.replace("/", "")
        normalized = normalized.replace("(", "")
        normalized = normalized.replace(")", "")
        normalized = normalized.replace("[", "")
        normalized = normalized.replace("]", "")
        normalized = normalized.replace("{", "")
        normalized = normalized.replace("}", "")
        return normalized

    @staticmethod
    def _first_matching_column(
        normalized_to_original: Dict[str, str], candidates: Tuple[str, ...]
    ) -> Optional[str]:
        """Find the first matching original column name from normalized candidates."""
        for candidate in candidates:
            normalized = Device_QDB_5QH2WZRN9._normalize_column_name(candidate)
            if normalized in normalized_to_original:
                return normalized_to_original[normalized]
        return None

    def _try_read_dataframe(self, path: Path) -> pd.DataFrame:
        """
        Try a sequence of robust tabular readers and return a DataFrame.
        """
        errors = []

        read_attempts = [
            {"reader": "csv", "kwargs": {"encoding": "utf-8-sig"}},
            {"reader": "csv", "kwargs": {"encoding": "utf-8-sig", "sep": None, "engine": "python"}},
            {"reader": "csv", "kwargs": {"encoding": "utf-8"}},
            {"reader": "csv", "kwargs": {"encoding": "utf-8", "sep": None, "engine": "python"}},
            {"reader": "csv", "kwargs": {"encoding": "latin1"}},
            {"reader": "csv", "kwargs": {"encoding": "latin1", "sep": None, "engine": "python"}},
            {"reader": "excel", "kwargs": {}},
        ]

        for attempt in read_attempts:
            try:
                if attempt["reader"] == "csv":
                    df = pd.read_csv(path, **attempt["kwargs"])
                else:
                    df = pd.read_excel(path, **attempt["kwargs"])

                if isinstance(df, pd.DataFrame) and df.shape[1] > 1:
                    return df
            except Exception as exc:
                errors.append(exc)

        if errors:
            raise errors[-1]
        raise ValueError(f"Unable to read tabular data from {path}")

    def _load_data(self) -> None:
        """
        Load and sanitize the reciprocal-space map from the configured file.
        """
        if not self.data_file.exists():
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            return

        try:
            df = self._try_read_dataframe(self.data_file)
            self._original_columns = [str(col) for col in df.columns]
            df.columns = [str(col).strip() for col in df.columns]

            normalized_to_original = {
                self._normalize_column_name(col): col for col in df.columns
            }

            kc_col = self._first_matching_column(
                normalized_to_original,
                ("kc*", "kc_star", "kcstar", "k_c*", "k c*", "kc"),
            )
            kx_col = self._first_matching_column(
                normalized_to_original,
                ("kx", "k_x", "k x"),
            )
            intensity_col = self._first_matching_column(
                normalized_to_original,
                ("intensity", "signal", "counts", "i"),
            )

            if kc_col is None or kx_col is None or intensity_col is None:
                raise ValueError(
                    f"Required columns were not found. Available columns: {list(df.columns)}"
                )

            self._column_map = {
                "kc_star": kc_col,
                "kx": kx_col,
                "intensity": intensity_col,
            }

            cleaned = df[[kc_col, kx_col, intensity_col]].copy()
            cleaned.columns = ["kc_star", "kx", "intensity"]

            for col in ("kc_star", "kx", "intensity"):
                cleaned[col] = pd.to_numeric(cleaned[col], errors="coerce")

            cleaned = cleaned.replace([np.inf, -np.inf], np.nan).dropna()
            if cleaned.empty:
                raise ValueError("No valid numeric data remained after cleaning.")

            # Average duplicate coordinate pairs if present.
            cleaned = (
                cleaned.groupby(["kc_star", "kx"], as_index=False)["intensity"]
                .mean()
                .sort_values(["kc_star", "kx"])
                .reset_index(drop=True)
            )

            if cleaned.empty:
                raise ValueError("No valid coordinate pairs remained after grouping.")

            self._data = cleaned

        except Exception as exc:
            warnings.warn(
                f"Failed to load or parse data from {self.data_file}: {exc}. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None

    @staticmethod
    def _default_stats() -> Dict[str, float]:
        """Return a default statistics dictionary."""
        return {
            "kc_star_min": float("nan"),
            "kc_star_max": float("nan"),
            "kx_min": float("nan"),
            "kx_max": float("nan"),
            "intensity_min": float("nan"),
            "intensity_max": float("nan"),
            "intensity_mean": float("nan"),
            "intensity_std": float("nan"),
            "intensity_min_positive": float("nan"),
            "peak_intensity": float("nan"),
            "peak_kc_star": float("nan"),
            "peak_kx": float("nan"),
            "intensity_center_kc_star": float("nan"),
            "intensity_center_kx": float("nan"),
            "kc_star_width": float("nan"),
            "kx_width": float("nan"),
            "anisotropy_ratio": float("nan"),
            "center_offset": float("nan"),
            "peak_to_mean_ratio": float("nan"),
        }

    def _compute_stats_from_arrays(
        self,
        kc_star_values: np.ndarray,
        kx_values: np.ndarray,
        intensity_values: np.ndarray,
    ) -> Dict[str, float]:
        """
        Compute physically meaningful global descriptors of the map.
        """
        stats = self._default_stats()

        kc_star_values = np.asarray(kc_star_values, dtype=float).ravel()
        kx_values = np.asarray(kx_values, dtype=float).ravel()
        intensity_values = np.asarray(intensity_values, dtype=float).ravel()

        mask = (
            np.isfinite(kc_star_values)
            & np.isfinite(kx_values)
            & np.isfinite(intensity_values)
        )

        if not np.any(mask):
            return stats

        kc = kc_star_values[mask]
        kx = kx_values[mask]
        intensity = intensity_values[mask]

        stats["kc_star_min"] = float(np.min(kc))
        stats["kc_star_max"] = float(np.max(kc))
        stats["kx_min"] = float(np.min(kx))
        stats["kx_max"] = float(np.max(kx))
        stats["intensity_min"] = float(np.min(intensity))
        stats["intensity_max"] = float(np.max(intensity))
        stats["intensity_mean"] = float(np.mean(intensity))
        stats["intensity_std"] = float(np.std(intensity))

        positive = intensity[intensity > 0]
        stats["intensity_min_positive"] = (
            float(np.min(positive)) if positive.size > 0 else float("nan")
        )

        peak_index = int(np.argmax(intensity))
        stats["peak_intensity"] = float(intensity[peak_index])
        stats["peak_kc_star"] = float(kc[peak_index])
        stats["peak_kx"] = float(kx[peak_index])

        # Use shifted positive weights so that moments remain well-defined even if
        # the intensity map contains zero or negative values.
        weights = intensity.astype(float).copy()
        min_weight = float(np.min(weights))
        if min_weight <= 0:
            weights = weights - min_weight + 1e-15
        if np.all(weights == 0):
            weights = np.ones_like(weights)

        weight_sum = float(np.sum(weights))
        center_kc = float(np.sum(weights * kc) / weight_sum)
        center_kx = float(np.sum(weights * kx) / weight_sum)

        stats["intensity_center_kc_star"] = center_kc
        stats["intensity_center_kx"] = center_kx

        var_kc = float(np.sum(weights * (kc - center_kc) ** 2) / weight_sum)
        var_kx = float(np.sum(weights * (kx - center_kx) ** 2) / weight_sum)

        width_kc = math.sqrt(max(var_kc, 0.0))
        width_kx = math.sqrt(max(var_kx, 0.0))

        stats["kc_star_width"] = float(width_kc)
        stats["kx_width"] = float(width_kx)
        stats["anisotropy_ratio"] = (
            float(width_kx / width_kc) if width_kc > 0 else float("nan")
        )

        kc_mid = 0.5 * (stats["kc_star_min"] + stats["kc_star_max"])
        kx_mid = 0.5 * (stats["kx_min"] + stats["kx_max"])
        kc_half_span = 0.5 * (stats["kc_star_max"] - stats["kc_star_min"])
        kx_half_span = 0.5 * (stats["kx_max"] - stats["kx_min"])
        kc_half_span = kc_half_span if kc_half_span > 0 else 1.0
        kx_half_span = kx_half_span if kx_half_span > 0 else 1.0

        stats["center_offset"] = float(
            math.sqrt(
                ((center_kc - kc_mid) / kc_half_span) ** 2
                + ((center_kx - kx_mid) / kx_half_span) ** 2
            )
        )

        mean_intensity = stats["intensity_mean"]
        stats["peak_to_mean_ratio"] = (
            float(stats["peak_intensity"] / mean_intensity)
            if mean_intensity != 0
            else float("nan")
        )

        return stats

    @staticmethod
    def _default_coordinate(value: Optional[float], min_value: float, max_value: float) -> float:
        """Choose a valid default coordinate."""
        if value is not None and np.isfinite(value):
            return float(value)
        if np.isfinite(min_value) and np.isfinite(max_value):
            return float(0.5 * (min_value + max_value))
        return 0.0

    def _simulate_intensity(self, kc_star: float, kx: float) -> float:
        """
        Synthetic fallback intensity surface used when the CSV data are unavailable.
        """
        g1 = np.exp(-0.5 * (((kc_star + 0.6) / 0.85) ** 2 + ((kx + 1.8) / 2.4) ** 2))
        g2 = 0.68 * np.exp(-0.5 * (((kc_star - 1.15) / 1.35) ** 2 + ((kx - 2.7) / 1.05) ** 2))
        ridge = 0.14 * np.exp(-0.5 * ((kc_star + 0.15) / 2.2) ** 2) * np.exp(
            -0.5 * (kx / 5.7) ** 2
        )
        return float(g1 + g2 + ridge)

    def _configure_simulation_defaults(self) -> None:
        """
        Configure bounds and statistics for simulation mode.
        """
        self._kc_star_min = -5.0
        self._kc_star_max = 5.0
        self._kx_min = -8.0
        self._kx_max = 8.0

        kc_axis = np.linspace(self._kc_star_min, self._kc_star_max, 181)
        kx_axis = np.linspace(self._kx_min, self._kx_max, 241)
        kc_grid, kx_grid = np.meshgrid(kc_axis, kx_axis, indexing="ij")
        intensity_grid = self._simulate_intensity(kc_grid, kx_grid)

        self._stats = self._compute_stats_from_arrays(
            kc_grid.ravel(), kx_grid.ravel(), np.asarray(intensity_grid).ravel()
        )
        self._pattern_summary = self._build_pattern_summary(data_loaded=False)
        self._interpolation_mode = "simulation"

    def _configure_data_model(self) -> None:
        """
        Configure bounds and summary statistics from loaded data, or fall back
        to simulation defaults if no valid data are available.
        """
        if self._data is None or self._data.empty:
            self._configure_simulation_defaults()
            return

        kc = self._data["kc_star"].to_numpy(dtype=float)
        kx = self._data["kx"].to_numpy(dtype=float)
        intensity = self._data["intensity"].to_numpy(dtype=float)

        self._stats = self._compute_stats_from_arrays(kc, kx, intensity)

        self._kc_star_min = float(self._stats["kc_star_min"])
        self._kc_star_max = float(self._stats["kc_star_max"])
        self._kx_min = float(self._stats["kx_min"])
        self._kx_max = float(self._stats["kx_max"])

        if not (
            np.isfinite(self._kc_star_min)
            and np.isfinite(self._kc_star_max)
            and np.isfinite(self._kx_min)
            and np.isfinite(self._kx_max)
        ):
            warnings.warn(
                "Loaded data did not yield finite coordinate bounds. "
                "Instrument will run in simulation mode.",
                RuntimeWarning,
            )
            self._data = None
            self._configure_simulation_defaults()
            return

        self._pattern_summary = self._build_pattern_summary(data_loaded=True)

        self._norm_kc_min = self._kc_star_min
        self._norm_kx_min = self._kx_min
        self._norm_kc_range = max(self._kc_star_max - self._kc_star_min, 1.0)
        self._norm_kx_range = max(self._kx_max - self._kx_min, 1.0)

    def _build_pattern_summary(self, data_loaded: bool) -> str:
        """
        Build a concise qualitative description of the scalar intensity map.
        """
        stats = self._stats

        peak_intensity = stats.get("peak_intensity", float("nan"))
        peak_kc = stats.get("peak_kc_star", float("nan"))
        peak_kx = stats.get("peak_kx", float("nan"))
        anisotropy = stats.get("anisotropy_ratio", float("nan"))
        offset = stats.get("center_offset", float("nan"))
        dominance = stats.get("peak_to_mean_ratio", float("nan"))

        if not (np.isfinite(peak_intensity) and np.isfinite(peak_kc) and np.isfinite(peak_kx)):
            if data_loaded:
                return "Loaded reciprocal-space map, but no valid summary statistics could be extracted."
            return "Simulation mode with synthetic reciprocal-space intensity surface."

        if np.isfinite(dominance):
            if dominance > 2.0:
                peak_desc = "a strongly dominant bright region"
            elif dominance > 1.2:
                peak_desc = "a moderately dominant bright region"
            else:
                peak_desc = "a broad intensity distribution without extreme single-point dominance"
        else:
            peak_desc = "an intensity distribution with undetermined peak dominance"

        if np.isfinite(anisotropy):
            if anisotropy > 1.2:
                anis_desc = f"anisotropic with broader spread along kx (width ratio={anisotropy:.2f})"
            elif anisotropy < 0.83:
                anis_desc = f"anisotropic with broader spread along kc* (width ratio={anisotropy:.2f})"
            else:
                anis_desc = f"approximately isotropic in second-moment width (width ratio={anisotropy:.2f})"
        else:
            anis_desc = "anisotropy could not be estimated"

        if np.isfinite(offset):
            if offset < 0.15:
                sym_desc = "approximately centered within the sampled window"
            elif offset < 0.35:
                sym_desc = "mildly off-centered, suggesting some asymmetry"
            else:
                sym_desc = "substantially off-centered, suggesting pronounced asymmetry"
        else:
            sym_desc = "symmetry could not be estimated"

        prefix = "Loaded reciprocal-space map" if data_loaded else "Synthetic reciprocal-space map"

        return (
            f"{prefix}: {peak_desc}; maximum at kc*={peak_kc:.6g} Å^-1, "
            f"kx={peak_kx:.6g} Å^-1 with intensity {peak_intensity:.6g} arb. u.; "
            f"{anis_desc}; {sym_desc}."
        )

    @staticmethod
    def _validator_bounds(min_value: float, max_value: float) -> Tuple[float, float]:
        """
        Expand bounds slightly to avoid boundary issues from floating-point precision.
        """
        if not (np.isfinite(min_value) and np.isfinite(max_value)):
            return -1e12, 1e12

        low = float(min(min_value, max_value))
        high = float(max(min_value, max_value))
        scale = max(abs(low), abs(high), abs(high - low), 1.0)
        eps = 1e-9 * scale
        return low - eps, high + eps

    def _setup_interpolation(self) -> None:
        """
        Set up interpolation for the loaded data.
        """
        self._grid_interpolator = None
        self._linear_nd_interpolator = None
        self._nearest_nd_interpolator = None
        self._grid_kc_axis = np.array([], dtype=float)
        self._grid_kx_axis = np.array([], dtype=float)
        self._grid_values = None
        self._raw_points = np.empty((0, 2), dtype=float)
        self._raw_points_norm = np.empty((0, 2), dtype=float)
        self._raw_intensity = np.array([], dtype=float)

        if self._data is None or self._data.empty:
            self._interpolation_mode = "simulation"
            return

        kc = self._data["kc_star"].to_numpy(dtype=float)
        kx = self._data["kx"].to_numpy(dtype=float)
        intensity = self._data["intensity"].to_numpy(dtype=float)

        self._raw_points = np.column_stack([kc, kx])
        self._raw_intensity = intensity
        self._raw_points_norm = self._normalize_points(kc, kx)

        try:
            pivot = self._data.pivot(index="kc_star", columns="kx", values="intensity")
            pivot = pivot.sort_index().sort_index(axis=1)

            expected_size = pivot.shape[0] * pivot.shape[1]
            complete_grid = expected_size == len(self._data) and not pivot.isna().any().any()

            if complete_grid:
                self._grid_kc_axis = pivot.index.to_numpy(dtype=float)
                self._grid_kx_axis = pivot.columns.to_numpy(dtype=float)
                self._grid_values = pivot.to_numpy(dtype=float)
                self._interpolation_mode = "grid"

                if HAS_SCIPY and RegularGridInterpolator is not None:
                    self._grid_interpolator = RegularGridInterpolator(
                        (self._grid_kc_axis, self._grid_kx_axis),
                        self._grid_values,
                        bounds_error=False,
                        fill_value=np.nan,
                    )
                return

        except Exception as exc:
            warnings.warn(
                f"Regular-grid detection failed; falling back to scattered interpolation. Details: {exc}",
                RuntimeWarning,
            )

        # Scattered-data interpolation
        if HAS_SCIPY and len(self._raw_points_norm) > 0:
            try:
                self._nearest_nd_interpolator = NearestNDInterpolator(
                    self._raw_points_norm, self._raw_intensity
                )
            except Exception as exc:
                warnings.warn(
                    f"Nearest-neighbor interpolator setup failed: {exc}",
                    RuntimeWarning,
                )

            if len(self._raw_points_norm) >= 3 and LinearNDInterpolator is not None:
                try:
                    self._linear_nd_interpolator = LinearNDInterpolator(
                        self._raw_points_norm, self._raw_intensity, fill_value=np.nan
                    )
                except Exception as exc:
                    warnings.warn(
                        f"Linear scattered interpolator setup failed; using nearest fallback. Details: {exc}",
                        RuntimeWarning,
                    )

        self._interpolation_mode = "scattered" if self._linear_nd_interpolator is not None else "nearest"

    def _setup_parameters(self) -> None:
        """
        Define QCoDeS parameters for the virtual instrument.
        """
        kc_low, kc_high = self._validator_bounds(self._kc_star_min, self._kc_star_max)
        kx_low, kx_high = self._validator_bounds(self._kx_min, self._kx_max)

        # Independent coordinates
        self.add_parameter(
            "kc_star",
            label="kc*",
            unit="Å^-1",
            get_cmd=self._get_kc_star,
            set_cmd=self._set_kc_star,
            vals=Numbers(kc_low, kc_high),
        )
        self.add_parameter(
            "kx",
            label="kx",
            unit="Å^-1",
            get_cmd=self._get_kx,
            set_cmd=self._set_kx,
            vals=Numbers(kx_low, kx_high),
        )

        # Interpolated dependent quantities
        self.add_parameter(
            "intensity",
            label="Intensity",
            unit="arb. u.",
            get_cmd=self._get_intensity,
        )
        self.add_parameter(
            "normalized_intensity",
            label="Normalized intensity",
            unit="",
            get_cmd=self._get_normalized_intensity,
        )
        self.add_parameter(
            "log10_intensity",
            label="log10(Intensity / arb. u.)",
            unit="",
            get_cmd=self._get_log10_intensity,
        )

        # Global map descriptors
        self.add_parameter(
            "peak_intensity",
            label="Peak intensity",
            unit="arb. u.",
            get_cmd=self._get_peak_intensity,
        )
        self.add_parameter(
            "peak_kc_star",
            label="Peak kc*",
            unit="Å^-1",
            get_cmd=self._get_peak_kc_star,
        )
        self.add_parameter(
            "peak_kx",
            label="Peak kx",
            unit="Å^-1",
            get_cmd=self._get_peak_kx,
        )
        self.add_parameter(
            "intensity_center_kc_star",
            label="Intensity-weighted center kc*",
            unit="Å^-1",
            get_cmd=self._get_intensity_center_kc_star,
        )
        self.add_parameter(
            "intensity_center_kx",
            label="Intensity-weighted center kx",
            unit="Å^-1",
            get_cmd=self._get_intensity_center_kx,
        )
        self.add_parameter(
            "anisotropy_ratio",
            label="Anisotropy ratio",
            unit="",
            get_cmd=self._get_anisotropy_ratio,
        )
        self.add_parameter(
            "center_offset",
            label="Center offset",
            unit="",
            get_cmd=self._get_center_offset,
        )
        self.add_parameter(
            "peak_to_mean_ratio",
            label="Peak-to-mean ratio",
            unit="",
            get_cmd=self._get_peak_to_mean_ratio,
        )
        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            unit="",
            get_cmd=self._get_interpolation_mode,
            snapshot_value=True,
        )
        self.add_parameter(
            "pattern_summary",
            label="Pattern summary",
            unit="",
            get_cmd=self._get_pattern_summary,
            snapshot_value=True,
        )

    def _set_param_with_rate(self, param_name: str, value: float) -> None:
        """
        Set a parameter value, optionally enforcing a maximum sweep rate.
        """
        value = float(value)

        if param_name in self._param_rates:
            current_time = time.time()
            previous_time = self._param_timestamps.get(param_name, None)
            previous_value = self._param_values.get(param_name, value)

            if previous_time is not None:
                dt = current_time - previous_time
                if dt > 0:
                    rate = abs(value - previous_value) / dt
                    max_rate = self._param_rates[param_name]
                    if rate > max_rate:
                        raise ValueError(
                            f"Sweep rate {rate:.6g} Å^-1/s exceeds allowed limit "
                            f"{max_rate:.6g} Å^-1/s for parameter {param_name}."
                        )

            self._param_timestamps[param_name] = current_time
        else:
            self._param_timestamps[param_name] = time.time()

        self._param_values[param_name] = value

    def _get_kc_star(self) -> float:
        """Return the current kc* coordinate."""
        return float(self._param_values["kc_star"])

    def _set_kc_star(self, value: float) -> None:
        """Set the current kc* coordinate."""
        self._set_param_with_rate("kc_star", value)

    def _get_kx(self) -> float:
        """Return the current kx coordinate."""
        return float(self._param_values["kx"])

    def _set_kx(self, value: float) -> None:
        """Set the current kx coordinate."""
        self._set_param_with_rate("kx", value)

    def set_coordinates(self, kc_star: float, kx: float) -> None:
        """
        Convenience method to set both reciprocal-space coordinates.
        """
        self._set_kc_star(kc_star)
        self._set_kx(kx)

    @staticmethod
    def _scalarize(value: Any) -> float:
        """Convert an interpolator output to a Python float."""
        if value is None:
            return float("nan")
        arr = np.asarray(value)
        if arr.size == 0:
            return float("nan")
        return float(arr.reshape(-1)[0])

    def _normalize_points(self, kc_values: np.ndarray, kx_values: np.ndarray) -> np.ndarray:
        """Normalize coordinate arrays to [approximately] 0..1 ranges."""
        kc_values = np.asarray(kc_values, dtype=float)
        kx_values = np.asarray(kx_values, dtype=float)
        kc_norm = (kc_values - self._norm_kc_min) / self._norm_kc_range
        kx_norm = (kx_values - self._norm_kx_min) / self._norm_kx_range
        return np.column_stack([kc_norm, kx_norm])

    def _normalize_query_point(self, kc_star: float, kx: float) -> np.ndarray:
        """Normalize a single query point for scattered interpolation."""
        return np.array(
            [
                (float(kc_star) - self._norm_kc_min) / self._norm_kc_range,
                (float(kx) - self._norm_kx_min) / self._norm_kx_range,
            ],
            dtype=float,
        )

    def _nearest_from_grid(self, kc_star: float, kx: float) -> float:
        """Nearest-neighbor fallback on a regular grid."""
        if self._grid_values is None or self._grid_kc_axis.size == 0 or self._grid_kx_axis.size == 0:
            return float("nan")

        i = int(np.argmin(np.abs(self._grid_kc_axis - kc_star)))
        j = int(np.argmin(np.abs(self._grid_kx_axis - kx)))
        return float(self._grid_values[i, j])

    def _manual_grid_interpolate(self, kc_star: float, kx: float) -> float:
        """
        Manual bilinear interpolation for regular-grid data.
        """
        if self._grid_values is None or self._grid_kc_axis.size == 0 or self._grid_kx_axis.size == 0:
            return float("nan")

        kc_axis = self._grid_kc_axis
        kx_axis = self._grid_kx_axis
        z = self._grid_values

        if kc_axis.size == 1 and kx_axis.size == 1:
            return float(z[0, 0])

        if (
            kc_star < kc_axis[0]
            or kc_star > kc_axis[-1]
            or kx < kx_axis[0]
            or kx > kx_axis[-1]
        ):
            return self._nearest_from_grid(kc_star, kx)

        # Find kc bracketing indices
        if kc_star <= kc_axis[0]:
            i0 = i1 = 0
        elif kc_star >= kc_axis[-1]:
            i0 = i1 = kc_axis.size - 1
        else:
            i1 = int(np.searchsorted(kc_axis, kc_star))
            i0 = i1 - 1
            if np.isclose(kc_star, kc_axis[i0]):
                i1 = i0
            elif i1 < kc_axis.size and np.isclose(kc_star, kc_axis[i1]):
                i0 = i1

        # Find kx bracketing indices
        if kx <= kx_axis[0]:
            j0 = j1 = 0
        elif kx >= kx_axis[-1]:
            j0 = j1 = kx_axis.size - 1
        else:
            j1 = int(np.searchsorted(kx_axis, kx))
            j0 = j1 - 1
            if np.isclose(kx, kx_axis[j0]):
                j1 = j0
            elif j1 < kx_axis.size and np.isclose(kx, kx_axis[j1]):
                j0 = j1

        if i0 == i1 and j0 == j1:
            return float(z[i0, j0])

        if i0 == i1:
            x0 = kx_axis[j0]
            x1 = kx_axis[j1]
            q0 = z[i0, j0]
            q1 = z[i0, j1]
            if not (np.isfinite(q0) and np.isfinite(q1)) or x1 == x0:
                return self._nearest_from_grid(kc_star, kx)
            t = (kx - x0) / (x1 - x0)
            return float((1 - t) * q0 + t * q1)

        if j0 == j1:
            x0 = kc_axis[i0]
            x1 = kc_axis[i1]
            q0 = z[i0, j0]
            q1 = z[i1, j0]
            if not (np.isfinite(q0) and np.isfinite(q1)) or x1 == x0:
                return self._nearest_from_grid(kc_star, kx)
            t = (kc_star - x0) / (x1 - x0)
            return float((1 - t) * q0 + t * q1)

        kc0 = kc_axis[i0]
        kc1 = kc_axis[i1]
        kx0 = kx_axis[j0]
        kx1 = kx_axis[j1]

        q00 = z[i0, j0]
        q01 = z[i0, j1]
        q10 = z[i1, j0]
        q11 = z[i1, j1]

        if not np.all(np.isfinite([q00, q01, q10, q11])):
            return self._nearest_from_grid(kc_star, kx)

        if kc1 == kc0 or kx1 == kx0:
            return self._nearest_from_grid(kc_star, kx)

        tkc = (kc_star - kc0) / (kc1 - kc0)
        tkx = (kx - kx0) / (kx1 - kx0)

        value = (
            (1 - tkc) * (1 - tkx) * q00
            + (1 - tkc) * tkx * q01
            + tkc * (1 - tkx) * q10
            + tkc * tkx * q11
        )
        return float(value)

    def _nearest_from_points(self, kc_star: float, kx: float) -> float:
        """Nearest-neighbor fallback on scattered raw points."""
        if self._raw_points_norm.size == 0 or self._raw_intensity.size == 0:
            return self._simulate_intensity(kc_star, kx)

        query = self._normalize_query_point(kc_star, kx)
        distances_sq = np.sum((self._raw_points_norm - query) ** 2, axis=1)
        index = int(np.argmin(distances_sq))
        return float(self._raw_intensity[index])

    def _evaluate_intensity(self, kc_star: float, kx: float) -> float:
        """
        Evaluate intensity at arbitrary (kc*, kx), using interpolation if data
        are available or a synthetic surface otherwise.
        """
        kc_star = float(kc_star)
        kx = float(kx)

        if self._data is None or self._data.empty:
            return self._simulate_intensity(kc_star, kx)

        if self._interpolation_mode == "grid":
            if self._grid_interpolator is not None:
                value = self._scalarize(self._grid_interpolator((kc_star, kx)))
                if np.isfinite(value):
                    return value
            value = self._manual_grid_interpolate(kc_star, kx)
            if np.isfinite(value):
                return value
            return self._nearest_from_grid(kc_star, kx)

        query = self._normalize_query_point(kc_star, kx)

        if self._linear_nd_interpolator is not None:
            value = self._scalarize(self._linear_nd_interpolator(query))
            if np.isfinite(value):
                return value

        if self._nearest_nd_interpolator is not None:
            value = self._scalarize(self._nearest_nd_interpolator(query))
            if np.isfinite(value):
                return value

        return self._nearest_from_points(kc_star, kx)

    def interpolate_at(self, kc_star: float, kx: float) -> float:
        """
        Convenience method that returns intensity at a requested coordinate
        without changing the instrument state.
        """
        return float(self._evaluate_intensity(kc_star, kx))

    def _get_intensity(self) -> float:
        """Return the interpolated intensity at the current coordinates."""
        return float(self._evaluate_intensity(self._get_kc_star(), self._get_kx()))

    def _get_normalized_intensity(self) -> float:
        """Return intensity normalized to the global data range."""
        intensity = self._get_intensity()
        min_intensity = float(self._stats.get("intensity_min", float("nan")))
        max_intensity = float(self._stats.get("intensity_max", float("nan")))
        denom = max_intensity - min_intensity

        if not (np.isfinite(intensity) and np.isfinite(min_intensity) and np.isfinite(max_intensity)):
            return float("nan")
        if denom <= 0:
            return 0.0
        return float((intensity - min_intensity) / denom)

    def _get_log10_intensity(self) -> float:
        """Return log10(intensity) when intensity is positive."""
        intensity = self._get_intensity()
        if not np.isfinite(intensity) or intensity <= 0:
            return float("nan")
        return float(np.log10(intensity))

    def _get_stat(self, key: str) -> float:
        """Return a scalar statistic."""
        value = self._stats.get(key, float("nan"))
        return float(value) if value is not None else float("nan")

    def _get_peak_intensity(self) -> float:
        return self._get_stat("peak_intensity")

    def _get_peak_kc_star(self) -> float:
        return self._get_stat("peak_kc_star")

    def _get_peak_kx(self) -> float:
        return self._get_stat("peak_kx")

    def _get_intensity_center_kc_star(self) -> float:
        return self._get_stat("intensity_center_kc_star")

    def _get_intensity_center_kx(self) -> float:
        return self._get_stat("intensity_center_kx")

    def _get_anisotropy_ratio(self) -> float:
        return self._get_stat("anisotropy_ratio")

    def _get_center_offset(self) -> float:
        return self._get_stat("center_offset")

    def _get_peak_to_mean_ratio(self) -> float:
        return self._get_stat("peak_to_mean_ratio")

    def _get_interpolation_mode(self) -> str:
        """Return the currently active interpolation mode."""
        return str(self._interpolation_mode)

    def _get_pattern_summary(self) -> str:
        """Return the qualitative summary of the reciprocal-space map."""
        return str(self._pattern_summary)

    def get_idn(self) -> Dict[str, str]:
        """
        Return an IDN-style dictionary.
        """
        return {
            "vendor": "QDevBench",
            "model": self.MODEL,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """
        Extend the base snapshot with data and interpolation metadata.
        """
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["column_map"] = dict(self._column_map)
        snap["interpolation_mode"] = self._interpolation_mode
        snap["bounds"] = {
            "kc_star": [float(self._kc_star_min), float(self._kc_star_max)],
            "kx": [float(self._kx_min), float(self._kx_max)],
        }
        snap["pattern_summary"] = self._pattern_summary

        if self._data is not None:
            snap["data_shape"] = list(self._data.shape)
            snap["data_columns"] = list(self._data.columns)
        else:
            snap["data_shape"] = None
            snap["data_columns"] = None

        snap["statistics"] = {key: float(value) if np.isfinite(value) else float("nan") for key, value in self._stats.items()}
        return snap
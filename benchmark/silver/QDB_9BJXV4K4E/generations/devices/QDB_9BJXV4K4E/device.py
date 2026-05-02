"""
Auto-generated QCoDeS virtual instrument for QDB-9BJXV4K4E.

This instrument exposes two gate-like control parameters, qdac1_OTR and qdac1_SRP,
and interpolates three measured response channels, lockin1_X, lockin1_R, and CurrR,
from a CSV export corresponding to a proximitized single-quantum-dot measurement.

Important caveats encoded in this instrument:
- The CSV appears to be a derived/post-processed export rather than a raw instrument log.
- Absolute calibration, bias axis, timestamp ordering, and lock-in settings are not present.
- qdac1_OTR and qdac1_SRP are treated as gate-voltage axes in volts by convention.
- lockin1_X and lockin1_R are treated as lock-in voltage-like outputs.
- CurrR is treated as a current-like output in amperes.
"""

from __future__ import annotations

import time
import warnings
from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    try:
        from qcodes.instrument import Instrument
    except Exception:
        from qcodes.instrument.base import Instrument

    class DummyBase(Instrument):
        """Compatibility fallback for environments without qcodes.mock_instruments.DummyBase."""

        pass

try:
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import LinearNDInterpolator, NearestNDInterpolator

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False
    LinearNDInterpolator = None
    NearestNDInterpolator = None
    warnings.warn(
        "scipy is not available. Falling back to manual nearest-neighbor lookup only.",
        RuntimeWarning,
    )


class Device_QDB_9BJXV4K4E(DummyBase):
    """
    Virtual QCoDeS instrument for the CSV export
    `QDB-9BJXV4K4E`.

    The dataset contains:
    - id: row identifier from the CSV export
    - qdac1_OTR: inferred QDAC output voltage / gate axis
    - qdac1_SRP: inferred QDAC output voltage / gate axis
    - lockin1_X: lock-in in-phase response
    - lockin1_R: lock-in magnitude response
    - CurrR: current-related readout

    This class:
    - loads the CSV file,
    - groups repeated gate coordinates per measured channel,
    - interpolates measured channels in the 2D gate space,
    - exposes qualitative analysis summaries as read-only parameters.

    Notes:
    - Interpolation is performed in normalized gate coordinates because the two
      gate axes can differ strongly in scale.
    - If linear interpolation is unavailable or returns NaN outside the convex hull,
      nearest-neighbor fallback is used by default.
    - The `id` parameter is not interpolated; it returns the nearest representative
      CSV row id for the currently selected gate coordinates.
    """

    CONTRIBUTION_ID = "QDB-9BJXV4K4E"
    DEFAULT_DATA_FILE = r".data\QDB-9BJXV4K4E_Fig2c_results.csv"

    REQUIRED_COLUMNS = (
        "id",
        "lockin1_X",
        "qdac1_OTR",
        "qdac1_SRP",
        "lockin1_R",
        "CurrR",
    )
    INDEPENDENT_PARAMETERS = ("qdac1_OTR", "qdac1_SRP")
    DEPENDENT_PARAMETERS = ("lockin1_X", "lockin1_R", "CurrR")

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        qdac1_OTR_rate_limit: Optional[float] = None,
        qdac1_SRP_rate_limit: Optional[float] = None,
        allow_nearest_extrapolation: bool = True,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV data file. Defaults to the
                requested contribution path.
            qdac1_OTR_rate_limit: Optional sweep-rate limit for qdac1_OTR in V/s.
            qdac1_SRP_rate_limit: Optional sweep-rate limit for qdac1_SRP in V/s.
            allow_nearest_extrapolation: If True, fall back to nearest-neighbor
                lookup when linear interpolation is unavailable or queried outside
                the convex hull of measured data.
            **kwargs: Additional kwargs passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file_requested = (
            str(data_file) if data_file is not None else self.DEFAULT_DATA_FILE
        )
        self.data_file = self._resolve_data_file(self.data_file_requested)
        self.allow_nearest_extrapolation = bool(allow_nearest_extrapolation)

        # Internal state for independent parameters and optional rate limiting.
        self._param_values: Dict[str, float] = {"qdac1_OTR": 0.0, "qdac1_SRP": 0.0}
        self._param_timestamps: Dict[str, float] = {
            "qdac1_OTR": time.time(),
            "qdac1_SRP": time.time(),
        }
        self._param_rates: Dict[str, Optional[float]] = {
            "qdac1_OTR": qdac1_OTR_rate_limit,
            "qdac1_SRP": qdac1_SRP_rate_limit,
        }

        # Data containers.
        self._data: Optional[pd.DataFrame] = None
        self._channel_tables: Dict[str, pd.DataFrame] = {}
        self._id_table: pd.DataFrame = pd.DataFrame()
        self._missing_fractions: Dict[str, float] = {}
        self._axis_stats: Dict[str, Dict[str, float]] = {}
        self._validators: Dict[str, tuple[float, float]] = {
            "qdac1_OTR": (-1e6, 1e6),
            "qdac1_SRP": (-1e6, 1e6),
        }

        # Interpolation containers.
        self._interpolators: Dict[str, Any] = {}
        self._nearest_interpolators: Dict[str, Any] = {}
        self._point_cloud: Dict[str, Dict[str, np.ndarray]] = {}
        self._interpolation_mode_by_channel: Dict[str, str] = {}

        # Analysis cache.
        self._analysis_cache: Dict[str, Any] = {
            "qualitative_correlations": "No data loaded.",
            "data_quality_limitations": "No data loaded.",
            "coupling_modulation_hypotheses": "No data loaded.",
            "correlation_details": {},
            "matched_channel_correlations": {},
        }

        # Summary stats.
        self._raw_coordinate_rows = 0
        self._unique_coordinate_rows = 0
        self._duplicate_coordinate_rows = 0

        self._load_data()
        self._initialize_state_from_data()
        self._setup_interpolation()
        self._build_analysis_cache()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # File and data preparation
    # -------------------------------------------------------------------------

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve a data-file path robustly.

        The requested path is preserved as the default and preferred location.
        If it does not exist, a few common fallback locations using the basename
        are checked to improve portability.
        """
        raw = str(data_file)
        candidates = []
        seen = set()

        def add_candidate(path_obj: Path) -> None:
            key = str(path_obj)
            if key not in seen:
                seen.add(key)
                candidates.append(path_obj)

        add_candidate(Path(raw))

        try:
            win_name = PureWindowsPath(raw).name
        except Exception:
            win_name = Path(raw).name

        if win_name:
            add_candidate(Path.cwd() / win_name)
            try:
                add_candidate(Path(__file__).resolve().parent / win_name)
            except Exception:
                pass

        for candidate in candidates:
            if candidate.exists():
                return candidate

        return candidates[0] if candidates else Path(raw)

    def _load_data(self) -> None:
        """Load CSV data and prepare grouped per-channel tables."""
        try:
            df = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will return NaN "
                "for measured channels until a valid CSV is supplied.",
                RuntimeWarning,
            )
            self._data = None
            return
        except Exception as exc:
            warnings.warn(
                f"Failed to load data file '{self.data_file}': {exc}. "
                "Instrument will run without data.",
                RuntimeWarning,
            )
            self._data = None
            return

        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(
                f"CSV file '{self.data_file}' is missing required columns: {missing}"
            )

        df = df.loc[:, self.REQUIRED_COLUMNS].copy()

        # Coerce all required fields to numeric.
        for col in self.REQUIRED_COLUMNS:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        self._data = df

        # Missingness summary on the raw export.
        self._missing_fractions = {
            col: float(df[col].isna().mean()) for col in self.REQUIRED_COLUMNS
        }

        coordinate_df = df.dropna(subset=list(self.INDEPENDENT_PARAMETERS))
        self._raw_coordinate_rows = int(len(coordinate_df))
        self._unique_coordinate_rows = int(
            coordinate_df.drop_duplicates(subset=list(self.INDEPENDENT_PARAMETERS)).shape[0]
        )
        self._duplicate_coordinate_rows = max(
            0, self._raw_coordinate_rows - self._unique_coordinate_rows
        )

        self._axis_stats = self._extract_axis_stats(df)

        # Build grouped channel tables separately so that sparse/NaN-filled rows
        # are handled correctly for each measured quantity.
        self._channel_tables = {
            dep: self._prepare_channel_table(dep) for dep in self.DEPENDENT_PARAMETERS
        }
        self._id_table = self._prepare_id_table()

    def _extract_axis_stats(self, df: pd.DataFrame) -> Dict[str, Dict[str, float]]:
        """Extract min/max/range information for the independent axes."""
        stats: Dict[str, Dict[str, float]] = {}
        for axis in self.INDEPENDENT_PARAMETERS:
            values = pd.to_numeric(df[axis], errors="coerce").to_numpy(dtype=float)
            values = values[np.isfinite(values)]

            if values.size == 0:
                min_val, max_val = -1.0, 1.0
            else:
                min_val = float(np.min(values))
                max_val = float(np.max(values))

            if max_val <= min_val:
                eps = max(1e-12, abs(min_val) * 1e-9, abs(max_val) * 1e-9, 1e-9)
                min_val -= eps
                max_val += eps

            stats[axis] = {
                "min": min_val,
                "max": max_val,
                "range": float(max_val - min_val),
            }
        return stats

    def _prepare_channel_table(self, channel: str) -> pd.DataFrame:
        """
        Prepare a per-channel table with one averaged value per unique gate point.

        This is important because the raw export can contain repeated gate
        coordinates with only one measured channel populated on a given row.
        """
        if self._data is None:
            return pd.DataFrame(columns=["qdac1_OTR", "qdac1_SRP", channel, "count"])

        cols = ["qdac1_OTR", "qdac1_SRP", channel]
        temp = self._data.loc[:, cols].dropna(subset=cols).copy()

        if temp.empty:
            return pd.DataFrame(columns=["qdac1_OTR", "qdac1_SRP", channel, "count"])

        grouped = (
            temp.groupby(["qdac1_OTR", "qdac1_SRP"], as_index=False)[channel]
            .mean()
            .sort_values(["qdac1_SRP", "qdac1_OTR"])
            .reset_index(drop=True)
        )
        counts = (
            temp.groupby(["qdac1_OTR", "qdac1_SRP"])
            .size()
            .reset_index(name="count")
        )

        return grouped.merge(counts, on=["qdac1_OTR", "qdac1_SRP"], how="left")

    def _prepare_id_table(self) -> pd.DataFrame:
        """
        Prepare a representative id lookup table by gate coordinates.

        The id is not interpolated physically. Instead, the instrument returns the
        nearest representative CSV id for the current gate settings.
        """
        if self._data is None:
            return pd.DataFrame(columns=["qdac1_OTR", "qdac1_SRP", "id", "count"])

        cols = ["id", "qdac1_OTR", "qdac1_SRP"]
        temp = self._data.loc[:, cols].dropna(subset=["qdac1_OTR", "qdac1_SRP"]).copy()

        if temp.empty:
            return pd.DataFrame(columns=["qdac1_OTR", "qdac1_SRP", "id", "count"])

        grouped_id = (
            temp.groupby(["qdac1_OTR", "qdac1_SRP"], as_index=False)["id"]
            .min()
            .sort_values(["qdac1_SRP", "qdac1_OTR"])
            .reset_index(drop=True)
        )
        counts = (
            temp.groupby(["qdac1_OTR", "qdac1_SRP"])
            .size()
            .reset_index(name="count")
        )

        return grouped_id.merge(counts, on=["qdac1_OTR", "qdac1_SRP"], how="left")

    def _initialize_state_from_data(self) -> None:
        """Initialize parameter values and validators from the loaded dataset."""
        if self._data is not None and not self._id_table.empty:
            start_x = float(self._id_table.iloc[0]["qdac1_OTR"])
            start_y = float(self._id_table.iloc[0]["qdac1_SRP"])
        elif self._data is not None:
            valid = self._data.dropna(subset=list(self.INDEPENDENT_PARAMETERS))
            if not valid.empty:
                start_x = float(valid.iloc[0]["qdac1_OTR"])
                start_y = float(valid.iloc[0]["qdac1_SRP"])
            else:
                start_x = 0.0
                start_y = 0.0
        else:
            start_x = 0.0
            start_y = 0.0

        now = time.time()
        self._param_values["qdac1_OTR"] = start_x
        self._param_values["qdac1_SRP"] = start_y
        self._param_timestamps["qdac1_OTR"] = now
        self._param_timestamps["qdac1_SRP"] = now

        for axis in self.INDEPENDENT_PARAMETERS:
            if axis in self._axis_stats:
                self._validators[axis] = (
                    self._axis_stats[axis]["min"],
                    self._axis_stats[axis]["max"],
                )
            else:
                self._validators[axis] = (-1e6, 1e6)

    # -------------------------------------------------------------------------
    # Interpolation
    # -------------------------------------------------------------------------

    def _setup_interpolation(self) -> None:
        """Create interpolators for each dependent measurement channel."""
        self._interpolators.clear()
        self._nearest_interpolators.clear()
        self._point_cloud.clear()
        self._interpolation_mode_by_channel.clear()

        for channel in self.DEPENDENT_PARAMETERS:
            table = self._channel_tables.get(channel, pd.DataFrame())

            if table.empty:
                self._interpolation_mode_by_channel[channel] = "none"
                continue

            x = table["qdac1_OTR"].to_numpy(dtype=float)
            y = table["qdac1_SRP"].to_numpy(dtype=float)
            z = table[channel].to_numpy(dtype=float)

            finite_mask = np.isfinite(x) & np.isfinite(y) & np.isfinite(z)
            x = x[finite_mask]
            y = y[finite_mask]
            z = z[finite_mask]

            if z.size == 0:
                self._interpolation_mode_by_channel[channel] = "none"
                continue

            x_norm = self._normalize_axis("qdac1_OTR", x)
            y_norm = self._normalize_axis("qdac1_SRP", y)
            points = np.column_stack([x_norm, y_norm])

            self._point_cloud[channel] = {"points": points, "values": z}

            linear_created = False
            nearest_created = False

            if HAS_SCIPY and points.shape[0] >= 3 and self._points_not_collinear(points):
                try:
                    self._interpolators[channel] = LinearNDInterpolator(
                        points, z, fill_value=np.nan
                    )
                    linear_created = True
                except Exception:
                    linear_created = False

            if HAS_SCIPY and points.shape[0] >= 1:
                try:
                    self._nearest_interpolators[channel] = NearestNDInterpolator(points, z)
                    nearest_created = True
                except Exception:
                    nearest_created = False

            if linear_created and nearest_created:
                self._interpolation_mode_by_channel[channel] = "linear+nearest_fallback"
            elif linear_created:
                self._interpolation_mode_by_channel[channel] = "linear"
            elif nearest_created:
                self._interpolation_mode_by_channel[channel] = "nearest"
            else:
                self._interpolation_mode_by_channel[channel] = "manual_nearest"

    def _points_not_collinear(self, points: np.ndarray) -> bool:
        """
        Check whether a 2D point cloud spans a 2D area.

        LinearNDInterpolator requires at least a non-collinear set of points.
        """
        if points.ndim != 2 or points.shape[0] < 3 or points.shape[1] != 2:
            return False

        centered = points - np.mean(points, axis=0, keepdims=True)
        rank = np.linalg.matrix_rank(centered)
        return bool(rank >= 2)

    def _normalize_axis(self, axis: str, values: np.ndarray | float) -> np.ndarray:
        """Normalize one gate axis to [approximately] 0..1 using dataset min/range."""
        axis_min = self._axis_stats.get(axis, {}).get("min", 0.0)
        axis_range = self._axis_stats.get(axis, {}).get("range", 1.0)
        axis_range = axis_range if axis_range != 0 else 1.0
        return (np.asarray(values, dtype=float) - axis_min) / axis_range

    def _normalize_point(self, qdac1_OTR: float, qdac1_SRP: float) -> np.ndarray:
        """Normalize a 2D gate coordinate."""
        return np.array(
            [
                float(self._normalize_axis("qdac1_OTR", qdac1_OTR)),
                float(self._normalize_axis("qdac1_SRP", qdac1_SRP)),
            ],
            dtype=float,
        )

    @staticmethod
    def _to_scalar(value: Any) -> float:
        """Convert interpolator output to a Python float when possible."""
        if value is None:
            return float("nan")
        if isinstance(value, np.ndarray):
            if value.size == 0:
                return float("nan")
            return float(np.ravel(value)[0])
        try:
            return float(value)
        except Exception:
            return float("nan")

    def _manual_nearest_value(self, channel: str, point: np.ndarray) -> float:
        """Manual nearest-neighbor fallback without scipy."""
        cloud = self._point_cloud.get(channel)
        if cloud is None:
            return float("nan")

        points = cloud["points"]
        values = cloud["values"]

        if points.size == 0 or values.size == 0:
            return float("nan")

        distances_sq = np.sum((points - point[None, :]) ** 2, axis=1)
        idx = int(np.argmin(distances_sq))
        return float(values[idx])

    def _evaluate_channel(self, channel: str) -> float:
        """Evaluate a dependent channel at the current gate coordinates."""
        if self._data is None:
            return float("nan")

        point = self._normalize_point(
            self._param_values["qdac1_OTR"],
            self._param_values["qdac1_SRP"],
        )

        linear_interp = self._interpolators.get(channel)
        if linear_interp is not None:
            value = self._to_scalar(linear_interp(point))
            if np.isfinite(value):
                return value

        if self.allow_nearest_extrapolation:
            nearest_interp = self._nearest_interpolators.get(channel)
            if nearest_interp is not None:
                value = self._to_scalar(nearest_interp(point))
                if np.isfinite(value):
                    return value

        return self._manual_nearest_value(channel, point)

    # -------------------------------------------------------------------------
    # Parameter getters and setters
    # -------------------------------------------------------------------------

    def _get_independent_value(self, param_name: str) -> float:
        """Return the current setpoint of an independent parameter."""
        return float(self._param_values[param_name])

    def _set_independent_value(self, param_name: str, value: float) -> None:
        """
        Set an independent parameter value with optional sweep-rate checking.

        Rate limits are interpreted in units of parameter-unit per second.
        """
        value = float(value)
        current_time = time.time()

        max_rate = self._param_rates.get(param_name)
        if max_rate is not None:
            previous_value = float(self._param_values.get(param_name, value))
            previous_time = float(self._param_timestamps.get(param_name, current_time))
            dt = current_time - previous_time
            if dt > 0:
                actual_rate = abs(value - previous_value) / dt
                if actual_rate > float(max_rate):
                    raise ValueError(
                        f"Sweep rate limit exceeded for {param_name}: "
                        f"{actual_rate:.6g} > {float(max_rate):.6g} {self.parameters[param_name].unit}/s"
                    )

        self._param_values[param_name] = value
        self._param_timestamps[param_name] = current_time

    def _get_measurement(self, channel: str) -> float:
        """Get an interpolated measurement value for the requested channel."""
        return float(self._evaluate_channel(channel))

    def _get_nearest_id(self) -> int:
        """
        Return the nearest representative CSV id for the current gate coordinates.

        This is a nearest-point lookup, not a physical interpolation.
        """
        if self._id_table.empty:
            return -1

        point = self._normalize_point(
            self._param_values["qdac1_OTR"],
            self._param_values["qdac1_SRP"],
        )
        id_points = np.column_stack(
            [
                self._normalize_axis(
                    "qdac1_OTR", self._id_table["qdac1_OTR"].to_numpy(dtype=float)
                ),
                self._normalize_axis(
                    "qdac1_SRP", self._id_table["qdac1_SRP"].to_numpy(dtype=float)
                ),
            ]
        )
        distances_sq = np.sum((id_points - point[None, :]) ** 2, axis=1)
        idx = int(np.argmin(distances_sq))
        nearest_id = self._id_table.iloc[idx]["id"]

        if not np.isfinite(nearest_id):
            return -1
        return int(nearest_id)

    def _get_nearest_distance(self) -> float:
        """
        Return the normalized distance to the nearest measured gate point.

        Smaller values indicate that the current gate setting lies close to a
        measured coordinate in the underlying CSV.
        """
        if self._id_table.empty:
            return float("nan")

        point = self._normalize_point(
            self._param_values["qdac1_OTR"],
            self._param_values["qdac1_SRP"],
        )
        id_points = np.column_stack(
            [
                self._normalize_axis(
                    "qdac1_OTR", self._id_table["qdac1_OTR"].to_numpy(dtype=float)
                ),
                self._normalize_axis(
                    "qdac1_SRP", self._id_table["qdac1_SRP"].to_numpy(dtype=float)
                ),
            ]
        )
        distances_sq = np.sum((id_points - point[None, :]) ** 2, axis=1)
        return float(np.sqrt(np.min(distances_sq)))

    # -------------------------------------------------------------------------
    # Analysis helpers
    # -------------------------------------------------------------------------

    @staticmethod
    def _safe_corr(x: pd.Series | np.ndarray, y: pd.Series | np.ndarray) -> float:
        """Compute a finite Pearson correlation when enough variation exists."""
        x_arr = np.asarray(x, dtype=float)
        y_arr = np.asarray(y, dtype=float)

        mask = np.isfinite(x_arr) & np.isfinite(y_arr)
        x_arr = x_arr[mask]
        y_arr = y_arr[mask]

        if x_arr.size < 3 or y_arr.size < 3:
            return float("nan")
        if np.nanstd(x_arr) == 0 or np.nanstd(y_arr) == 0:
            return float("nan")

        return float(np.corrcoef(x_arr, y_arr)[0, 1])

    @staticmethod
    def _corr_phrase(r: float) -> str:
        """Convert a correlation coefficient into a qualitative phrase."""
        if not np.isfinite(r):
            return "undetermined"
        abs_r = abs(r)
        if abs_r < 0.15:
            strength = "very weak"
        elif abs_r < 0.35:
            strength = "weak"
        elif abs_r < 0.60:
            strength = "moderate"
        else:
            strength = "strong"
        direction = "positive" if r > 0 else "negative"
        return f"{strength} {direction}"

    @staticmethod
    def _format_corr(r: float) -> str:
        """Format a correlation coefficient for reporting."""
        return "n/a" if not np.isfinite(r) else f"{r:+.3f}"

    def _dominant_gate(self, r_otr: float, r_srp: float) -> Optional[str]:
        """Return the gate with the larger absolute correlation if clearly larger."""
        if not np.isfinite(r_otr) and not np.isfinite(r_srp):
            return None
        if np.isfinite(r_otr) and not np.isfinite(r_srp):
            return "qdac1_OTR"
        if np.isfinite(r_srp) and not np.isfinite(r_otr):
            return "qdac1_SRP"
        if abs(r_otr) > abs(r_srp) + 0.05:
            return "qdac1_OTR"
        if abs(r_srp) > abs(r_otr) + 0.05:
            return "qdac1_SRP"
        return None

    def _gate_coupling_score(self, gate: str, corr_map: Dict[str, Dict[str, float]]) -> float:
        """
        Combined heuristic score for how strongly a gate co-varies with transport-like outputs.
        """
        values = []
        for channel in ("lockin1_R", "CurrR"):
            r = corr_map.get(channel, {}).get(gate, float("nan"))
            if np.isfinite(r):
                values.append(abs(r))
        if not values:
            return float("nan")
        return float(np.mean(values))

    def _build_analysis_cache(self) -> None:
        """Generate qualitative summary strings and correlation details."""
        if self._data is None:
            self._analysis_cache = {
                "qualitative_correlations": "No CSV data is loaded, so no qualitative gate-response correlations can be assessed.",
                "data_quality_limitations": "No CSV data is loaded. Supply a valid CSV file to inspect data-quality limitations.",
                "coupling_modulation_hypotheses": "No CSV data is loaded, so no hypotheses about coupling modulation can be assessed.",
                "correlation_details": {},
                "matched_channel_correlations": {},
            }
            return

        corr_map: Dict[str, Dict[str, float]] = {}
        corr_details_serializable: Dict[str, Dict[str, Any]] = {}

        for channel in self.DEPENDENT_PARAMETERS:
            table = self._channel_tables.get(channel, pd.DataFrame())
            if table.empty or len(table) < 3:
                r_otr = float("nan")
                r_srp = float("nan")
            else:
                r_otr = self._safe_corr(table["qdac1_OTR"], table[channel])
                r_srp = self._safe_corr(table["qdac1_SRP"], table[channel])

            corr_map[channel] = {
                "qdac1_OTR": r_otr,
                "qdac1_SRP": r_srp,
            }
            corr_details_serializable[channel] = {
                "qdac1_OTR": None if not np.isfinite(r_otr) else float(r_otr),
                "qdac1_SRP": None if not np.isfinite(r_srp) else float(r_srp),
                "n_unique_points": int(len(table)),
            }

        # Matched channel correlations at common gate coordinates.
        matched_details_serializable: Dict[str, Dict[str, Any]] = {}

        r_vs_c_df = pd.merge(
            self._channel_tables.get("lockin1_R", pd.DataFrame()),
            self._channel_tables.get("CurrR", pd.DataFrame()),
            on=["qdac1_OTR", "qdac1_SRP"],
            how="inner",
            suffixes=("_R", "_C"),
        )
        xr_df = pd.merge(
            self._channel_tables.get("lockin1_X", pd.DataFrame()),
            self._channel_tables.get("lockin1_R", pd.DataFrame()),
            on=["qdac1_OTR", "qdac1_SRP"],
            how="inner",
            suffixes=("_X", "_R"),
        )

        r_lockinR_currR = (
            self._safe_corr(r_vs_c_df["lockin1_R"], r_vs_c_df["CurrR"])
            if {"lockin1_R", "CurrR"}.issubset(r_vs_c_df.columns)
            else float("nan")
        )
        r_lockinX_lockinR = (
            self._safe_corr(xr_df["lockin1_X"], xr_df["lockin1_R"])
            if {"lockin1_X", "lockin1_R"}.issubset(xr_df.columns)
            else float("nan")
        )

        matched_details_serializable["lockin1_R_vs_CurrR"] = {
            "r": None if not np.isfinite(r_lockinR_currR) else float(r_lockinR_currR),
            "n_matched_points": int(len(r_vs_c_df)),
        }
        matched_details_serializable["lockin1_X_vs_lockin1_R"] = {
            "r": None if not np.isfinite(r_lockinX_lockinR) else float(r_lockinX_lockinR),
            "n_matched_points": int(len(xr_df)),
        }

        # Qualitative correlations summary.
        qualitative_parts = [
            "Using only the provided columns (qdac1_OTR, qdac1_SRP, lockin1_X, lockin1_R, CurrR) "
            "and after averaging repeated gate coordinates per channel:"
        ]

        for channel in self.DEPENDENT_PARAMETERS:
            table = self._channel_tables.get(channel, pd.DataFrame())
            r_otr = corr_map[channel]["qdac1_OTR"]
            r_srp = corr_map[channel]["qdac1_SRP"]

            if table.empty:
                qualitative_parts.append(
                    f"{channel} has no valid finite points, so no gate-response trend can be stated."
                )
                continue

            if len(table) < 3 or (not np.isfinite(r_otr) and not np.isfinite(r_srp)):
                qualitative_parts.append(
                    f"{channel} has only {len(table)} unique gate points or insufficient variation for a reliable global monotonic trend summary."
                )
                continue

            dominant = self._dominant_gate(r_otr, r_srp)
            sentence = (
                f"{channel} shows {self._corr_phrase(r_otr)} correlation with qdac1_OTR "
                f"(r={self._format_corr(r_otr)}) and {self._corr_phrase(r_srp)} correlation "
                f"with qdac1_SRP (r={self._format_corr(r_srp)})."
            )
            if dominant is not None:
                sentence += f" The larger global correlation magnitude is with {dominant}."
            sentence += (
                " This is only a coarse global summary and may hide non-monotonic resonances, "
                "sharp spectroscopic features, or sign changes within subregions of gate space."
            )
            qualitative_parts.append(sentence)

        if np.isfinite(r_lockinR_currR):
            qualitative_parts.append(
                f"At matched gate coordinates, lockin1_R and CurrR are {self._corr_phrase(r_lockinR_currR)} "
                f"(r={self._format_corr(r_lockinR_currR)}), suggesting some shared transport-related variation."
            )
        else:
            qualitative_parts.append(
                "At matched gate coordinates, the correlation between lockin1_R and CurrR is not robustly determinable."
            )

        if np.isfinite(r_lockinX_lockinR):
            qualitative_parts.append(
                f"At matched gate coordinates, lockin1_X and lockin1_R are {self._corr_phrase(r_lockinX_lockinR)} "
                f"(r={self._format_corr(r_lockinX_lockinR)}), but this does not by itself distinguish amplitude changes from lock-in phase effects."
            )
        else:
            qualitative_parts.append(
                "The matched-point relationship between lockin1_X and lockin1_R is not robustly determinable from the export."
            )

        qualitative_text = " ".join(qualitative_parts)

        # Data-quality limitations summary.
        missing_text = ", ".join(
            f"{col}={self._missing_fractions.get(col, float('nan')):.1%}"
            for col in ("lockin1_X", "lockin1_R", "CurrR")
        )
        quality_parts = [
            f"The raw export contains {len(self._data)} rows and {self._unique_coordinate_rows} unique finite "
            f"(qdac1_OTR, qdac1_SRP) coordinates."
        ]
        if self._duplicate_coordinate_rows > 0:
            quality_parts.append(
                f"There are {self._duplicate_coordinate_rows} repeated coordinate rows, consistent with a derived export "
                "where different channels are populated on separate rows and then consolidated here by per-channel averaging."
            )
        quality_parts.append(
            f"Raw missing fractions for the primary response channels are {missing_text}; this sparsity limits any analysis "
            "that assumes all channels were recorded simultaneously within the same row."
        )
        quality_parts.append(
            "The CSV lacks an explicit bias-voltage axis, timestamps, scan ordering, lock-in excitation settings, amplifier gains, "
            "and confirmed calibration metadata."
        )
        quality_parts.append(
            "The mapping of qdac1_OTR and qdac1_SRP onto specific physical electrodes is inferred from naming only, "
            "so assigning barrier/plunger roles is tentative."
        )
        quality_parts.append(
            "Because the file appears to be a post-processed or derived export rather than a raw instrument log, "
            "undocumented smoothing, baseline subtraction, scaling, or channel transformations cannot be excluded."
        )
        quality_parts.append(
            "Accordingly, absolute values should be treated as provisional, and interpolation is appropriate for virtual-device navigation "
            "but not for claiming calibrated quantitative spectroscopy."
        )
        quality_text = " ".join(quality_parts)

        # Coupling-modulation hypotheses with explicit caveats.
        gate_scores = {
            gate: self._gate_coupling_score(gate, corr_map)
            for gate in self.INDEPENDENT_PARAMETERS
        }

        best_gate = None
        if np.isfinite(gate_scores["qdac1_OTR"]) and np.isfinite(gate_scores["qdac1_SRP"]):
            if gate_scores["qdac1_OTR"] > gate_scores["qdac1_SRP"] + 0.05:
                best_gate = "qdac1_OTR"
            elif gate_scores["qdac1_SRP"] > gate_scores["qdac1_OTR"] + 0.05:
                best_gate = "qdac1_SRP"
        elif np.isfinite(gate_scores["qdac1_OTR"]):
            best_gate = "qdac1_OTR"
        elif np.isfinite(gate_scores["qdac1_SRP"]):
            best_gate = "qdac1_SRP"

        hypothesis_parts = [
            "Plausible coupling-modulation hypotheses, using only gate/readout co-variation in this CSV:"
        ]

        if np.isfinite(r_lockinR_currR) and abs(r_lockinR_currR) >= 0.35:
            hypothesis_parts.append(
                "Because lockin1_R and CurrR co-vary at matched gate points, a shared transmission or coupling-related contribution is plausible."
            )
        else:
            hypothesis_parts.append(
                "The available channels do not provide a strong matched-point cross-check for a simple single-parameter coupling picture."
            )

        for gate in self.INDEPENDENT_PARAMETERS:
            r_r = corr_map.get("lockin1_R", {}).get(gate, float("nan"))
            r_c = corr_map.get("CurrR", {}).get(gate, float("nan"))
            r_x = corr_map.get("lockin1_X", {}).get(gate, float("nan"))

            same_sign_transport = (
                np.isfinite(r_r)
                and np.isfinite(r_c)
                and abs(r_r) >= 0.2
                and abs(r_c) >= 0.2
                and np.sign(r_r) == np.sign(r_c)
            )

            opposite_transport = (
                np.isfinite(r_r)
                and np.isfinite(r_c)
                and abs(r_r) >= 0.2
                and abs(r_c) >= 0.2
                and np.sign(r_r) != np.sign(r_c)
            )

            if same_sign_transport:
                trend_word = "increase together" if (r_r + r_c) / 2 > 0 else "decrease together"
                hypothesis_parts.append(
                    f"{gate} is a plausible coupling-modulation axis because lockin1_R and CurrR tend to {trend_word} as {gate} is swept."
                )
            elif opposite_transport:
                hypothesis_parts.append(
                    f"{gate} clearly affects the response, but opposite signs between lockin1_R and CurrR argue against a clean interpretation as a pure coupling knob; level motion, occupancy changes, or competing effects are equally plausible."
                )
            elif np.isfinite(r_r) and abs(r_r) >= 0.2:
                hypothesis_parts.append(
                    f"{gate} plausibly influences conductance-related response through lockin1_R, but CurrR does not provide equally clear confirmation, so the evidence for coupling modulation is only partial."
                )
            elif np.isfinite(r_x) and abs(r_x) >= 0.35:
                hypothesis_parts.append(
                    f"{gate} strongly modulates lockin1_X, which is consistent with changing transport conditions, but could also arise from lock-in phase rotation or sign-changing resonant structure rather than coupling alone."
                )
            else:
                hypothesis_parts.append(
                    f"{gate} shows only weak global evidence for isolated coupling modulation in this export."
                )

        if best_gate is not None and np.isfinite(gate_scores[best_gate]) and gate_scores[best_gate] >= 0.25:
            hypothesis_parts.append(
                f"Among the two available controls, {best_gate} has the larger combined global correlation magnitude with lockin1_R and CurrR, so it is the more plausible candidate for a barrier-like or coupling-tuning gate."
            )

        hypothesis_parts.append(
            "Explicit caveat: these are only plausible hypotheses, not established device physics. "
            "Without a bias axis, verified gate identities, calibrated conductance/current conversion, and the original instrument metadata, "
            "the same trends could also reflect plunger-like level shifts, charge rearrangements, lever-arm differences, phase changes in the lock-in, "
            "or undocumented post-processing."
        )
        hypothesis_text = " ".join(hypothesis_parts)

        self._analysis_cache = {
            "qualitative_correlations": qualitative_text,
            "data_quality_limitations": quality_text,
            "coupling_modulation_hypotheses": hypothesis_text,
            "correlation_details": corr_details_serializable,
            "matched_channel_correlations": matched_details_serializable,
        }

    def _get_analysis_text(self, key: str) -> str:
        """Return one cached qualitative-analysis text block."""
        return str(self._analysis_cache.get(key, ""))

    def analyze_dataset(self) -> Dict[str, Any]:
        """
        Return a structured analysis summary.

        This method is useful when the textual summary parameters are not enough
        and a programmatic representation of the correlation details is desired.
        """
        return {
            "contribution_id": self.CONTRIBUTION_ID,
            "data_file_requested": self.data_file_requested,
            "data_file_resolved": str(self.data_file),
            "has_data": self._data is not None,
            "qualitative_correlations": self._analysis_cache.get("qualitative_correlations", ""),
            "data_quality_limitations": self._analysis_cache.get("data_quality_limitations", ""),
            "coupling_modulation_hypotheses": self._analysis_cache.get(
                "coupling_modulation_hypotheses", ""
            ),
            "correlation_details": dict(self._analysis_cache.get("correlation_details", {})),
            "matched_channel_correlations": dict(
                self._analysis_cache.get("matched_channel_correlations", {})
            ),
            "missing_fractions": dict(self._missing_fractions),
            "channel_point_counts": {
                channel: int(len(self._channel_tables.get(channel, pd.DataFrame())))
                for channel in self.DEPENDENT_PARAMETERS
            },
            "interpolation_mode_by_channel": dict(self._interpolation_mode_by_channel),
        }

    # -------------------------------------------------------------------------
    # QCoDeS parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters for controls, measurements, and summaries."""
        self.add_parameter(
            "qdac1_OTR",
            label="QDAC1 OTR gate voltage",
            unit="V",
            get_cmd=lambda name="qdac1_OTR": self._get_independent_value(name),
            set_cmd=lambda value, name="qdac1_OTR": self._set_independent_value(name, value),
            vals=Numbers(*self._validators["qdac1_OTR"]),
            docstring=(
                "QDAC output voltage setpoint on channel OTR. Treated as an inferred "
                "gate-voltage control axis derived from the CSV export."
            ),
        )

        self.add_parameter(
            "qdac1_SRP",
            label="QDAC1 SRP gate voltage",
            unit="V",
            get_cmd=lambda name="qdac1_SRP": self._get_independent_value(name),
            set_cmd=lambda value, name="qdac1_SRP": self._set_independent_value(name, value),
            vals=Numbers(*self._validators["qdac1_SRP"]),
            docstring=(
                "QDAC output voltage setpoint on channel SRP. Treated as an inferred "
                "gate-voltage control axis derived from the CSV export."
            ),
        )

        self.add_parameter(
            "lockin1_X",
            label="Lock-in X response",
            unit="V",
            get_cmd=lambda name="lockin1_X": self._get_measurement(name),
            docstring=(
                "Interpolated lock-in in-phase response from the CSV data. "
                "Units are treated as volts by convention, but calibration is not verified."
            ),
        )

        self.add_parameter(
            "lockin1_R",
            label="Lock-in R magnitude",
            unit="V",
            get_cmd=lambda name="lockin1_R": self._get_measurement(name),
            docstring=(
                "Interpolated lock-in magnitude response from the CSV data. "
                "Units are treated as volts by convention, but calibration is not verified."
            ),
        )

        self.add_parameter(
            "CurrR",
            label="Current-related readout",
            unit="A",
            get_cmd=lambda name="CurrR": self._get_measurement(name),
            docstring=(
                "Interpolated current-related readout from the CSV data. "
                "Units are treated as amperes by convention, but calibration is not verified."
            ),
        )

        self.add_parameter(
            "id",
            label="Nearest row id",
            unit="1",
            get_cmd=self._get_nearest_id,
            docstring=(
                "Nearest representative CSV row identifier for the current gate "
                "coordinates. This is a nearest-point lookup, not a physical interpolation."
            ),
        )

        self.add_parameter(
            "nearest_distance",
            label="Distance to nearest measured gate point",
            unit="1",
            get_cmd=self._get_nearest_distance,
            docstring=(
                "Normalized distance from the current gate coordinate to the nearest "
                "measured point in the underlying CSV."
            ),
        )

        self.add_parameter(
            "qualitative_correlations",
            label="Qualitative gate-response correlations",
            get_cmd=lambda key="qualitative_correlations": self._get_analysis_text(key),
            docstring=(
                "Text summary of qualitative correlations between the gate axes and "
                "the measured channels, derived only from the provided CSV columns."
            ),
        )

        self.add_parameter(
            "data_quality_limitations",
            label="Data-quality limitations",
            get_cmd=lambda key="data_quality_limitations": self._get_analysis_text(key),
            docstring=(
                "Text summary of important data-quality and metadata limitations in "
                "the CSV export."
            ),
        )

        self.add_parameter(
            "coupling_modulation_hypotheses",
            label="Coupling-modulation hypotheses",
            get_cmd=lambda key="coupling_modulation_hypotheses": self._get_analysis_text(key),
            docstring=(
                "Text summary of plausible coupling-modulation hypotheses with explicit "
                "caveats, based only on the provided columns."
            ),
        )

    # -------------------------------------------------------------------------
    # Standard QCoDeS methods
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification metadata."""
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_9BJXV4K4E",
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list[str]] = None,
    ) -> Dict[str, Any]:
        """Return a snapshot including dataset/interpolation metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["contribution_id"] = self.CONTRIBUTION_ID
        snap["data_file_requested"] = self.data_file_requested
        snap["data_file_resolved"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        snap["allow_nearest_extrapolation"] = self.allow_nearest_extrapolation
        snap["interpolation_mode_by_channel"] = dict(self._interpolation_mode_by_channel)
        snap["gate_validators"] = {
            key: {"min": float(val[0]), "max": float(val[1])}
            for key, val in self._validators.items()
        }

        if self._data is not None:
            snap["data_shape"] = [int(self._data.shape[0]), int(self._data.shape[1])]
            snap["raw_coordinate_rows"] = int(self._raw_coordinate_rows)
            snap["unique_coordinate_rows"] = int(self._unique_coordinate_rows)
            snap["duplicate_coordinate_rows"] = int(self._duplicate_coordinate_rows)
            snap["missing_fractions"] = dict(self._missing_fractions)
            snap["channel_point_counts"] = {
                channel: int(len(self._channel_tables.get(channel, pd.DataFrame())))
                for channel in self.DEPENDENT_PARAMETERS
            }

        snap["analysis"] = {
            "qualitative_correlations": self._analysis_cache.get(
                "qualitative_correlations", ""
            ),
            "data_quality_limitations": self._analysis_cache.get(
                "data_quality_limitations", ""
            ),
            "coupling_modulation_hypotheses": self._analysis_cache.get(
                "coupling_modulation_hypotheses", ""
            ),
            "correlation_details": self._analysis_cache.get("correlation_details", {}),
            "matched_channel_correlations": self._analysis_cache.get(
                "matched_channel_correlations", {}
            ),
        }
        return snap


__all__ = ["Device_QDB_9BJXV4K4E"]
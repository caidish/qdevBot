"""
Virtual QCoDeS instrument for hot-spot gap versus temperature data.

Contribution ID:
QDB-M9YLYEVUV

This instrument represents a derived summary observable:
the hot-spot gap `HS_gap` as a function of sample temperature `temp`.
"""

from __future__ import annotations

import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, Optional, Tuple, Union

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    try:
        from qcodes.instrument import Instrument as DummyBase
    except Exception:
        try:
            from qcodes.instrument.base import Instrument as DummyBase
        except Exception as exc:
            raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from qcodes.validators import Numbers
except Exception as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


class Device_QDB_M9YLYEVUV(DummyBase):
    """
    Virtual instrument for temperature-dependent hot-spot gap data.

    The instrument loads a CSV table containing:
    - `temp`   : sample temperature in K
    - `HS_gap` : extracted hot-spot gap in eV

    The primary controllable parameter is `temp`.
    The primary measured parameter is `HS_gap`, obtained from linear interpolation
    of the loaded dataset. If the CSV file is unavailable, the instrument falls
    back to a smooth simulation model that mimics a gap decreasing with
    temperature and closing near a transition scale.

    Additional readout parameters expose useful derived quantities:
    - `hs_gap_meV`
    - `normalized_gap`
    - `gap_finite`
    - `gap_slope`
    - `low_temp_reference_gap`
    - `high_temp_endpoint_gap`
    - `transition_temperature`
    - `transition_width`
    - `gap_persists_across_range`
    """

    CONTRIBUTION_ID = "QDB-M9YLYEVUV"
    DEFAULT_DATA_FILE = r".data\QDB-M9YLYEVUV_Sheet1.csv"
    MODEL = "Device_QDB_M9YLYEVUV"

    def __init__(
        self,
        name: str,
        data_file: Optional[Union[str, Path]] = None,
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional override for the CSV file path.
            **kwargs: Additional keyword arguments passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Raw and processed data containers.
        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None
        self._has_real_data: bool = False

        # Analysis axes used for interpolation and derived quantities.
        self._analysis_temp_axis = np.array([], dtype=float)
        self._analysis_gap_axis = np.array([], dtype=float)
        self._analysis_slope_axis = np.array([], dtype=float)

        # Temperature/gap ranges.
        self._temp_min: float = 7.0
        self._temp_max: float = 35.0
        self._gap_min: float = 0.0
        self._gap_max: float = 0.0102431

        # Instrument state.
        self._temp_value: float = 7.0
        self._temp_rate_limit: float = 0.0  # K/s; 0 disables rate limiting.
        self._last_temp_change_time: float = time.time()

        # Derived-analysis settings and results.
        self._gap_threshold: float = 5e-4  # eV
        self._low_temp_reference_gap: float = np.nan
        self._high_temp_endpoint_gap: float = np.nan
        self._transition_temperature_estimate: float = np.nan
        self._transition_width_estimate: float = np.nan
        self._gap_persists_across_range: float = np.nan
        self._t90: float = np.nan
        self._t10: float = np.nan

        self._load_data()
        self._prepare_analysis_axes()
        self._analyze_gap_trace()

        # Initialize the active temperature to the lowest available temperature.
        self._temp_value = float(self._temp_min)
        self._last_temp_change_time = time.time()

        self._setup_parameters()

    @staticmethod
    def _resolve_data_file(data_file: Union[str, Path]) -> Path:
        """
        Resolve a data-file path while handling Windows-style absolute paths.

        Args:
            data_file: User-supplied path or default path.

        Returns:
            Resolved Path object.
        """
        raw = str(data_file)

        # Preserve Windows-style absolute paths even on non-Windows hosts.
        if re.match(r"^[A-Za-z]:[\\/]", raw):
            return Path(raw)

        path = Path(raw).expanduser()
        if path.is_absolute():
            return path

        candidates = [Path.cwd() / path, Path(__file__).resolve().parent / path]
        for candidate in candidates:
            if candidate.exists():
                return candidate.resolve()

        return candidates[0].resolve()

    @staticmethod
    def _clean_column_name(column: str) -> str:
        """
        Map likely CSV column name variants to canonical names.

        Args:
            column: Original CSV column name.

        Returns:
            Canonicalized column name.
        """
        cleaned = re.sub(r"[\s\./\-]+", "_", str(column).strip().lower()).strip("_")
        aliases = {
            "temp": "temp",
            "temperature": "temp",
            "temp_k": "temp",
            "t": "temp",
            "hs_gap": "HS_gap",
            "hsgap": "HS_gap",
            "hot_spot_gap": "HS_gap",
            "hotspot_gap": "HS_gap",
        }
        return aliases.get(cleaned, str(column).strip())

    def _load_data(self) -> None:
        """Load and preprocess the CSV data."""
        try:
            raw = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Falling back to simulation mode.",
                RuntimeWarning,
                stacklevel=2,
            )
            self._raw_data = None
            self._data = None
            self._has_real_data = False
            return
        except Exception as exc:
            warnings.warn(
                f"Could not load data file {self.data_file}: {exc}. "
                "Falling back to simulation mode.",
                RuntimeWarning,
                stacklevel=2,
            )
            self._raw_data = None
            self._data = None
            self._has_real_data = False
            return

        self._raw_data = raw.copy()

        # Canonicalize columns such as "temp." -> "temp".
        renamed = {col: self._clean_column_name(col) for col in raw.columns}
        data = raw.rename(columns=renamed)

        required = {"temp", "HS_gap"}
        if not required.issubset(set(data.columns)):
            warnings.warn(
                f"CSV file {self.data_file} does not contain the required "
                f"columns {sorted(required)}. Found columns: {list(raw.columns)}. "
                "Falling back to simulation mode.",
                RuntimeWarning,
                stacklevel=2,
            )
            self._data = None
            self._has_real_data = False
            return

        data = data[["temp", "HS_gap"]].copy()
        data["temp"] = pd.to_numeric(data["temp"], errors="coerce")
        data["HS_gap"] = pd.to_numeric(data["HS_gap"], errors="coerce")
        data = data.replace([np.inf, -np.inf], np.nan).dropna()

        if data.empty:
            warnings.warn(
                f"CSV file {self.data_file} contains no finite temp/HS_gap data. "
                "Falling back to simulation mode.",
                RuntimeWarning,
                stacklevel=2,
            )
            self._data = None
            self._has_real_data = False
            return

        # Average duplicate temperature points and sort by temperature.
        data = (
            data.groupby("temp", as_index=False)["HS_gap"]
            .mean()
            .sort_values("temp")
            .reset_index(drop=True)
        )

        self._data = data
        self._has_real_data = True

    def _build_simulation_axes(self) -> Tuple[np.ndarray, np.ndarray]:
        """
        Build a smooth fallback gap-versus-temperature trace.

        Returns:
            Tuple of (temperature_axis, gap_axis).
        """
        temps = np.linspace(7.0, 35.0, 400, dtype=float)
        gaps = self._simulate_gap_model(temps)
        return temps, gaps

    @staticmethod
    def _simulate_gap_model(temp_k: Union[float, np.ndarray]) -> np.ndarray:
        """
        Smooth fallback model for gap closing with warming.

        The model is not intended to replace the real dataset; it is only used
        when the CSV file cannot be loaded.

        Args:
            temp_k: Temperature in K.

        Returns:
            Gap in eV as a NumPy array.
        """
        t = np.asarray(temp_k, dtype=float)
        gap0 = 0.0102431  # eV, anchored to the first sample row.
        tc = 25.0  # K, approximate transition scale from the prompt.
        inside = np.clip(1.0 - (t / tc) ** 2, 0.0, None)
        gap = gap0 * np.sqrt(inside)
        gap = np.where(t >= tc, 0.0, gap)
        return gap.astype(float)

    def _prepare_analysis_axes(self) -> None:
        """
        Prepare the interpolation axes from real data or fallback simulation.
        """
        if self._has_real_data and self._data is not None and not self._data.empty:
            temps = self._data["temp"].to_numpy(dtype=float)
            gaps = self._data["HS_gap"].to_numpy(dtype=float)
        else:
            temps, gaps = self._build_simulation_axes()

        mask = np.isfinite(temps) & np.isfinite(gaps)
        temps = np.asarray(temps[mask], dtype=float)
        gaps = np.asarray(gaps[mask], dtype=float)

        if temps.size == 0:
            temps, gaps = self._build_simulation_axes()

        order = np.argsort(temps)
        temps = temps[order]
        gaps = gaps[order]

        # Guard against residual duplicates.
        if temps.size > 1:
            dedup = pd.DataFrame({"temp": temps, "gap": gaps})
            dedup = dedup.groupby("temp", as_index=False)["gap"].mean()
            temps = dedup["temp"].to_numpy(dtype=float)
            gaps = dedup["gap"].to_numpy(dtype=float)

        self._analysis_temp_axis = temps
        self._analysis_gap_axis = gaps

        if temps.size > 1:
            self._analysis_slope_axis = np.gradient(gaps, temps)
        else:
            self._analysis_slope_axis = np.array([np.nan], dtype=float)

        self._temp_min = float(np.nanmin(self._analysis_temp_axis))
        self._temp_max = float(np.nanmax(self._analysis_temp_axis))
        self._gap_min = float(np.nanmin(self._analysis_gap_axis))
        self._gap_max = float(np.nanmax(self._analysis_gap_axis))

    def _analyze_gap_trace(self) -> None:
        """Analyze the gap trace and extract summary quantities."""
        temps = self._analysis_temp_axis
        gaps = self._analysis_gap_axis

        if temps.size == 0 or gaps.size == 0:
            self._low_temp_reference_gap = np.nan
            self._high_temp_endpoint_gap = np.nan
            self._transition_temperature_estimate = np.nan
            self._transition_width_estimate = np.nan
            self._gap_persists_across_range = np.nan
            return

        edge_points = max(1, min(3, len(gaps)))
        self._low_temp_reference_gap = float(np.nanmean(gaps[:edge_points]))
        self._high_temp_endpoint_gap = float(gaps[-1])

        # Default finite-gap threshold: 5% of the low-temperature gap, but not below 0.1 meV.
        self._gap_threshold = float(max(1e-4, 0.05 * self._low_temp_reference_gap))
        self._update_threshold_dependent_analysis()

    def _update_threshold_dependent_analysis(self) -> None:
        """Recompute quantities that depend on the finite-gap threshold."""
        if not np.isfinite(self._low_temp_reference_gap) or self._low_temp_reference_gap <= 0:
            self._t90 = np.nan
            self._t10 = np.nan
            self._transition_temperature_estimate = np.nan
            self._transition_width_estimate = np.nan
            self._gap_persists_across_range = np.nan
            return

        self._t90 = self._first_crossing_temperature(0.9 * self._low_temp_reference_gap)
        self._t10 = self._first_crossing_temperature(0.1 * self._low_temp_reference_gap)

        if np.isfinite(self._t90) and np.isfinite(self._t10) and self._t10 >= self._t90:
            self._transition_width_estimate = float(self._t10 - self._t90)
        else:
            self._transition_width_estimate = np.nan

        self._transition_temperature_estimate = self._first_crossing_temperature(
            self._gap_threshold
        )

        if np.isfinite(self._high_temp_endpoint_gap):
            self._gap_persists_across_range = float(
                self._high_temp_endpoint_gap > self._gap_threshold
            )
        else:
            self._gap_persists_across_range = np.nan

    def _first_crossing_temperature(self, target_gap: float) -> float:
        """
        Find the first temperature where the gap crosses a target value on warming.

        Args:
            target_gap: Target gap value in eV.

        Returns:
            Crossing temperature in K, or NaN if no crossing is observed.
        """
        temps = self._analysis_temp_axis
        gaps = self._analysis_gap_axis

        mask = np.isfinite(temps) & np.isfinite(gaps)
        temps = temps[mask]
        gaps = gaps[mask]

        if temps.size == 0 or not np.isfinite(target_gap):
            return float("nan")

        if gaps[0] <= target_gap:
            return float(temps[0])

        for idx in range(len(temps) - 1):
            t1 = float(temps[idx])
            t2 = float(temps[idx + 1])
            g1 = float(gaps[idx])
            g2 = float(gaps[idx + 1])

            if g1 == target_gap:
                return t1

            crossed = ((g1 - target_gap) * (g2 - target_gap) < 0.0) or (g2 == target_gap)
            if crossed:
                if g2 == g1:
                    return t2
                frac = (target_gap - g1) / (g2 - g1)
                return float(t1 + frac * (t2 - t1))

        return float("nan")

    def _evaluate_from_axis(self, temp_k: float, values: np.ndarray) -> float:
        """
        Evaluate a quantity defined on the analysis temperature axis.

        Args:
            temp_k: Query temperature in K.
            values: Values defined on the same axis as `_analysis_temp_axis`.

        Returns:
            Interpolated value or NaN if outside the supported range.
        """
        temps = self._analysis_temp_axis
        vals = np.asarray(values, dtype=float)

        mask = np.isfinite(temps) & np.isfinite(vals)
        temps = temps[mask]
        vals = vals[mask]

        if temps.size == 0:
            return float("nan")

        if temps.size == 1:
            return float(vals[0]) if np.isclose(temp_k, temps[0]) else float("nan")

        eps = 1e-12 * max(1.0, abs(temp_k), abs(float(temps[0])), abs(float(temps[-1])))
        if temp_k < float(temps[0]) - eps or temp_k > float(temps[-1]) + eps:
            return float("nan")

        clipped_temp = min(max(float(temp_k), float(temps[0])), float(temps[-1]))
        return float(np.interp(clipped_temp, temps, vals))

    def gap_at(self, temp_k: float) -> float:
        """
        Evaluate the hot-spot gap at an arbitrary temperature within range.

        Args:
            temp_k: Temperature in K.

        Returns:
            Interpolated hot-spot gap in eV.
        """
        return self._evaluate_from_axis(temp_k, self._analysis_gap_axis)

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        temp_validator = Numbers(float(self._temp_min), float(self._temp_max))
        threshold_max = float(max(1.0, 10.0 * max(self._gap_max, self._gap_threshold, 1e-6)))

        # Independent controls/settings.
        self.add_parameter(
            "temp",
            label="Temperature",
            unit="K",
            get_cmd=self._get_temp,
            set_cmd=self._set_temp,
            vals=temp_validator,
        )

        self.add_parameter(
            "temp_rate_limit",
            label="Temperature sweep-rate limit",
            unit="K/s",
            get_cmd=self._get_temp_rate_limit,
            set_cmd=self._set_temp_rate_limit,
            vals=Numbers(0.0, 1e6),
        )

        self.add_parameter(
            "gap_threshold",
            label="Finite-gap threshold",
            unit="eV",
            get_cmd=self._get_gap_threshold,
            set_cmd=self._set_gap_threshold,
            vals=Numbers(0.0, threshold_max),
        )

        # Primary measured quantity from the CSV.
        self.add_parameter(
            "HS_gap",
            label="Hot-spot gap",
            unit="eV",
            get_cmd=self._get_hs_gap,
        )

        # Useful derived quantities.
        self.add_parameter(
            "hs_gap_meV",
            label="Hot-spot gap",
            unit="meV",
            get_cmd=self._get_hs_gap_mev,
        )

        self.add_parameter(
            "normalized_gap",
            label="Normalized hot-spot gap",
            unit="",
            get_cmd=self._get_normalized_gap,
        )

        self.add_parameter(
            "gap_finite",
            label="Finite-gap flag",
            unit="",
            get_cmd=self._get_gap_finite,
        )

        self.add_parameter(
            "gap_slope",
            label="d(HS_gap)/dT",
            unit="eV/K",
            get_cmd=self._get_gap_slope,
        )

        self.add_parameter(
            "low_temp_reference_gap",
            label="Low-temperature reference gap",
            unit="eV",
            get_cmd=self._get_low_temp_reference_gap,
        )

        self.add_parameter(
            "high_temp_endpoint_gap",
            label="Highest-temperature endpoint gap",
            unit="eV",
            get_cmd=self._get_high_temp_endpoint_gap,
        )

        self.add_parameter(
            "transition_temperature",
            label="Estimated gap-closure temperature",
            unit="K",
            get_cmd=self._get_transition_temperature,
        )

        self.add_parameter(
            "transition_width",
            label="Estimated 90%-10% gap-transition width",
            unit="K",
            get_cmd=self._get_transition_width,
        )

        self.add_parameter(
            "gap_persists_across_range",
            label="Gap finite across measured range",
            unit="",
            get_cmd=self._get_gap_persists_across_range,
        )

    # ---------------------------------------------------------------------
    # Parameter getters/setters
    # ---------------------------------------------------------------------

    def _get_temp(self) -> float:
        """Get the current temperature setpoint."""
        return float(self._temp_value)

    def _set_temp(self, value: float) -> None:
        """
        Set the current temperature setpoint.

        If a nonzero temperature rate limit is configured, large rapid changes
        raise ValueError.
        """
        value = float(value)
        now = time.time()

        if self._temp_rate_limit > 0.0:
            dt = now - self._last_temp_change_time
            if dt > 0.0:
                rate = abs(value - self._temp_value) / dt
                if rate > self._temp_rate_limit:
                    raise ValueError(
                        f"Requested temperature change exceeds the configured sweep-rate limit: "
                        f"{rate:.6g} K/s > {self._temp_rate_limit:.6g} K/s"
                    )

        self._temp_value = value
        self._last_temp_change_time = now

    def _get_temp_rate_limit(self) -> float:
        """Get the configured temperature sweep-rate limit in K/s."""
        return float(self._temp_rate_limit)

    def _set_temp_rate_limit(self, value: float) -> None:
        """Set the temperature sweep-rate limit in K/s. Zero disables the limit."""
        self._temp_rate_limit = float(value)

    def _get_gap_threshold(self) -> float:
        """Get the finite-gap threshold in eV."""
        return float(self._gap_threshold)

    def _set_gap_threshold(self, value: float) -> None:
        """Set the finite-gap threshold in eV and refresh derived analysis."""
        self._gap_threshold = float(value)
        self._update_threshold_dependent_analysis()

    def _get_hs_gap(self) -> float:
        """Get the interpolated hot-spot gap in eV at the current temperature."""
        return self.gap_at(self._temp_value)

    def _get_hs_gap_mev(self) -> float:
        """Get the interpolated hot-spot gap in meV at the current temperature."""
        gap_ev = self._get_hs_gap()
        return float(gap_ev * 1e3) if np.isfinite(gap_ev) else float("nan")

    def _get_normalized_gap(self) -> float:
        """Get the gap normalized to the low-temperature reference gap."""
        gap_ev = self._get_hs_gap()
        if (
            not np.isfinite(gap_ev)
            or not np.isfinite(self._low_temp_reference_gap)
            or self._low_temp_reference_gap <= 0.0
        ):
            return float("nan")
        return float(gap_ev / self._low_temp_reference_gap)

    def _get_gap_finite(self) -> float:
        """
        Return 1.0 if the current interpolated gap exceeds the configured threshold,
        else 0.0.
        """
        gap_ev = self._get_hs_gap()
        if not np.isfinite(gap_ev):
            return float("nan")
        return float(gap_ev > self._gap_threshold)

    def _get_gap_slope(self) -> float:
        """Get the local slope d(HS_gap)/dT in eV/K at the current temperature."""
        return self._evaluate_from_axis(self._temp_value, self._analysis_slope_axis)

    def _get_low_temp_reference_gap(self) -> float:
        """Get the low-temperature reference gap in eV."""
        return float(self._low_temp_reference_gap)

    def _get_high_temp_endpoint_gap(self) -> float:
        """Get the gap at the highest available temperature in eV."""
        return float(self._high_temp_endpoint_gap)

    def _get_transition_temperature(self) -> float:
        """
        Get the estimated temperature where the gap first falls below the current
        finite-gap threshold.
        """
        return float(self._transition_temperature_estimate)

    def _get_transition_width(self) -> float:
        """
        Get the estimated width of the transition interval based on the
        90%-to-10% reduction of the low-temperature reference gap.
        """
        return float(self._transition_width_estimate)

    def _get_gap_persists_across_range(self) -> float:
        """
        Return 1.0 if the highest-temperature endpoint gap remains above the
        configured finite-gap threshold, else 0.0.
        """
        return float(self._gap_persists_across_range)

    # ---------------------------------------------------------------------
    # User-facing helper methods
    # ---------------------------------------------------------------------

    def data_mode(self) -> str:
        """
        Return the current data source mode.

        Returns:
            'csv' if a real CSV file was loaded, otherwise 'simulation'.
        """
        return "csv" if self._has_real_data else "simulation"

    def get_gap_trace(self) -> pd.DataFrame:
        """
        Return a copy of the temperature-gap trace used internally.

        Returns:
            DataFrame with columns `temp` and `HS_gap`.
        """
        return pd.DataFrame(
            {
                "temp": self._analysis_temp_axis.copy(),
                "HS_gap": self._analysis_gap_axis.copy(),
            }
        )

    def describe_gap_behavior(self) -> str:
        """
        Return a concise text summary of the gap-versus-temperature behavior.

        Returns:
            Summary string derived from the currently loaded data and threshold.
        """
        source = "CSV data" if self._has_real_data else "simulation mode"
        if np.isfinite(self._gap_persists_across_range):
            if self._gap_persists_across_range >= 0.5:
                persistence = "remains finite across the measured range"
            else:
                persistence = "disappears on warming within a transition-scale interval"
        else:
            persistence = "has indeterminate persistence across the measured range"

        parts = [
            f"[{source}] The hot-spot gap decreases with increasing temperature and {persistence}.",
        ]

        if np.isfinite(self._low_temp_reference_gap):
            parts.append(
                f"Low-temperature reference gap: {self._low_temp_reference_gap * 1e3:.3f} meV."
            )

        if np.isfinite(self._high_temp_endpoint_gap):
            parts.append(
                f"Highest-temperature endpoint gap: {self._high_temp_endpoint_gap * 1e3:.3f} meV."
            )

        if np.isfinite(self._transition_temperature_estimate):
            parts.append(
                f"Threshold-based gap-closure estimate: {self._transition_temperature_estimate:.3f} K."
            )

        if np.isfinite(self._transition_width_estimate):
            parts.append(
                f"Estimated 90%-to-10% transition width: {self._transition_width_estimate:.3f} K."
            )

        return " ".join(parts)

    # ---------------------------------------------------------------------
    # Standard QCoDeS instrument helpers
    # ---------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return a standard identification dictionary."""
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
        Extend the base QCoDeS snapshot with dataset and analysis metadata.
        """
        try:
            snap = super().snapshot_base(
                update=update,
                params_to_skip_update=params_to_skip_update,
            )
        except TypeError:
            snap = super().snapshot_base(update=update)

        snap["data_file"] = str(self.data_file)
        snap["data_mode"] = self.data_mode()
        snap["has_real_data"] = self._has_real_data
        snap["temp_range_K"] = [float(self._temp_min), float(self._temp_max)]
        snap["gap_range_eV"] = [float(self._gap_min), float(self._gap_max)]
        snap["analysis_summary"] = self.describe_gap_behavior()

        if self._raw_data is not None:
            snap["raw_columns"] = list(self._raw_data.columns)

        if self._data is not None:
            snap["processed_shape"] = list(self._data.shape)

        return snap

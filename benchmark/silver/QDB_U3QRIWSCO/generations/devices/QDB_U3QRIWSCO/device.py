"""
Auto-generated QCoDeS virtual instrument for contribution
QDB-U3QRIWSCO

Dataset:
- Independent variable: I (uA)
- Dependent variable: R3w_Y (Ohm)

The CSV represents a single current sweep of the applied AC drive current against the
measured third-harmonic resistance response on the Y channel of a three-arm PdGa device.
"""

from __future__ import annotations

import time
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
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


__all__ = [
    "Device_QDB_U3QRIWSCO"
]


class Device_QDB_U3QRIWSCO(
    DummyBase
):
    """
    Virtual QCoDeS instrument backed by a CSV current sweep of third-harmonic response.

    Parameters
    ----------
    I : float
        Applied drive current in microampere.
    R3w_Y : float
        Interpolated third-harmonic resistance response in ohm.
    I_A : float
        Current expressed in ampere.
    R3w_Y_V : float
        Third-harmonic transverse voltage expressed in volt.
    dR3w_dI : float
        Local derivative dR3w_Y / dI in Ohm/uA from the loaded trace.
    threshold_like_onset : int
        1 if an approximate threshold-like onset is inferred from the trace, else 0.
    onset_current_scale : float
        Average onset current magnitude in uA inferred from positive/negative branches.
    onset_current_positive : float
        Positive-current branch onset magnitude in uA.
    onset_current_negative : float
        Negative-current branch onset magnitude in uA.
    polarity_asymmetry : float
        High-current amplitude asymmetry index between positive and negative branches.
    polarity_dependence_detected : int
        1 if a polarity dependence is inferred, else 0.
    polarity_preference : str
        "positive", "negative", "symmetric", or "undetermined".
    analysis_summary : str
        Human-readable summary of the threshold analysis.
    """

    CONTRIBUTION_ID = "QDB-U3QRIWSCO"
    DEFAULT_DATA_FILE = '.data/QDB-U3QRIWSCO_Sheet1.csv'

    CURRENT_COLUMN_CANDIDATES = (
        "I (uA)",
        "I(uA)",
        "I",
        "current",
        "Current",
        "current (uA)",
        "drive current",
        "drive current (uA)",
        "I_uA",
    )

    SIGNAL_COLUMN_CANDIDATES = (
        "R3w_Y (Ohm)",
        "R3w_Y(Ohm)",
        "R3w_Y",
        "R3ω_Y (Ohm)",
        "R3ω_Y",
        "R3omega_Y (Ohm)",
        "third harmonic transverse voltage",
        "third-harmonic resistance response",
        "R3wy",
    )

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Parameters
        ----------
        name
            Instrument name.
        data_file
            Optional path to the CSV file. Defaults to the contribution data file.
        **kwargs
            Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Runtime state for the independent parameter.
        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}

        # Data containers.
        self._reset_data_state()

        # Load CSV-backed data and prepare interpolation/analysis.
        self._load_data()
        self._setup_interpolation()
        self._compute_threshold_analysis()

        # Initialize the live setpoint to the nearest sensible current.
        self._param_values["I"] = self._default_current_from_data()
        self._param_timestamps["I"] = time.time()

        # Register QCoDeS parameters.
        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute(path_str: str) -> bool:
        """Return True if a string resembles an absolute Windows path."""
        return len(path_str) >= 2 and path_str[1] == ":"

    @staticmethod
    def _golden_root() -> Path:
        """Return the golden root that contains the packaged `.data` directory."""
        return Path(__file__).resolve().parents[3]

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the CSV path robustly for both native and Windows-style absolute paths.
        """
        path_str = str(data_file)
        candidate = Path(path_str)

        if (
            candidate.is_absolute()
            or self._looks_like_windows_absolute(path_str)
            or path_str.startswith("\\\\")
        ):
            return candidate

        return (self._golden_root() / candidate).resolve()

    def _reset_data_state(self) -> None:
        """Reset all loaded-data and interpolation state."""
        self._raw_data: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        self._current_col: Optional[str] = None
        self._signal_col: Optional[str] = None

        self._I_data = np.array([], dtype=float)
        self._R3w_data = np.array([], dtype=float)
        self._dR3wdI_data = np.array([], dtype=float)

        self._r_interpolator = None
        self._drdi_interpolator = None

        self._i_min = np.nan
        self._i_max = np.nan
        self._has_data = False

        self._analysis = self._default_analysis()

    @staticmethod
    def _default_analysis() -> Dict[str, Any]:
        """Default threshold-analysis result structure."""
        return {
            "threshold_like_onset": 0,
            "onset_current_scale": np.nan,
            "onset_current_positive": np.nan,
            "onset_current_negative": np.nan,
            "onset_difference": np.nan,
            "polarity_asymmetry": np.nan,
            "polarity_dependence_detected": 0,
            "polarity_preference": "undetermined",
            "high_current_amplitude_positive": np.nan,
            "high_current_amplitude_negative": np.nan,
            "summary": "No CSV data loaded; threshold analysis unavailable.",
        }

    @staticmethod
    def _canonicalize_column_name(name: str) -> str:
        """Normalize a column name for robust matching."""
        text = str(name).strip().replace("\ufeff", "").lower()
        text = text.replace("ω", "w").replace("µ", "u").replace("μ", "u")
        for token in (" ", "_", "-", "/", "\\", ".", ",", "(", ")", "[", "]", "{", "}", ":"):
            text = text.replace(token, "")
        return text

    def _find_column(
        self,
        columns: Tuple[str, ...] | list[str],
        candidates: Tuple[str, ...],
        fallback_keywords: Tuple[str, ...],
    ) -> Optional[str]:
        """
        Find a column by exact candidate matching first, then by keyword fallback.
        """
        canon_to_original = {self._canonicalize_column_name(col): str(col) for col in columns}

        for cand in candidates:
            canon = self._canonicalize_column_name(cand)
            if canon in canon_to_original:
                return canon_to_original[canon]

        for col in columns:
            canon = self._canonicalize_column_name(str(col))
            if all(keyword in canon for keyword in fallback_keywords):
                return str(col)

        return None

    def _load_data(self) -> None:
        """
        Load and sanitize the CSV file.

        The loaded internal dataframe uses standardized columns:
        - I
        - R3w_Y
        """
        self._reset_data_state()

        try:
            raw = pd.read_csv(self.data_file)
        except FileNotFoundError as exc:
            raise FileNotFoundError(
                f"Required packaged data file not found: {self.data_file}"
            ) from exc
        except OSError as exc:
            raise OSError(f"Required packaged data file is unreadable: {self.data_file}") from exc
        except Exception as exc:
            raise RuntimeError(
                f"Failed to load required packaged data from {self.data_file}: {exc}"
            ) from exc

        raw = raw.copy()
        raw.columns = [str(col).strip().replace("\ufeff", "") for col in raw.columns]

        current_col = self._find_column(
            columns=list(raw.columns),
            candidates=self.CURRENT_COLUMN_CANDIDATES,
            fallback_keywords=("i",),
        )
        signal_col = self._find_column(
            columns=list(raw.columns),
            candidates=self.SIGNAL_COLUMN_CANDIDATES,
            fallback_keywords=("r3w", "y"),
        )

        if current_col is None or signal_col is None:
            raise ValueError(
                f"Expected columns were not found in {self.data_file}. "
                f"Available columns: {list(raw.columns)}"
            )

        df = raw[[current_col, signal_col]].copy()
        df[current_col] = pd.to_numeric(df[current_col], errors="coerce")
        df[signal_col] = pd.to_numeric(df[signal_col], errors="coerce")
        df = df.replace([np.inf, -np.inf], np.nan).dropna()

        if df.empty:
            raise ValueError(
                f"CSV file {self.data_file} contains no valid numeric data after cleaning."
            )

        # Average duplicate current points, then sort ascending for interpolation.
        df = (
            df.groupby(current_col, as_index=False, sort=True)[signal_col]
            .mean()
            .sort_values(current_col)
            .reset_index(drop=True)
        )

        self._raw_data = raw
        self._current_col = current_col
        self._signal_col = signal_col

        self._data = pd.DataFrame(
            {
                "I": df[current_col].to_numpy(dtype=float),
                "R3w_Y": df[signal_col].to_numpy(dtype=float),
            }
        )

        self._I_data = self._data["I"].to_numpy(dtype=float)
        self._R3w_data = self._data["R3w_Y"].to_numpy(dtype=float)

        if self._I_data.size > 0:
            self._i_min = float(np.nanmin(self._I_data))
            self._i_max = float(np.nanmax(self._I_data))
            self._has_data = True

    def _setup_interpolation(self) -> None:
        """Create 1D interpolators for R3w_Y(I) and dR3w_Y/dI(I)."""
        self._r_interpolator = None
        self._drdi_interpolator = None
        self._dR3wdI_data = np.array([], dtype=float)

        if not self._has_data or self._I_data.size == 0:
            return

        if self._I_data.size >= 2:
            self._dR3wdI_data = np.gradient(self._R3w_data, self._I_data, edge_order=1)

            if HAS_SCIPY:
                self._r_interpolator = interp1d(
                    self._I_data,
                    self._R3w_data,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
                self._drdi_interpolator = interp1d(
                    self._I_data,
                    self._dR3wdI_data,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )

    def _default_current_from_data(self) -> float:
        """Pick a sensible initial current value from the loaded sweep range."""
        if not self._has_data or self._I_data.size == 0:
            return 0.0

        if self._i_min <= 0.0 <= self._i_max:
            return 0.0

        idx = int(np.argmin(np.abs(self._I_data)))
        return float(self._I_data[idx])

    def _setup_parameters(self) -> None:
        """Register all QCoDeS parameters for the instrument."""
        current_validator = Numbers(self._i_min, self._i_max) if self._has_data else Numbers()

        self.add_parameter(
            "I",
            label="Applied drive current",
            unit="uA",
            get_cmd=self._get_I,
            set_cmd=self._set_I,
            vals=current_validator,
        )

        self.add_parameter(
            "R3w_Y",
            label="Third-harmonic resistance response Y",
            unit="Ohm",
            get_cmd=self._get_R3w_Y,
        )

        self.add_parameter(
            "I_A",
            label="Applied drive current",
            unit="A",
            get_cmd=self._get_I_A,
        )

        self.add_parameter(
            "R3w_Y_Ohm",
            label="Third-harmonic resistance response Y",
            unit="Ohm",
            get_cmd=self._get_R3w_Y_Ohm,
        )

        self.add_parameter(
            "dR3w_dI",
            label="Local derivative dR3w_Y/dI",
            unit="Ohm/uA",
            get_cmd=self._get_dR3w_dI,
        )

        self.add_parameter(
            "data_points",
            label="Loaded CSV points",
            get_cmd=self._get_data_points,
        )

        self.add_parameter(
            "I_min",
            label="Minimum current in loaded sweep",
            unit="uA",
            get_cmd=self._get_I_min,
        )

        self.add_parameter(
            "I_max",
            label="Maximum current in loaded sweep",
            unit="uA",
            get_cmd=self._get_I_max,
        )

        self.add_parameter(
            "threshold_like_onset",
            label="Threshold-like onset detected",
            get_cmd=self._get_threshold_like_onset,
        )

        self.add_parameter(
            "onset_current_scale",
            label="Characteristic onset current magnitude",
            unit="uA",
            get_cmd=self._get_onset_current_scale,
        )

        self.add_parameter(
            "onset_current_positive",
            label="Positive-branch onset current magnitude",
            unit="uA",
            get_cmd=self._get_onset_current_positive,
        )

        self.add_parameter(
            "onset_current_negative",
            label="Negative-branch onset current magnitude",
            unit="uA",
            get_cmd=self._get_onset_current_negative,
        )

        self.add_parameter(
            "polarity_asymmetry",
            label="High-current polarity asymmetry index",
            get_cmd=self._get_polarity_asymmetry,
        )

        self.add_parameter(
            "polarity_dependence_detected",
            label="Polarity dependence detected",
            get_cmd=self._get_polarity_dependence_detected,
        )

        self.add_parameter(
            "polarity_preference",
            label="Preferred polarity from threshold analysis",
            get_cmd=self._get_polarity_preference,
        )

        self.add_parameter(
            "analysis_summary",
            label="Threshold analysis summary",
            get_cmd=self._get_analysis_summary,
        )

    def _set_I(self, value: float) -> None:
        """
        Set the applied drive current in microampere.

        If CSV-backed data are loaded, the value must remain inside the measured current range.
        """
        value = float(value)

        if self._has_data:
            if value < self._i_min or value > self._i_max:
                raise ValueError(
                    f"I={value} uA is outside the loaded data range "
                    f"[{self._i_min}, {self._i_max}] uA."
                )

        self._param_values["I"] = value
        self._param_timestamps["I"] = time.time()

    def _get_I(self) -> float:
        """Return the current setpoint in microampere."""
        return float(self._param_values.get("I", 0.0))

    def _interp_scalar(
        self,
        x_query: float,
        x_data: np.ndarray,
        y_data: np.ndarray,
        interpolator: Any = None,
    ) -> float:
        """
        Interpolate a scalar query against 1D tabulated data.
        """
        if x_data.size == 0 or y_data.size == 0:
            return float("nan")

        x_query = float(x_query)

        if x_data.size == 1:
            return float(y_data[0]) if np.isclose(x_query, x_data[0]) else float("nan")

        if x_query < x_data[0] or x_query > x_data[-1]:
            return float("nan")

        if interpolator is not None:
            value = np.asarray(interpolator(x_query)).squeeze()
            return float(value) if np.isfinite(value) else float("nan")

        value = np.interp(x_query, x_data, y_data)
        return float(value) if np.isfinite(value) else float("nan")

    def interpolate_at_current(self, current_uA: float) -> float:
        """
        Public helper: interpolate R3w_Y at a given current.

        Parameters
        ----------
        current_uA
            Current in microampere.

        Returns
        -------
        float
            Interpolated R3w_Y in ohm, or nan if out of range / unavailable.
        """
        return self._interp_scalar(
            current_uA,
            self._I_data,
            self._R3w_data,
            self._r_interpolator,
        )

    def derivative_at_current(self, current_uA: float) -> float:
        """
        Public helper: interpolate dR3w_Y/dI at a given current.

        Parameters
        ----------
        current_uA
            Current in microampere.

        Returns
        -------
        float
            Interpolated derivative in Ohm/uA, or nan if out of range / unavailable.
        """
        return self._interp_scalar(
            current_uA,
            self._I_data,
            self._dR3wdI_data,
            self._drdi_interpolator,
        )

    def _get_R3w_Y(self) -> float:
        """Return the interpolated third-harmonic resistance response at the current setpoint."""
        return self.interpolate_at_current(self._get_I())

    def _get_I_A(self) -> float:
        """Return the applied current in ampere."""
        return float(self._get_I() * 1e-6)

    def _get_R3w_Y_Ohm(self) -> float:
        """Return the interpolated third-harmonic resistance response in ohm."""
        value_ohm = self._get_R3w_Y()
        return float(value_ohm) if np.isfinite(value_ohm) else float("nan")

    def _get_dR3w_dI(self) -> float:
        """Return the local interpolated slope dR3w_Y/dI in Ohm/uA."""
        return self.derivative_at_current(self._get_I())

    def _get_data_points(self) -> int:
        """Return the number of loaded data points."""
        return int(self._I_data.size)

    def _get_I_min(self) -> float:
        """Return minimum current in the loaded dataset."""
        return float(self._i_min) if self._has_data else float("nan")

    def _get_I_max(self) -> float:
        """Return maximum current in the loaded dataset."""
        return float(self._i_max) if self._has_data else float("nan")

    @staticmethod
    def _smooth_1d(values: np.ndarray, window: int) -> np.ndarray:
        """Simple edge-padded moving-average smoothing."""
        arr = np.asarray(values, dtype=float)
        if arr.size == 0:
            return arr.copy()

        window = int(max(1, min(window, arr.size)))
        if window % 2 == 0:
            window -= 1
        if window <= 1:
            return arr.copy()

        kernel = np.ones(window, dtype=float) / float(window)
        pad = window // 2
        padded = np.pad(arr, (pad, pad), mode="edge")
        return np.convolve(padded, kernel, mode="valid")

    @staticmethod
    def _robust_scale(values: np.ndarray) -> float:
        """Robust noise estimate based on median absolute deviation."""
        arr = np.asarray(values, dtype=float)
        arr = arr[np.isfinite(arr)]

        if arr.size == 0:
            return 0.0

        median = float(np.median(arr))
        mad = float(np.median(np.abs(arr - median)))
        if mad > 0:
            return 1.4826 * mad

        std = float(np.std(arr))
        return std if np.isfinite(std) else 0.0

    @staticmethod
    def _prepare_profile(
        x_values: np.ndarray, y_values: np.ndarray
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        Clean, average duplicate x values, and return arrays sorted by x.
        """
        x = np.asarray(x_values, dtype=float)
        y = np.asarray(y_values, dtype=float)

        mask = np.isfinite(x) & np.isfinite(y)
        if not np.any(mask):
            return np.array([], dtype=float), np.array([], dtype=float)

        df = pd.DataFrame({"x": x[mask], "y": y[mask]})
        df = df.groupby("x", as_index=False, sort=True)["y"].mean()

        return df["x"].to_numpy(dtype=float), df["y"].to_numpy(dtype=float)

    def _analyze_branch(self, currents: np.ndarray, voltages: np.ndarray) -> Dict[str, float]:
        """
        Analyze one polarity branch for a threshold-like onset.

        The onset is estimated from the absolute signal rise above a low-current baseline.
        """
        x_mag, y_signed = self._prepare_profile(np.abs(currents), voltages)

        if x_mag.size == 0:
            return {
                "onset_current": np.nan,
                "baseline": np.nan,
                "noise": np.nan,
                "peak_abs": np.nan,
                "high_mean_abs": np.nan,
                "max_current": np.nan,
            }

        y_abs = np.abs(y_signed)
        n = x_mag.size

        peak_abs = float(np.nanmax(y_abs)) if n > 0 else np.nan
        max_current = float(np.nanmax(x_mag)) if n > 0 else np.nan

        window = min(9, n if n % 2 == 1 else n - 1)
        if window < 1:
            window = 1

        smooth = self._smooth_1d(y_abs, window=window)

        low_count = max(3, int(np.ceil(0.15 * n)))
        low_count = min(low_count, max(1, n - 1))

        baseline = float(np.median(smooth[:low_count]))
        noise = float(self._robust_scale(smooth[:low_count]))
        dynamic = float(np.nanmax(smooth) - baseline)

        high_count = max(1, int(np.ceil(0.10 * n)))
        high_mean_abs = float(np.nanmean(y_abs[-high_count:]))

        onset_current = np.nan

        has_dynamic_range = dynamic > max(5.0 * noise, 0.15 * max(float(np.nanmax(smooth)), 1e-12))
        if n >= 6 and has_dynamic_range:
            detection_level = baseline + max(5.0 * noise, 0.15 * dynamic)
            sustain_level = baseline + max(3.0 * noise, 0.08 * dynamic)

            for idx in range(low_count, n):
                if smooth[idx] >= detection_level:
                    tail = smooth[idx:]
                    if tail.size > 0 and float(np.mean(tail >= sustain_level)) >= 0.60:
                        candidate = float(x_mag[idx])
                        if candidate <= 0.95 * max_current:
                            onset_current = candidate
                        break

        return {
            "onset_current": onset_current,
            "baseline": baseline,
            "noise": noise,
            "peak_abs": peak_abs,
            "high_mean_abs": high_mean_abs,
            "max_current": max_current,
        }

    def _estimate_polarity_asymmetry(self) -> Tuple[float, float, float]:
        """
        Estimate high-current asymmetry between +I and -I branches.

        Returns
        -------
        asymmetry : float
            (A_pos - A_neg) / max(A_pos, A_neg)
        amp_pos : float
            Representative positive-branch high-current amplitude.
        amp_neg : float
            Representative negative-branch high-current amplitude.
        """
        pos_mask = self._I_data >= 0
        neg_mask = self._I_data <= 0

        pos_x, pos_y = self._prepare_profile(
            self._I_data[pos_mask],
            np.abs(self._R3w_data[pos_mask]),
        )
        neg_x, neg_y = self._prepare_profile(
            np.abs(self._I_data[neg_mask]),
            np.abs(self._R3w_data[neg_mask]),
        )

        if pos_x.size == 0 or neg_x.size == 0:
            return np.nan, np.nan, np.nan

        if pos_x.size >= 2 and neg_x.size >= 2:
            common_min = max(float(np.nanmin(pos_x)), float(np.nanmin(neg_x)))
            common_max = min(float(np.nanmax(pos_x)), float(np.nanmax(neg_x)))

            if common_max > common_min:
                grid = np.linspace(common_min, common_max, 64)
                pos_interp = np.interp(grid, pos_x, pos_y)
                neg_interp = np.interp(grid, neg_x, neg_y)

                n_hi = max(1, int(np.ceil(0.20 * grid.size)))
                amp_pos = float(np.nanmean(pos_interp[-n_hi:]))
                amp_neg = float(np.nanmean(neg_interp[-n_hi:]))

                if max(amp_pos, amp_neg) > 0:
                    asym = (amp_pos - amp_neg) / max(amp_pos, amp_neg)
                    return float(asym), amp_pos, amp_neg

        amp_pos = float(np.nanmax(pos_y)) if pos_y.size > 0 else np.nan
        amp_neg = float(np.nanmax(neg_y)) if neg_y.size > 0 else np.nan
        if np.isfinite(amp_pos) and np.isfinite(amp_neg) and max(amp_pos, amp_neg) > 0:
            asym = (amp_pos - amp_neg) / max(amp_pos, amp_neg)
            return float(asym), amp_pos, amp_neg

        return np.nan, amp_pos, amp_neg

    def _compute_threshold_analysis(self) -> None:
        """
        Infer whether the trace shows a threshold-like onset and whether it depends on polarity.
        """
        analysis = self._default_analysis()

        if not self._has_data or self._I_data.size < 4:
            self._analysis = analysis
            return

        pos_mask = self._I_data >= 0
        neg_mask = self._I_data <= 0

        pos = self._analyze_branch(self._I_data[pos_mask], self._R3w_data[pos_mask])
        neg = self._analyze_branch(self._I_data[neg_mask], self._R3w_data[neg_mask])

        onset_pos = float(pos["onset_current"]) if np.isfinite(pos["onset_current"]) else np.nan
        onset_neg = float(neg["onset_current"]) if np.isfinite(neg["onset_current"]) else np.nan

        valid_onsets = [x for x in (onset_pos, onset_neg) if np.isfinite(x)]
        threshold_like_onset = int(len(valid_onsets) > 0)
        onset_scale = float(np.mean(valid_onsets)) if valid_onsets else np.nan

        onset_difference = np.nan
        if np.isfinite(onset_pos) and np.isfinite(onset_neg):
            onset_difference = float(onset_pos - onset_neg)

        asymmetry, amp_pos, amp_neg = self._estimate_polarity_asymmetry()

        polarity_dependence_detected = 0
        polarity_preference = "undetermined"

        if np.isfinite(asymmetry) and abs(asymmetry) >= 0.10:
            polarity_dependence_detected = 1
            polarity_preference = "positive" if asymmetry > 0 else "negative"

        if (
            np.isfinite(onset_pos)
            and np.isfinite(onset_neg)
            and np.isfinite(onset_scale)
            and onset_scale > 0
        ):
            if abs(onset_pos - onset_neg) >= 0.15 * onset_scale:
                polarity_dependence_detected = 1
                polarity_preference = "positive" if onset_pos < onset_neg else "negative"
            elif polarity_dependence_detected == 0:
                polarity_preference = "symmetric"

        if threshold_like_onset == 0 and polarity_dependence_detected == 0:
            polarity_preference = "undetermined"
        elif threshold_like_onset == 1 and polarity_dependence_detected == 0:
            polarity_preference = "symmetric"

        analysis["threshold_like_onset"] = threshold_like_onset
        analysis["onset_current_scale"] = onset_scale
        analysis["onset_current_positive"] = onset_pos
        analysis["onset_current_negative"] = onset_neg
        analysis["onset_difference"] = onset_difference
        analysis["polarity_asymmetry"] = float(asymmetry) if np.isfinite(asymmetry) else np.nan
        analysis["polarity_dependence_detected"] = int(polarity_dependence_detected)
        analysis["polarity_preference"] = polarity_preference
        analysis["high_current_amplitude_positive"] = (
            float(amp_pos) if np.isfinite(amp_pos) else np.nan
        )
        analysis["high_current_amplitude_negative"] = (
            float(amp_neg) if np.isfinite(amp_neg) else np.nan
        )
        analysis["summary"] = self._build_analysis_summary(analysis)

        self._analysis = analysis

    @staticmethod
    def _format_value_uA(value: float) -> str:
        """Format a current magnitude for summary text."""
        return f"{value:.1f} uA" if np.isfinite(value) else "nan"

    def _build_analysis_summary(self, analysis: Dict[str, Any]) -> str:
        """
        Build a concise human-readable statement answering the threshold/onset question.
        """
        if not self._has_data:
            return "No CSV data loaded; threshold analysis unavailable."

        threshold_like_onset = int(analysis.get("threshold_like_onset", 0))
        onset_scale = float(analysis.get("onset_current_scale", np.nan))
        onset_pos = float(analysis.get("onset_current_positive", np.nan))
        onset_neg = float(analysis.get("onset_current_negative", np.nan))
        asymmetry = float(analysis.get("polarity_asymmetry", np.nan))
        polarity_preference = str(analysis.get("polarity_preference", "undetermined"))

        if threshold_like_onset == 0:
            return (
                "No clear threshold-like onset is resolved from the available R3w_Y-versus-I sweep."
            )

        parts = [
            f"Threshold-like onset is supported with a characteristic current magnitude of about {self._format_value_uA(onset_scale)}."
        ]

        branch_bits = []
        if np.isfinite(onset_pos):
            branch_bits.append(f"+I onset ~{self._format_value_uA(onset_pos)}")
        if np.isfinite(onset_neg):
            branch_bits.append(f"-I onset ~{self._format_value_uA(onset_neg)}")
        if branch_bits:
            parts.append("Branch estimates: " + ", ".join(branch_bits) + ".")

        if np.isfinite(asymmetry):
            if abs(asymmetry) < 0.10:
                parts.append("High-current amplitudes are only weakly polarity dependent.")
            elif asymmetry > 0:
                parts.append(
                    f"The positive-current branch is larger at high current by roughly {100.0 * abs(asymmetry):.0f}%."
                )
            else:
                parts.append(
                    f"The negative-current branch is larger at high current by roughly {100.0 * abs(asymmetry):.0f}%."
                )

        if polarity_preference == "positive":
            parts.append("Overall, the data favor an earlier/stronger onset for positive current.")
        elif polarity_preference == "negative":
            parts.append("Overall, the data favor an earlier/stronger onset for negative current.")
        elif polarity_preference == "symmetric":
            parts.append(
                "Overall, the onset appears approximately symmetric between current polarities."
            )

        return " ".join(parts)

    def _get_threshold_like_onset(self) -> int:
        """Return 1 if threshold-like onset is inferred, else 0."""
        return int(self._analysis.get("threshold_like_onset", 0))

    def _get_onset_current_scale(self) -> float:
        """Return the average onset current magnitude in uA."""
        value = self._analysis.get("onset_current_scale", np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_onset_current_positive(self) -> float:
        """Return positive-branch onset current magnitude in uA."""
        value = self._analysis.get("onset_current_positive", np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_onset_current_negative(self) -> float:
        """Return negative-branch onset current magnitude in uA."""
        value = self._analysis.get("onset_current_negative", np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_polarity_asymmetry(self) -> float:
        """Return high-current polarity asymmetry index."""
        value = self._analysis.get("polarity_asymmetry", np.nan)
        return float(value) if np.isfinite(value) else float("nan")

    def _get_polarity_dependence_detected(self) -> int:
        """Return 1 if polarity dependence is inferred, else 0."""
        return int(self._analysis.get("polarity_dependence_detected", 0))

    def _get_polarity_preference(self) -> str:
        """Return qualitative polarity preference."""
        return str(self._analysis.get("polarity_preference", "undetermined"))

    def _get_analysis_summary(self) -> str:
        """Return a concise text summary of the threshold analysis."""
        return str(self._analysis.get("summary", "No analysis available."))

    @staticmethod
    def _to_python_scalar(value: Any) -> Any:
        """Convert numpy scalar types to plain Python values and map NaN/inf to None."""
        if isinstance(value, (np.floating, float)):
            value = float(value)
            return value if np.isfinite(value) else None
        if isinstance(value, (np.integer, int)):
            return int(value)
        if isinstance(value, np.bool_):
            return bool(value)
        return value

    def analysis_results(self) -> Dict[str, Any]:
        """
        Return a Python-native copy of the computed threshold-analysis results.
        """
        return {key: self._to_python_scalar(val) for key, val in self._analysis.items()}

    def reload_data(self, data_file: Optional[str] = None) -> None:
        """
        Reload the CSV data and refresh interpolation/analysis.

        Parameters
        ----------
        data_file
            Optional replacement CSV path.
        """
        if data_file is not None:
            self.data_file = self._resolve_data_file(data_file)

        self._load_data()
        self._setup_interpolation()
        self._compute_threshold_analysis()

        # Update live setpoint and validator if parameters already exist.
        if "I" in getattr(self, "parameters", {}):
            self.parameters["I"].vals = (
                Numbers(self._i_min, self._i_max) if self._has_data else Numbers()
            )

            current_value = self._param_values.get("I", 0.0)
            if not self._has_data or current_value < self._i_min or current_value > self._i_max:
                self._param_values["I"] = self._default_current_from_data()
                self._param_timestamps["I"] = time.time()

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification metadata."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list[str]] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard QCoDeS snapshot with data-source and analysis metadata.
        """
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["contribution_id"] = self.CONTRIBUTION_ID
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = bool(self._has_data)
        snap["source_columns"] = {
            "I": self._current_col,
            "R3w_Y": self._signal_col,
        }
        snap["points_loaded"] = int(self._I_data.size)
        snap["analysis"] = self.analysis_results()
        return snap

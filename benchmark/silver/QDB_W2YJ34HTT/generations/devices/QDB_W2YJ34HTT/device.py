"""
Auto-generated QCoDeS virtual instrument for
QDB-W2YJ34HTT.

This virtual instrument wraps a processed zero-field dataset containing:
- sigma_xx (mS): sheet conductivity
- D_x (nm): inferred Berry-curvature-dipole amplitude
for the -110 transport direction.

The CSV's "Unnamed: 0" column is treated as a point-order index rather than a
physical control variable. For convenience, the instrument supports two ways to
query the tabulated data:
1. point_index: move through the digitized points by row/order index
2. sigma_xx_setpoint: query D_x directly as a function of conductivity

Because the source file contains post-processed values only, without raw
acquisition metadata or error bars, this instrument is suitable for
phenomenological analysis and interpolation, but not for raw-data
reconstruction or statistical significance claims.
"""

import re
import warnings
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Enum, Numbers
except ImportError as exc:
    raise ImportError(
        "qcodes is required for this virtual instrument. "
        "Install with: pip install qcodes"
    ) from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


__all__ = ["Device_QDB_W2YJ34HTT"]


class Device_QDB_W2YJ34HTT(DummyBase):
    """
    Virtual QCoDeS instrument for the zero-field Berry-curvature-dipole dataset.

    The instrument exposes the measured dependence of D_x on sigma_xx using
    interpolated access to the processed CSV data file:
    D:\\qdevbench\\data\\QDB-W2YJ34HTT_I[-110]_BCDipole-vs-conductivity_zero-field.csv

    Notes
    -----
    - "point_index" corresponds to the CSV ordering column ("Unnamed: 0").
    - "sigma_xx_setpoint" is a convenience query parameter for looking up D_x
      directly by conductivity.
    - "D_x" is a processed, inferred quantity in nanometers.
    - "B_field" is fixed at 0 T because this file represents zero-field data.
    """

    DEFAULT_DATA_FILE = (
        r".data\QDB-W2YJ34HTT_I[-110]_BCDipole-vs-conductivity_zero-field.csv"
    )
    CONTRIBUTION_ID = "QDB-W2YJ34HTT"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default
                contribution data path is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        # Raw and cleaned data containers
        self._data_raw: Optional[pd.DataFrame] = None
        self._data: Optional[pd.DataFrame] = None

        # Internal state for user-controlled query parameters
        self._control_mode: str = "point_index"
        self._point_index_value: float = 0.0
        self._sigma_xx_setpoint_value: float = 0.0

        # Interpolation axes
        self._point_axis = np.array([], dtype=float)
        self._sigma_from_point = np.array([], dtype=float)
        self._Dx_from_point = np.array([], dtype=float)

        self._sigma_axis = np.array([], dtype=float)
        self._point_from_sigma = np.array([], dtype=float)
        self._Dx_from_sigma = np.array([], dtype=float)

        # Optional SciPy interpolators
        self._interp_sigma_from_point = None
        self._interp_Dx_from_point = None
        self._interp_point_from_sigma = None
        self._interp_Dx_from_sigma = None

        # Dataset analysis summary
        self._analysis: Dict[str, Any] = self._empty_analysis()

        self._load_data()
        self._setup_interpolation()
        self._analyze_dataset()
        self._initialize_state()
        self._setup_parameters()

    @staticmethod
    def _is_windows_absolute_path(path_str: str) -> bool:
        """Return True if the string looks like a Windows absolute path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", path_str)) or path_str.startswith("\\\\")

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve the data file path.

        Windows-style absolute paths are preserved as-is even on non-Windows
        systems so that the instrument can still be instantiated in a portable
        environment without path mangling.
        """
        path_text = str(data_file)

        if self._is_windows_absolute_path(path_text):
            return Path(path_text)

        path = Path(path_text).expanduser()
        if path.is_absolute():
            return path

        return (Path.cwd() / path).resolve(strict=False)

    @staticmethod
    def _normalize_column_name(name: str) -> str:
        """Normalize a column name for robust matching."""
        return re.sub(r"[^a-z0-9]+", "", str(name).strip().lower())

    def _empty_analysis(self) -> Dict[str, Any]:
        """Return a default empty analysis dictionary."""
        return {
            "n_points": 0,
            "sigma_min": np.nan,
            "sigma_max": np.nan,
            "D_min": np.nan,
            "D_max": np.nan,
            "min_abs_D_x": np.nan,
            "max_abs_D_x": np.nan,
            "peak_sigma_xx": np.nan,
            "peak_D_x": np.nan,
            "peak_abs_D_x": np.nan,
            "apparent_nonzero_response": np.nan,
            "zero_crossing_present": np.nan,
            "intermediate_peak_supported": np.nan,
            "summary": "No dataset loaded.",
        }

    def _load_data(self) -> None:
        """
        Load and sanitize the CSV dataset.

        Expected logical fields:
        - point_index from 'Unnamed: 0' (or generated from row number)
        - sigma_xx from 'sigma_xx (mS)'
        - D_x from 'D_x (nm)'
        """
        try:
            df = pd.read_csv(self.data_file)
        except FileNotFoundError:
            warnings.warn(
                f"Data file not found: {self.data_file}. Instrument will operate "
                "without dataset-backed interpolation.",
                RuntimeWarning,
            )
            self._data_raw = None
            self._data = None
            return
        except Exception as exc:
            warnings.warn(
                f"Failed to load data file {self.data_file}: {exc}. "
                "Instrument will operate without dataset-backed interpolation.",
                RuntimeWarning,
            )
            self._data_raw = None
            self._data = None
            return

        self._data_raw = df.copy()

        normalized_to_original = {
            self._normalize_column_name(col): col for col in df.columns
        }

        point_col = normalized_to_original.get("unnamed0")
        if point_col is None:
            for norm_name, orig_name in normalized_to_original.items():
                if norm_name.startswith("unnamed"):
                    point_col = orig_name
                    break

        sigma_col = normalized_to_original.get("sigmaxxms")
        if sigma_col is None:
            for norm_name, orig_name in normalized_to_original.items():
                if "sigma" in norm_name and "xx" in norm_name:
                    sigma_col = orig_name
                    break

        dx_col = normalized_to_original.get("dxnm")
        if dx_col is None:
            for norm_name, orig_name in normalized_to_original.items():
                if norm_name.startswith("dx") or ("dx" in norm_name and "nm" in norm_name):
                    dx_col = orig_name
                    break

        if sigma_col is None or dx_col is None:
            warnings.warn(
                "Required columns for sigma_xx and/or D_x were not found in the CSV. "
                "Expected columns similar to 'sigma_xx (mS)' and 'D_x (nm)'.",
                RuntimeWarning,
            )
            self._data = None
            return

        if point_col is None:
            point_values = np.arange(len(df), dtype=float)
        else:
            point_values = pd.to_numeric(df[point_col], errors="coerce").to_numpy()

        sigma_values = pd.to_numeric(df[sigma_col], errors="coerce").to_numpy()
        dx_values = pd.to_numeric(df[dx_col], errors="coerce").to_numpy()

        clean = pd.DataFrame(
            {
                "point_index": point_values,
                "sigma_xx": sigma_values,
                "D_x": dx_values,
            }
        ).dropna()

        if clean.empty:
            warnings.warn(
                "The CSV was loaded, but no valid numeric rows remained after cleaning.",
                RuntimeWarning,
            )
            self._data = None
            return

        clean = clean.sort_values("point_index").reset_index(drop=True)
        self._data = clean

    def _setup_interpolation(self) -> None:
        """
        Build 1D interpolation tables.

        Two interpolation bases are prepared:
        1. point_index -> sigma_xx, D_x
        2. sigma_xx -> point_index, D_x
        """
        if self._data is None or self._data.empty:
            return

        by_point = (
            self._data.groupby("point_index", as_index=False)[["sigma_xx", "D_x"]]
            .mean()
            .sort_values("point_index")
            .reset_index(drop=True)
        )

        self._point_axis = by_point["point_index"].to_numpy(dtype=float)
        self._sigma_from_point = by_point["sigma_xx"].to_numpy(dtype=float)
        self._Dx_from_point = by_point["D_x"].to_numpy(dtype=float)

        by_sigma = (
            self._data.groupby("sigma_xx", as_index=False)[["point_index", "D_x"]]
            .mean()
            .sort_values("sigma_xx")
            .reset_index(drop=True)
        )

        self._sigma_axis = by_sigma["sigma_xx"].to_numpy(dtype=float)
        self._point_from_sigma = by_sigma["point_index"].to_numpy(dtype=float)
        self._Dx_from_sigma = by_sigma["D_x"].to_numpy(dtype=float)

        if HAS_SCIPY:
            if len(self._point_axis) > 1:
                self._interp_sigma_from_point = interp1d(
                    self._point_axis,
                    self._sigma_from_point,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
                self._interp_Dx_from_point = interp1d(
                    self._point_axis,
                    self._Dx_from_point,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )

            if len(self._sigma_axis) > 1:
                self._interp_point_from_sigma = interp1d(
                    self._sigma_axis,
                    self._point_from_sigma,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )
                self._interp_Dx_from_sigma = interp1d(
                    self._sigma_axis,
                    self._Dx_from_sigma,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )

    def _initialize_state(self) -> None:
        """Initialize the current instrument state from the first valid data point."""
        if len(self._point_axis) > 0:
            self._point_index_value = float(self._point_axis[0])
        else:
            self._point_index_value = 0.0

        if len(self._sigma_from_point) > 0:
            self._sigma_xx_setpoint_value = float(self._sigma_from_point[0])
        else:
            self._sigma_xx_setpoint_value = 0.0

        self._control_mode = "point_index"

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for the virtual instrument."""
        point_vals = (
            Numbers(float(np.nanmin(self._point_axis)), float(np.nanmax(self._point_axis)))
            if len(self._point_axis) > 0
            else Numbers()
        )

        sigma_vals = (
            Numbers(float(np.nanmin(self._sigma_axis)), float(np.nanmax(self._sigma_axis)))
            if len(self._sigma_axis) > 0
            else Numbers()
        )

        # Query/control parameters
        self.add_parameter(
            "control_mode",
            label="Interpolation control mode",
            get_cmd=self._get_control_mode,
            set_cmd=self._set_control_mode,
            vals=Enum("point_index", "sigma_xx"),
        )

        self.add_parameter(
            "point_index",
            label="Point index",
            get_cmd=self._get_point_index,
            set_cmd=self._set_point_index,
            vals=point_vals,
        )

        self.add_parameter(
            "sigma_xx_setpoint",
            label="Sigma_xx setpoint",
            unit="mS",
            get_cmd=self._get_sigma_xx_setpoint,
            set_cmd=self._set_sigma_xx_setpoint,
            vals=sigma_vals,
        )

        # Dataset-backed outputs
        self.add_parameter(
            "sigma_xx",
            label="Sheet conductivity",
            unit="mS",
            get_cmd=self._get_sigma_xx,
        )

        self.add_parameter(
            "D_x",
            label="Berry-curvature-dipole amplitude",
            unit="nm",
            get_cmd=self._get_D_x,
        )

        self.add_parameter(
            "abs_D_x",
            label="Absolute Berry-curvature-dipole amplitude",
            unit="nm",
            get_cmd=self._get_abs_D_x,
        )

        # Context parameter: this is a zero-field dataset
        self.add_parameter(
            "B_field",
            label="Magnetic field",
            unit="T",
            get_cmd=self._get_B_field,
        )

        # Derived dataset-analysis parameters
        self.add_parameter(
            "peak_sigma_xx",
            label="Conductivity at peak |D_x|",
            unit="mS",
            get_cmd=self._get_peak_sigma_xx,
        )

        self.add_parameter(
            "peak_D_x",
            label="D_x value at peak |D_x|",
            unit="nm",
            get_cmd=self._get_peak_D_x,
        )

        self.add_parameter(
            "peak_abs_D_x",
            label="Peak absolute D_x",
            unit="nm",
            get_cmd=self._get_peak_abs_D_x,
        )

        self.add_parameter(
            "apparent_nonzero_response",
            label="Apparent nonzero response support",
            get_cmd=self._get_apparent_nonzero_response,
        )

        self.add_parameter(
            "zero_crossing_present",
            label="Zero crossing present in D_x",
            get_cmd=self._get_zero_crossing_present,
        )

        self.add_parameter(
            "intermediate_peak_supported",
            label="Intermediate-conductivity peak support",
            get_cmd=self._get_intermediate_peak_supported,
        )

    def _interp_1d(
        self,
        x: float,
        x_axis: np.ndarray,
        y_axis: np.ndarray,
        scipy_interpolator: Any = None,
    ) -> float:
        """
        Safely evaluate a 1D interpolation.

        Returns NaN when interpolation is not possible or when the query point is
        outside the sampled range.
        """
        if len(x_axis) == 0 or len(y_axis) == 0:
            return float("nan")

        if len(x_axis) == 1:
            return float(y_axis[0])

        x_value = float(x)
        x_min = float(x_axis[0])
        x_max = float(x_axis[-1])

        if x_value < x_min or x_value > x_max:
            return float("nan")

        if scipy_interpolator is not None:
            value = scipy_interpolator(x_value)
            value = np.asarray(value).reshape(-1)[0]
            return float(value) if np.isfinite(value) else float("nan")

        return float(np.interp(x_value, x_axis, y_axis))

    def _analyze_dataset(self) -> None:
        """
        Analyze the loaded dataset.

        The analysis is intentionally conservative:
        - It can report whether the tabulated values are consistently same-sign.
        - It can identify whether the largest |D_x| occurs at an interior
          conductivity point.
        - It cannot establish statistical significance because the CSV contains
          no uncertainties or error bars.
        """
        self._analysis = self._empty_analysis()

        if len(self._sigma_axis) == 0 or len(self._Dx_from_sigma) == 0:
            self._analysis["summary"] = (
                "No valid dataset is available, so the instrument cannot assess "
                "whether D_x is nonzero or whether an intermediate-conductivity "
                "peak is present."
            )
            return

        sigma = np.asarray(self._sigma_axis, dtype=float)
        dx = np.asarray(self._Dx_from_sigma, dtype=float)
        mask = np.isfinite(sigma) & np.isfinite(dx)

        sigma = sigma[mask]
        dx = dx[mask]

        if len(sigma) == 0:
            self._analysis["summary"] = (
                "No finite sigma_xx and D_x values are available after filtering."
            )
            return

        abs_dx = np.abs(dx)
        peak_index = int(np.nanargmax(abs_dx))

        sign_consistent = bool(np.all(dx > 0) or np.all(dx < 0))
        zero_crossing_present = bool(
            (np.nanmin(dx) < 0.0 < np.nanmax(dx)) or np.any(np.isclose(dx, 0.0))
        )
        apparent_nonzero_response = bool(
            sign_consistent and not zero_crossing_present and float(np.nanmin(abs_dx)) > 0.0
        )

        intermediate_peak_supported = bool(
            len(abs_dx) >= 3
            and 0 < peak_index < len(abs_dx) - 1
            and abs_dx[peak_index] > abs_dx[0]
            and abs_dx[peak_index] > abs_dx[-1]
        )

        sign_text = "mixed-sign"
        if np.all(dx > 0):
            sign_text = "positive"
        elif np.all(dx < 0):
            sign_text = "negative"

        sigma_min = float(np.nanmin(sigma))
        sigma_max = float(np.nanmax(sigma))
        d_min = float(np.nanmin(dx))
        d_max = float(np.nanmax(dx))
        min_abs_d = float(np.nanmin(abs_dx))
        max_abs_d = float(np.nanmax(abs_dx))
        peak_sigma = float(sigma[peak_index])
        peak_d = float(dx[peak_index])
        peak_abs_d = float(abs_dx[peak_index])

        if apparent_nonzero_response:
            response_text = (
                f"All finite D_x values are {sign_text}, spanning "
                f"{d_min:.6g} to {d_max:.6g} nm, so the processed table is "
                "consistent with an apparently nonzero response across the "
                "sampled conductivity window."
            )
        elif zero_crossing_present:
            response_text = (
                "The tabulated D_x values cross or touch zero within the sampled "
                "range, so a uniformly nonzero response is not supported by the "
                "table alone."
            )
        else:
            response_text = (
                "The tabulated values do not by themselves justify a firm claim "
                "of a nonzero response over the full conductivity range."
            )

        if intermediate_peak_supported:
            peak_text = (
                f"The largest |D_x| is {peak_abs_d:.6g} nm at sigma_xx = "
                f"{peak_sigma:.6g} mS, which lies inside the observed sigma_xx "
                "range, supporting an intermediate-conductivity extremum in D_x."
            )
        else:
            peak_text = (
                f"The largest |D_x| is {peak_abs_d:.6g} nm at sigma_xx = "
                f"{peak_sigma:.6g} mS, but the strongest response is not clearly "
                "established as an interior peak within the sampled range."
            )

        limits_text = (
            "Because this CSV contains only post-processed (sigma_xx, D_x) pairs "
            "and no error bars, uncertainty estimates, raw nonlinear-voltage "
            "data, or acquisition metadata, it does not by itself establish "
            "statistical significance, confidence intervals, or the underlying "
            "experimental settings needed to reconstruct the full measurement chain."
        )

        summary = (
            f"Across {len(sigma)} finite points spanning sigma_xx = "
            f"{sigma_min:.6g} to {sigma_max:.6g} mS, |D_x| spans "
            f"{min_abs_d:.6g} to {max_abs_d:.6g} nm. "
            f"{response_text} {peak_text} {limits_text}"
        )

        self._analysis = {
            "n_points": int(len(sigma)),
            "sigma_min": sigma_min,
            "sigma_max": sigma_max,
            "D_min": d_min,
            "D_max": d_max,
            "min_abs_D_x": min_abs_d,
            "max_abs_D_x": max_abs_d,
            "peak_sigma_xx": peak_sigma,
            "peak_D_x": peak_d,
            "peak_abs_D_x": peak_abs_d,
            "apparent_nonzero_response": 1.0 if apparent_nonzero_response else 0.0,
            "zero_crossing_present": 1.0 if zero_crossing_present else 0.0,
            "intermediate_peak_supported": 1.0 if intermediate_peak_supported else 0.0,
            "summary": summary,
        }

    # -------------------------------------------------------------------------
    # Parameter getters and setters
    # -------------------------------------------------------------------------

    def _get_control_mode(self) -> str:
        """Return the active interpolation control mode."""
        return self._control_mode

    def _set_control_mode(self, value: str) -> None:
        """Set the active interpolation control mode."""
        self._control_mode = str(value)

    def _get_point_index(self) -> float:
        """Return the current point-index query value."""
        return float(self._point_index_value)

    def _set_point_index(self, value: float) -> None:
        """
        Set the current point-index query value.

        Setting point_index automatically switches control_mode to 'point_index'
        and updates the stored sigma_xx_setpoint to the interpolated conductivity
        at that point.
        """
        self._point_index_value = float(value)
        self._control_mode = "point_index"

        sigma_est = self._interp_1d(
            self._point_index_value,
            self._point_axis,
            self._sigma_from_point,
            self._interp_sigma_from_point,
        )
        if np.isfinite(sigma_est):
            self._sigma_xx_setpoint_value = float(sigma_est)

    def _get_sigma_xx_setpoint(self) -> float:
        """Return the current conductivity query value."""
        return float(self._sigma_xx_setpoint_value)

    def _set_sigma_xx_setpoint(self, value: float) -> None:
        """
        Set the current conductivity query value.

        Setting sigma_xx_setpoint automatically switches control_mode to
        'sigma_xx' and updates the stored point_index to the interpolated
        order/index corresponding to that conductivity.
        """
        self._sigma_xx_setpoint_value = float(value)
        self._control_mode = "sigma_xx"

        point_est = self._interp_1d(
            self._sigma_xx_setpoint_value,
            self._sigma_axis,
            self._point_from_sigma,
            self._interp_point_from_sigma,
        )
        if np.isfinite(point_est):
            self._point_index_value = float(point_est)

    def _get_sigma_xx(self) -> float:
        """
        Return the current conductivity.

        - In 'sigma_xx' mode this is the directly requested setpoint.
        - In 'point_index' mode this is interpolated from the dataset.
        """
        if self._control_mode == "sigma_xx":
            return float(self._sigma_xx_setpoint_value)

        return self._interp_1d(
            self._point_index_value,
            self._point_axis,
            self._sigma_from_point,
            self._interp_sigma_from_point,
        )

    def _get_D_x(self) -> float:
        """
        Return the Berry-curvature-dipole amplitude D_x in nm.

        D_x is interpolated either as a function of point_index or sigma_xx,
        depending on the active control mode.
        """
        if self._control_mode == "sigma_xx":
            return self._interp_1d(
                self._sigma_xx_setpoint_value,
                self._sigma_axis,
                self._Dx_from_sigma,
                self._interp_Dx_from_sigma,
            )

        return self._interp_1d(
            self._point_index_value,
            self._point_axis,
            self._Dx_from_point,
            self._interp_Dx_from_point,
        )

    def _get_abs_D_x(self) -> float:
        """Return the magnitude of D_x."""
        value = self._get_D_x()
        return float(abs(value)) if np.isfinite(value) else float("nan")

    def _get_B_field(self) -> float:
        """Return the fixed magnetic field for this zero-field dataset."""
        return 0.0

    def _get_peak_sigma_xx(self) -> float:
        """Return the conductivity where |D_x| is maximal in the tabulated data."""
        return float(self._analysis.get("peak_sigma_xx", np.nan))

    def _get_peak_D_x(self) -> float:
        """Return the signed D_x value at the dataset point with maximal |D_x|."""
        return float(self._analysis.get("peak_D_x", np.nan))

    def _get_peak_abs_D_x(self) -> float:
        """Return the maximal absolute D_x observed in the tabulated data."""
        return float(self._analysis.get("peak_abs_D_x", np.nan))

    def _get_apparent_nonzero_response(self) -> float:
        """
        Return 1.0 if the processed table is consistent with an apparently
        nonzero response across the sampled range, else 0.0.

        This is not a statistical significance metric.
        """
        return float(self._analysis.get("apparent_nonzero_response", np.nan))

    def _get_zero_crossing_present(self) -> float:
        """Return 1.0 if D_x crosses or touches zero in the tabulated data."""
        return float(self._analysis.get("zero_crossing_present", np.nan))

    def _get_intermediate_peak_supported(self) -> float:
        """
        Return 1.0 if the largest |D_x| occurs at an interior conductivity point,
        indicating support for an intermediate-conductivity extremum.
        """
        return float(self._analysis.get("intermediate_peak_supported", np.nan))

    # -------------------------------------------------------------------------
    # Public helper methods
    # -------------------------------------------------------------------------

    def describe_dataset_support(self) -> str:
        """
        Return a human-readable summary of what the loaded CSV supports.

        This method is intentionally conservative and emphasizes the limits of
        interpretation when no uncertainty information is available.
        """
        return str(self._analysis.get("summary", "No analysis available."))

    def dataset_dataframe(self) -> pd.DataFrame:
        """
        Return a copy of the cleaned dataset with columns:
        - point_index
        - sigma_xx
        - D_x
        """
        if self._data is None:
            return pd.DataFrame(columns=["point_index", "sigma_xx", "D_x"])
        return self._data.copy()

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
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """Extend the standard QCoDeS snapshot with dataset metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = self._data is not None
        if self._data is not None:
            snap["data_shape"] = tuple(self._data.shape)
            snap["analysis"] = dict(self._analysis)
        else:
            snap["analysis"] = dict(self._analysis)
        return snap
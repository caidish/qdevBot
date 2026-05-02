"""
Virtual QCoDeS instrument for QDB-GCL0BUDTE.

This instrument represents a processed dI/dVs spectroscopy map from an exported
spreadsheet/CSV sheet associated with Extended Fig. 1a. The file is treated as a
regular 2D map of differential conductance versus spatial position d and sample
bias Vs.

Important limitations of the underlying sheet:
- It is a processed export rather than a raw acquisition file.
- d and Vs axes can be inferred from sheet metadata, but raw STM control channels,
  setpoints, acquisition timing, and other instrument metadata are not contained
  in the sheet.
- Derived feature-location parameters in this virtual instrument are numerical
  summaries of the imported map only; they are not standalone physical claims.
"""

from __future__ import annotations

import re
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
    from scipy.interpolate import RegularGridInterpolator

    HAS_SCIPY = True
except ImportError:
    RegularGridInterpolator = None
    HAS_SCIPY = False


class Device_QDB_GCL0BUDTE(DummyBase):
    """
    Virtual QCoDeS instrument representing the Extended Fig. 1a dI/dVs map.

    Independent parameters:
    - d  : spatial coordinate in nm
    - Vs : sample bias in mV

    Main measured parameter:
    - dI_dVs : interpolated differential conductance in arbitrary units

    Additional derived parameters expose simple numerical summaries such as
    approximate peak/dip locations along the current bias linecut. These are
    computed directly from the imported map and should be interpreted only as
    convenient descriptors of the sheet content.
    """

    DEFAULT_DATA_FILE = r".data\QDB-GCL0BUDTE_Extended Fig. 1a.csv"
    CONTRIBUTION_ID = "QDB-GCL0BUDTE"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default
                path from the specification is used.
            **kwargs: Additional arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)

        self._raw_dataframe: Optional[pd.DataFrame] = None
        self._metadata: Dict[str, Any] = {}
        self._synthetic_data = False

        self._d_axis = np.array([], dtype=float)
        self._vs_axis = np.array([], dtype=float)
        self._map = np.empty((0, 0), dtype=float)

        self._observable_name = "dI/dVs"
        self._observable_unit = "a.u."
        self._d_unit = "nm"
        self._vs_unit = "mV"

        self._interpolator = None

        self._d_value = 0.0
        self._vs_value = 0.0

        self._d_max_sweep_rate = 1e12  # nm/s, effectively unlimited by default
        self._vs_max_sweep_rate = 1e12  # mV/s, effectively unlimited by default
        self._measurement_delay = 0.0  # s

        self._last_set_times: Dict[str, float] = {
            "d": time.monotonic(),
            "Vs": time.monotonic(),
        }

        self._load_data()
        self._setup_interpolation()

        if self._d_axis.size > 0:
            self._d_value = float(self._d_axis[len(self._d_axis) // 2])
        if self._vs_axis.size > 0:
            self._vs_value = float(self._vs_axis[len(self._vs_axis) // 2])

        self._last_set_times["d"] = time.monotonic()
        self._last_set_times["Vs"] = time.monotonic()

        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and parsing
    # -------------------------------------------------------------------------

    def _resolve_data_file(self, data_file: str) -> Path:
        """
        Resolve a data path.

        Windows-style drive paths are preserved as provided. Other relative paths
        first try the current working directory used by the station loader, then
        fall back to the directory containing this module.
        """
        if re.match(r"^[A-Za-z]:[\\/]", str(data_file)):
            return Path(data_file)

        path = Path(data_file)
        if path.is_absolute():
            return path

        cwd_candidate = (Path.cwd() / path).resolve()
        if cwd_candidate.exists():
            return cwd_candidate

        return (Path(__file__).resolve().parent / path).resolve()

    def _load_data(self) -> None:
        """Load and parse the CSV data, falling back to a synthetic map if needed."""
        try:
            self._raw_dataframe = pd.read_csv(self.data_file)
            self._parse_dataframe_to_map(self._raw_dataframe)
            self._synthetic_data = False
        except Exception as exc:
            self._build_synthetic_map(reason=str(exc))

        self._metadata["data_file"] = str(self.data_file)
        self._metadata["has_scipy"] = HAS_SCIPY
        self._metadata["synthetic_data"] = self._synthetic_data
        self._metadata["shape"] = tuple(self._map.shape)

        self._d_min = float(np.min(self._d_axis))
        self._d_max = float(np.max(self._d_axis))
        self._vs_min = float(np.min(self._vs_axis))
        self._vs_max = float(np.max(self._vs_axis))

        self._d_step = float(np.median(np.diff(self._d_axis))) if self._d_axis.size > 1 else 1.0
        self._vs_step = float(np.median(np.diff(self._vs_axis))) if self._vs_axis.size > 1 else 1.0

        self._map_min = float(np.nanmin(self._map))
        self._map_max = float(np.nanmax(self._map))
        self._map_mean = float(np.nanmean(self._map))

    def _parse_dataframe_to_map(self, df: pd.DataFrame) -> None:
        """
        Parse the exported spreadsheet-like CSV into a regular 2D map.

        Expected structure:
        - Column 0: text metadata / row annotation
        - Columns 1..N: numeric dI/dVs values across the Vs axis
        - Rows: successive d positions
        """
        if self._looks_like_long_form_contract(df):
            self._parse_long_form_dataframe_to_map(df)
            return

        if df.shape[1] < 2:
            raise ValueError("CSV must contain at least two columns.")

        row_metadata_text = self._find_row_axis_metadata(df)
        col_metadata_text = str(df.columns[1])
        observable_header = str(df.columns[0])

        d_start, d_end, d_unit = self._parse_axis_range(
            row_metadata_text, default_start=-200.0, default_end=200.0, default_unit="nm"
        )
        vs_start, vs_end, vs_unit = self._parse_axis_range(
            col_metadata_text, default_start=-500.0, default_end=700.0, default_unit="mV"
        )

        numeric_df = df.iloc[:, 1:].apply(pd.to_numeric, errors="coerce")

        numeric_df = numeric_df.loc[~numeric_df.isna().all(axis=1), ~numeric_df.isna().all(axis=0)]

        if numeric_df.empty:
            raise ValueError("No numeric spectroscopy matrix found in CSV.")

        numeric_df = numeric_df.interpolate(axis=0, limit_direction="both")
        numeric_df = numeric_df.interpolate(axis=1, limit_direction="both")
        numeric_df = numeric_df.ffill(axis=0).bfill(axis=0)
        numeric_df = numeric_df.ffill(axis=1).bfill(axis=1)

        matrix = numeric_df.to_numpy(dtype=float)

        if matrix.ndim != 2 or matrix.size == 0:
            raise ValueError("Parsed spectroscopy matrix is empty.")

        if not np.isfinite(matrix).all():
            fill_value = float(np.nanmean(matrix))
            if not np.isfinite(fill_value):
                fill_value = 0.0
            matrix = np.where(np.isfinite(matrix), matrix, fill_value)

        self._map = matrix
        self._d_axis = np.linspace(d_start, d_end, matrix.shape[0], dtype=float)
        self._vs_axis = np.linspace(vs_start, vs_end, matrix.shape[1], dtype=float)

        parsed_unit = self._parse_unit_from_header(observable_header)
        self._observable_name = "dI/dVs"
        self._observable_unit = parsed_unit or "a.u."
        self._d_unit = d_unit or "nm"
        self._vs_unit = vs_unit or "mV"

        self._metadata["row_axis_metadata"] = row_metadata_text
        self._metadata["column_axis_metadata"] = col_metadata_text
        self._metadata["observable_header"] = observable_header
        self._metadata["d_range"] = (float(d_start), float(d_end))
        self._metadata["Vs_range"] = (float(vs_start), float(vs_end))
        self._metadata["csv_contract"] = "matrix"

    @staticmethod
    def _canonicalize_column_name(name: str) -> str:
        return "".join(ch.lower() for ch in str(name) if ch.isalnum())

    def _looks_like_long_form_contract(self, df: pd.DataFrame) -> bool:
        canonical = {self._canonicalize_column_name(col) for col in df.columns}
        return {"d", "vs", "didvs"}.issubset(canonical)

    def _parse_long_form_dataframe_to_map(self, df: pd.DataFrame) -> None:
        canonical_map = {self._canonicalize_column_name(col): col for col in df.columns}
        d_col = canonical_map["d"]
        vs_col = canonical_map["vs"]
        value_col = canonical_map["didvs"]

        tidy = df[[d_col, vs_col, value_col]].copy()
        tidy[d_col] = pd.to_numeric(tidy[d_col], errors="coerce")
        tidy[vs_col] = pd.to_numeric(tidy[vs_col], errors="coerce")
        tidy[value_col] = pd.to_numeric(tidy[value_col], errors="coerce")
        tidy = tidy.dropna(subset=[d_col, vs_col, value_col])
        if tidy.empty:
            raise ValueError("Long-form CSV did not contain numeric d, Vs, dI_dVs rows.")

        pivot = tidy.pivot_table(index=d_col, columns=vs_col, values=value_col, aggfunc="mean")
        pivot = pivot.sort_index(axis=0).sort_index(axis=1)
        if pivot.isna().any().any():
            raise ValueError("Long-form CSV does not cover a complete rectangular d/Vs grid.")

        self._d_axis = pivot.index.to_numpy(dtype=float)
        self._vs_axis = pivot.columns.to_numpy(dtype=float)
        self._map = pivot.to_numpy(dtype=float)
        self._observable_name = "dI/dVs"
        self._observable_unit = "a.u."
        self._d_unit = "nm"
        self._vs_unit = "mV"
        self._metadata["observable_header"] = value_col
        self._metadata["d_range"] = (float(self._d_axis.min()), float(self._d_axis.max()))
        self._metadata["Vs_range"] = (float(self._vs_axis.min()), float(self._vs_axis.max()))
        self._metadata["csv_contract"] = "long_form"

    def _find_row_axis_metadata(self, df: pd.DataFrame) -> str:
        """Find the first likely row-axis metadata string in the first column."""
        first_col = df.iloc[:, 0]
        for value in first_col:
            if isinstance(value, str):
                text = value.strip()
                if "from" in text and "to" in text:
                    return text
        return ""

    def _parse_axis_range(
        self,
        text: str,
        default_start: float,
        default_end: float,
        default_unit: str,
    ) -> Tuple[float, float, str]:
        """
        Parse an axis range from metadata text.

        Example supported forms:
        - 'd from -200 nm to 200 nm'
        - 'Vs from -500 mV to 700 mV'
        """
        pattern = re.compile(
            r"from\s*([+-]?\d+(?:\.\d+)?)\s*([A-Za-zµμ/]+)?\s*to\s*([+-]?\d+(?:\.\d+)?)\s*([A-Za-zµμ/]+)?",
            re.IGNORECASE,
        )
        match = pattern.search(text or "")
        if match:
            start = float(match.group(1))
            end = float(match.group(3))
            unit_1 = match.group(2) or ""
            unit_2 = match.group(4) or ""
            unit = unit_2 if unit_2 else unit_1
            return start, end, unit or default_unit

        return float(default_start), float(default_end), default_unit

    def _parse_unit_from_header(self, header: str) -> str:
        """Extract the unit from a column header like 'dI/dVs (a.u.)'."""
        match = re.search(r"\(([^)]+)\)", header or "")
        if match:
            return match.group(1).strip()
        return "a.u."

    def _build_synthetic_map(self, reason: str = "") -> None:
        """
        Build a deterministic synthetic fallback map.

        This keeps the instrument importable and usable even when the CSV file is
        not available in the execution environment.
        """
        self._synthetic_data = True

        self._d_axis = np.linspace(-200.0, 200.0, 401, dtype=float)
        self._vs_axis = np.linspace(-500.0, 700.0, 601, dtype=float)

        d_grid, vs_grid = np.meshgrid(self._d_axis, self._vs_axis, indexing="ij")

        baseline = 1.20e5 + 45.0 * np.tanh((vs_grid + 50.0) / 180.0) * 1e2
        slope = 8.0 * vs_grid + 18.0 * np.sin(d_grid / 40.0)

        ridge_1 = 2.3e4 * np.exp(-(((vs_grid - (160.0 + 0.45 * d_grid)) / 70.0) ** 2))
        ridge_2 = 1.5e4 * np.exp(-(((vs_grid - (420.0 - 0.28 * d_grid)) / 115.0) ** 2))
        dip_1 = -1.7e4 * np.exp(-(((vs_grid - (-90.0 + 0.15 * d_grid)) / 85.0) ** 2))

        modulation = (
            4.0e3 * np.sin(2 * np.pi * d_grid / 180.0) * np.exp(-(((vs_grid - 80.0) / 420.0) ** 2))
        )

        self._map = baseline + slope + ridge_1 + ridge_2 + dip_1 + modulation

        self._observable_name = "dI/dVs"
        self._observable_unit = "a.u."
        self._d_unit = "nm"
        self._vs_unit = "mV"

        self._metadata["fallback_reason"] = reason
        self._metadata["row_axis_metadata"] = "synthetic fallback: d from -200 nm to 200 nm"
        self._metadata["column_axis_metadata"] = "synthetic fallback: Vs from -500 mV to 700 mV"
        self._metadata["observable_header"] = "dI/dVs (a.u.)"
        self._metadata["d_range"] = (-200.0, 200.0)
        self._metadata["Vs_range"] = (-500.0, 700.0)

    def _setup_interpolation(self) -> None:
        """Prepare regular-grid interpolation for the spectroscopy map."""
        if self._map.size == 0:
            return

        if HAS_SCIPY:
            self._interpolator = RegularGridInterpolator(
                (self._d_axis, self._vs_axis),
                self._map,
                bounds_error=False,
                fill_value=np.nan,
            )
        else:
            self._interpolator = None

    # -------------------------------------------------------------------------
    # Parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "d",
            label="Position d",
            unit=self._d_unit,
            get_cmd=self._get_d,
            set_cmd=self._set_d,
            vals=Numbers(self._d_min, self._d_max),
        )

        self.add_parameter(
            "Vs",
            label="Sample bias Vs",
            unit=self._vs_unit,
            get_cmd=self._get_vs,
            set_cmd=self._set_vs,
            vals=Numbers(self._vs_min, self._vs_max),
        )

        self.add_parameter(
            "dI_dVs",
            label="dI/dVs",
            unit=self._observable_unit,
            get_cmd=self._get_dI_dVs,
        )

        self.add_parameter(
            "dI_dVs_normalized",
            label="Normalized dI/dVs",
            unit="",
            get_cmd=self._get_dI_dVs_normalized,
        )

        self.add_parameter(
            "feature_peak_Vs",
            label="Approximate peak bias from current linecut",
            unit=self._vs_unit,
            get_cmd=self._get_feature_peak_vs,
        )

        self.add_parameter(
            "feature_peak_dI_dVs",
            label="dI/dVs at approximate peak bias",
            unit=self._observable_unit,
            get_cmd=self._get_feature_peak_value,
        )

        self.add_parameter(
            "feature_peak_prominence",
            label="Approximate peak prominence",
            unit=self._observable_unit,
            get_cmd=self._get_feature_peak_prominence,
        )

        self.add_parameter(
            "feature_dip_Vs",
            label="Approximate dip bias from current linecut",
            unit=self._vs_unit,
            get_cmd=self._get_feature_dip_vs,
        )

        self.add_parameter(
            "feature_dip_dI_dVs",
            label="dI/dVs at approximate dip bias",
            unit=self._observable_unit,
            get_cmd=self._get_feature_dip_value,
        )

        self.add_parameter(
            "feature_dip_prominence",
            label="Approximate dip prominence",
            unit=self._observable_unit,
            get_cmd=self._get_feature_dip_prominence,
        )

        self.add_parameter(
            "spatial_feature_peak_d",
            label="Approximate spatial peak position from current bias slice",
            unit=self._d_unit,
            get_cmd=self._get_spatial_feature_peak_d,
        )

        self.add_parameter(
            "spatial_feature_dip_d",
            label="Approximate spatial dip position from current bias slice",
            unit=self._d_unit,
            get_cmd=self._get_spatial_feature_dip_d,
        )

        self.add_parameter(
            "bias_gradient",
            label="Local bias gradient of dI/dVs",
            unit=f"{self._observable_unit}/{self._vs_unit}",
            get_cmd=self._get_bias_gradient,
        )

        self.add_parameter(
            "spatial_gradient",
            label="Local spatial gradient of dI/dVs",
            unit=f"{self._observable_unit}/{self._d_unit}",
            get_cmd=self._get_spatial_gradient,
        )

        self.add_parameter(
            "d_max_sweep_rate",
            label="Maximum d sweep rate",
            unit=f"{self._d_unit}/s",
            get_cmd=self._get_d_max_sweep_rate,
            set_cmd=self._set_d_max_sweep_rate,
            vals=Numbers(0.0, 1e15),
        )

        self.add_parameter(
            "Vs_max_sweep_rate",
            label="Maximum Vs sweep rate",
            unit=f"{self._vs_unit}/s",
            get_cmd=self._get_vs_max_sweep_rate,
            set_cmd=self._set_vs_max_sweep_rate,
            vals=Numbers(0.0, 1e15),
        )

        self.add_parameter(
            "measurement_delay",
            label="Measurement delay",
            unit="s",
            get_cmd=self._get_measurement_delay,
            set_cmd=self._set_measurement_delay,
            vals=Numbers(0.0, 60.0),
        )

        self.add_parameter(
            "d_min",
            label="Minimum d",
            unit=self._d_unit,
            get_cmd=lambda: self._d_min,
        )

        self.add_parameter(
            "d_max",
            label="Maximum d",
            unit=self._d_unit,
            get_cmd=lambda: self._d_max,
        )

        self.add_parameter(
            "Vs_min",
            label="Minimum Vs",
            unit=self._vs_unit,
            get_cmd=lambda: self._vs_min,
        )

        self.add_parameter(
            "Vs_max",
            label="Maximum Vs",
            unit=self._vs_unit,
            get_cmd=lambda: self._vs_max,
        )

        self.add_parameter(
            "n_d_points",
            label="Number of d points",
            unit="",
            get_cmd=lambda: int(self._d_axis.size),
        )

        self.add_parameter(
            "n_vs_points",
            label="Number of Vs points",
            unit="",
            get_cmd=lambda: int(self._vs_axis.size),
        )

    # -------------------------------------------------------------------------
    # Independent-parameter getters/setters
    # -------------------------------------------------------------------------

    def _get_d(self) -> float:
        """Return the current d setpoint."""
        return float(self._d_value)

    def _get_vs(self) -> float:
        """Return the current Vs setpoint."""
        return float(self._vs_value)

    def _set_d(self, value: float) -> None:
        """Set d with optional sweep-rate enforcement."""
        self._rate_limited_set(param_name="d", value=float(value), max_rate=self._d_max_sweep_rate)

    def _set_vs(self, value: float) -> None:
        """Set Vs with optional sweep-rate enforcement."""
        self._rate_limited_set(
            param_name="Vs", value=float(value), max_rate=self._vs_max_sweep_rate
        )

    def _rate_limited_set(self, param_name: str, value: float, max_rate: float) -> None:
        """
        Set an independent parameter subject to a simple rate limit.

        Rate units:
        - d  : nm/s
        - Vs : mV/s
        """
        now = time.monotonic()

        if param_name == "d":
            previous = self._d_value
        elif param_name == "Vs":
            previous = self._vs_value
        else:
            raise ValueError(f"Unknown parameter for rate-limited set: {param_name}")

        last_time = self._last_set_times.get(param_name, now)

        if np.isfinite(max_rate) and max_rate > 0 and value != previous:
            dt = now - last_time
            if dt > 0:
                actual_rate = abs(value - previous) / dt
                if actual_rate > max_rate:
                    raise ValueError(
                        f"Requested {param_name} sweep rate {actual_rate:.6g} exceeds "
                        f"maximum allowed rate {max_rate:.6g} {self._parameter_rate_unit(param_name)}"
                    )

        if param_name == "d":
            self._d_value = value
        else:
            self._vs_value = value

        self._last_set_times[param_name] = now

    def _parameter_rate_unit(self, param_name: str) -> str:
        """Return a human-readable sweep-rate unit."""
        if param_name == "d":
            return "nm/s"
        if param_name == "Vs":
            return "mV/s"
        return "units/s"

    # -------------------------------------------------------------------------
    # Configuration parameter getters/setters
    # -------------------------------------------------------------------------

    def _get_d_max_sweep_rate(self) -> float:
        """Return the maximum allowed d sweep rate."""
        return float(self._d_max_sweep_rate)

    def _set_d_max_sweep_rate(self, value: float) -> None:
        """Set the maximum allowed d sweep rate in nm/s."""
        self._d_max_sweep_rate = float(value)

    def _get_vs_max_sweep_rate(self) -> float:
        """Return the maximum allowed Vs sweep rate."""
        return float(self._vs_max_sweep_rate)

    def _set_vs_max_sweep_rate(self, value: float) -> None:
        """Set the maximum allowed Vs sweep rate in mV/s."""
        self._vs_max_sweep_rate = float(value)

    def _get_measurement_delay(self) -> float:
        """Return the artificial measurement delay in seconds."""
        return float(self._measurement_delay)

    def _set_measurement_delay(self, value: float) -> None:
        """Set the artificial measurement delay in seconds."""
        self._measurement_delay = float(value)

    # -------------------------------------------------------------------------
    # Core interpolation
    # -------------------------------------------------------------------------

    def _get_dI_dVs(self) -> float:
        """Return interpolated dI/dVs at the current (d, Vs)."""
        return float(self._interpolate_scalar(self._d_value, self._vs_value))

    def _get_dI_dVs_normalized(self) -> float:
        """Return dI/dVs normalized to the global map range."""
        raw = self._get_dI_dVs()
        span = self._map_max - self._map_min
        if span == 0:
            return 0.0
        return float((raw - self._map_min) / span)

    def _interpolate_scalar(self, d_value: float, vs_value: float) -> float:
        """Interpolate a single scalar dI/dVs value from the map."""
        if self._measurement_delay > 0:
            time.sleep(self._measurement_delay)

        if self._interpolator is not None:
            value = self._interpolator((float(d_value), float(vs_value)))
            return float(value)

        return float(self._manual_bilinear_interpolation(float(d_value), float(vs_value)))

    def _manual_bilinear_interpolation(self, d_value: float, vs_value: float) -> float:
        """Manual bilinear interpolation fallback when scipy is unavailable."""
        i0, i1, td = self._bracket_coordinate(self._d_axis, d_value)
        j0, j1, tv = self._bracket_coordinate(self._vs_axis, vs_value)

        q11 = self._map[i0, j0]
        q12 = self._map[i0, j1]
        q21 = self._map[i1, j0]
        q22 = self._map[i1, j1]

        if i0 == i1 and j0 == j1:
            return float(q11)

        if i0 == i1:
            return float((1.0 - tv) * q11 + tv * q12)

        if j0 == j1:
            return float((1.0 - td) * q11 + td * q21)

        top = (1.0 - tv) * q11 + tv * q12
        bottom = (1.0 - tv) * q21 + tv * q22
        return float((1.0 - td) * top + td * bottom)

    def _bracket_coordinate(self, axis: np.ndarray, value: float) -> Tuple[int, int, float]:
        """
        Return neighboring indices and interpolation fraction for a regular axis.

        Returns:
            (i0, i1, t) where value lies between axis[i0] and axis[i1], and
            t in [0, 1] is the interpolation fraction.
        """
        n = axis.size
        if n == 1:
            return 0, 0, 0.0

        if value <= axis[0]:
            return 0, 0, 0.0

        if value >= axis[-1]:
            return n - 1, n - 1, 0.0

        upper = int(np.searchsorted(axis, value, side="left"))
        lower = max(upper - 1, 0)

        x0 = float(axis[lower])
        x1 = float(axis[upper])

        if x1 == x0:
            return lower, upper, 0.0

        t = (value - x0) / (x1 - x0)
        return lower, upper, float(t)

    # -------------------------------------------------------------------------
    # Linecuts and feature extraction
    # -------------------------------------------------------------------------

    def get_linecut_vs(self, d: Optional[float] = None) -> Tuple[np.ndarray, np.ndarray]:
        """
        Return a bias linecut at fixed d.

        Args:
            d: Spatial position in nm. If omitted, use the current d parameter.

        Returns:
            (Vs_axis, linecut_values)
        """
        d_value = self._d_value if d is None else float(d)
        return self._vs_axis.copy(), self._interpolate_row_at_d(d_value)

    def get_linecut_d(self, vs: Optional[float] = None) -> Tuple[np.ndarray, np.ndarray]:
        """
        Return a spatial linecut at fixed Vs.

        Args:
            vs: Sample bias in mV. If omitted, use the current Vs parameter.

        Returns:
            (d_axis, linecut_values)
        """
        vs_value = self._vs_value if vs is None else float(vs)
        return self._d_axis.copy(), self._interpolate_column_at_vs(vs_value)

    def _interpolate_row_at_d(self, d_value: float) -> np.ndarray:
        """Interpolate a full Vs linecut at fixed d."""
        i0, i1, t = self._bracket_coordinate(self._d_axis, d_value)
        if i0 == i1:
            return self._map[i0, :].copy()
        return ((1.0 - t) * self._map[i0, :] + t * self._map[i1, :]).astype(float)

    def _interpolate_column_at_vs(self, vs_value: float) -> np.ndarray:
        """Interpolate a full d linecut at fixed Vs."""
        j0, j1, t = self._bracket_coordinate(self._vs_axis, vs_value)
        if j0 == j1:
            return self._map[:, j0].copy()
        return ((1.0 - t) * self._map[:, j0] + t * self._map[:, j1]).astype(float)

    def _detrend_trace(self, trace: np.ndarray) -> np.ndarray:
        """
        Apply a simple endpoint-to-endpoint linear detrending.

        This is intentionally lightweight and designed to provide approximate
        feature locations while suppressing broad background slopes.
        """
        if trace.size <= 1:
            return trace.astype(float)

        baseline = np.linspace(float(trace[0]), float(trace[-1]), trace.size)
        return (trace - baseline).astype(float)

    def _linecut_feature_summary(self) -> Dict[str, float]:
        """Compute approximate peak/dip descriptors for the current d linecut."""
        vs_axis, trace = self.get_linecut_vs(self._d_value)
        detrended = self._detrend_trace(trace)

        peak_idx = int(np.argmax(detrended))
        dip_idx = int(np.argmin(detrended))

        return {
            "peak_vs": float(vs_axis[peak_idx]),
            "peak_value": float(trace[peak_idx]),
            "peak_prominence": float(max(detrended[peak_idx], 0.0)),
            "dip_vs": float(vs_axis[dip_idx]),
            "dip_value": float(trace[dip_idx]),
            "dip_prominence": float(max(-detrended[dip_idx], 0.0)),
        }

    def _spatial_feature_summary(self) -> Dict[str, float]:
        """Compute approximate peak/dip descriptors for the current Vs slice."""
        d_axis, trace = self.get_linecut_d(self._vs_value)
        detrended = self._detrend_trace(trace)

        peak_idx = int(np.argmax(detrended))
        dip_idx = int(np.argmin(detrended))

        return {
            "peak_d": float(d_axis[peak_idx]),
            "dip_d": float(d_axis[dip_idx]),
            "peak_value": float(trace[peak_idx]),
            "dip_value": float(trace[dip_idx]),
        }

    def _get_feature_peak_vs(self) -> float:
        """Return approximate peak-bias location from the current d linecut."""
        return self._linecut_feature_summary()["peak_vs"]

    def _get_feature_peak_value(self) -> float:
        """Return dI/dVs at the approximate peak-bias location."""
        return self._linecut_feature_summary()["peak_value"]

    def _get_feature_peak_prominence(self) -> float:
        """Return approximate detrended peak prominence for the current d linecut."""
        return self._linecut_feature_summary()["peak_prominence"]

    def _get_feature_dip_vs(self) -> float:
        """Return approximate dip-bias location from the current d linecut."""
        return self._linecut_feature_summary()["dip_vs"]

    def _get_feature_dip_value(self) -> float:
        """Return dI/dVs at the approximate dip-bias location."""
        return self._linecut_feature_summary()["dip_value"]

    def _get_feature_dip_prominence(self) -> float:
        """Return approximate detrended dip prominence for the current d linecut."""
        return self._linecut_feature_summary()["dip_prominence"]

    def _get_spatial_feature_peak_d(self) -> float:
        """Return approximate spatial peak position for the current Vs slice."""
        return self._spatial_feature_summary()["peak_d"]

    def _get_spatial_feature_dip_d(self) -> float:
        """Return approximate spatial dip position for the current Vs slice."""
        return self._spatial_feature_summary()["dip_d"]

    # -------------------------------------------------------------------------
    # Local derivatives
    # -------------------------------------------------------------------------

    def _get_bias_gradient(self) -> float:
        """Return a central-difference estimate of ∂(dI/dVs)/∂Vs."""
        delta = max(abs(self._vs_step), 1e-12)
        v_low = max(self._vs_min, self._vs_value - delta)
        v_high = min(self._vs_max, self._vs_value + delta)

        if v_high == v_low:
            return 0.0

        f_low = self._interpolate_scalar(self._d_value, v_low)
        f_high = self._interpolate_scalar(self._d_value, v_high)
        return float((f_high - f_low) / (v_high - v_low))

    def _get_spatial_gradient(self) -> float:
        """Return a central-difference estimate of ∂(dI/dVs)/∂d."""
        delta = max(abs(self._d_step), 1e-12)
        d_low = max(self._d_min, self._d_value - delta)
        d_high = min(self._d_max, self._d_value + delta)

        if d_high == d_low:
            return 0.0

        f_low = self._interpolate_scalar(d_low, self._vs_value)
        f_high = self._interpolate_scalar(d_high, self._vs_value)
        return float((f_high - f_low) / (d_high - d_low))

    # -------------------------------------------------------------------------
    # Convenience data access
    # -------------------------------------------------------------------------

    def get_axes(self) -> Dict[str, np.ndarray]:
        """Return copies of the d and Vs axes."""
        return {"d": self._d_axis.copy(), "Vs": self._vs_axis.copy()}

    def get_map(self) -> np.ndarray:
        """Return a copy of the full spectroscopy map."""
        return self._map.copy()

    def get_raw_dataframe(self) -> Optional[pd.DataFrame]:
        """Return a copy of the raw loaded dataframe, if present."""
        if self._raw_dataframe is None:
            return None
        return self._raw_dataframe.copy()

    # -------------------------------------------------------------------------
    # QCoDeS standard helpers
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return instrument identification information."""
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
        """Extend the standard QCoDeS snapshot with data and axis metadata."""
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["synthetic_data"] = self._synthetic_data
        snap["data_shape"] = tuple(self._map.shape)
        snap["axes"] = {
            "d_min": self._d_min,
            "d_max": self._d_max,
            "Vs_min": self._vs_min,
            "Vs_max": self._vs_max,
            "n_d_points": int(self._d_axis.size),
            "n_vs_points": int(self._vs_axis.size),
        }
        snap["metadata"] = dict(self._metadata)
        return snap

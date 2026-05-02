"""
Auto-generated QCoDeS virtual instrument for
QDB-34UT2L2YY.

This virtual instrument represents post-processed optical magnetization-curve
data for a triangular moiré material. The CSV contains:
    - power_label : inferred optical probe-power label
    - B_z_T       : applied out-of-plane magnetic field in tesla
    - rho_AP      : normalized attractive-polaron response used as a
                    magnetization proxy

Because power_label is categorical in the source data, this instrument uses
hybrid interpolation:
    - exact trace selection on power_label
    - 1D linear interpolation of rho_AP versus B_z_T within the selected trace

Additional read-only parameters quantify how similar the rho_AP(B_z) traces are
across the available probe-power labels, providing a compact stability readout.
"""

from __future__ import annotations

import re
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.validators import Enum, Ints, Numbers
    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        try:
            from qcodes.instrument import Instrument as _Instrument
        except Exception:
            from qcodes.instrument.base import Instrument as _Instrument

        class DummyBase(_Instrument):
            """Fallback DummyBase replacement when mock_instruments is unavailable."""
            pass
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_34UT2L2YY(DummyBase):
    """
    Virtual QCoDeS instrument for attractive-polaron magnetization curves.

    The instrument exposes:
        - power_label : exact categorical selection of a measured probe-power trace
        - power_pW    : numeric probe-power convenience control, mapped to the
                        nearest available measured power label
        - B_z_T       : continuous magnetic-field input
        - rho_AP      : interpolated attractive-polaron response

    It also provides cross-power comparison metrics that summarize the stability
    of the magnetic readout across the available low-power optical probing
    conditions encoded in the dataset.
    """

    DEFAULT_DATA_FILE = r".data\QDB-34UT2L2YY_moesm5-magnetization-curves.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual instrument.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional CSV path. Defaults to the contribution's source-data path.
            **kwargs: Additional keyword arguments passed to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(data_file if data_file is not None else self.DEFAULT_DATA_FILE)

        self._using_synthetic_data: bool = False
        self._data: pd.DataFrame = pd.DataFrame()

        # Per-power trace data: {label: (B_array, rho_array)}
        self._trace_data: Dict[str, Tuple[np.ndarray, np.ndarray]] = {}
        self._trace_interpolators: Dict[str, Any] = {}

        self._power_labels: List[str] = []
        self._label_to_power_pW: Dict[str, float] = {}
        self._has_numeric_power_axis: bool = False

        self._B_min: float = 0.0
        self._B_max: float = 0.0

        self._selected_power_label: str = ""
        self._selected_B_z_T: float = 0.0

        self._global_stability_metrics: Dict[str, Any] = {}

        self._load_data()
        self._build_trace_lookup()
        self._initialize_state()
        self._global_stability_metrics = self._compute_global_stability_metrics()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and preprocessing
    # -------------------------------------------------------------------------

    def _load_data(self) -> None:
        """Load the CSV file and standardize the required columns."""
        try:
            raw_df = pd.read_csv(self.data_file)
            df = self._standardize_dataframe(raw_df)
            if df.empty:
                raise ValueError("CSV loaded but contains no valid rows after cleaning.")
            self._data = df
            self._using_synthetic_data = False
        except Exception as exc:
            warnings.warn(
                f"Could not load valid data from '{self.data_file}'. "
                f"Falling back to synthetic data. Reason: {exc}",
                RuntimeWarning,
            )
            self._data = self._create_synthetic_dataframe()
            self._using_synthetic_data = True

    def _standardize_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        """
        Standardize the incoming dataframe to canonical column names:
            power_label, B_z_T, rho_AP
        """
        power_col = self._find_column(
            df.columns,
            [
                "power_label",
                "powerlabel",
                "probe_power_label",
                "probepowerlabel",
                "power",
                "probe_power",
                "optical_power_label",
            ],
        )
        b_col = self._find_column(
            df.columns,
            [
                "B_z_T",
                "Bz_T",
                "b_z_t",
                "bz_t",
                "B_z",
                "Bz",
                "field",
                "field_T",
                "magnetic_field_T",
            ],
        )
        rho_col = self._find_column(
            df.columns,
            [
                "rho_AP",
                "rhoap",
                "rho_ap",
                "attractive_polaron_response",
                "attractivepolaronresponse",
            ],
        )

        missing = []
        if power_col is None:
            missing.append("power_label")
        if b_col is None:
            missing.append("B_z_T")
        if rho_col is None:
            missing.append("rho_AP")
        if missing:
            raise ValueError(f"Required column(s) not found: {missing}")

        out = df.rename(
            columns={
                power_col: "power_label",
                b_col: "B_z_T",
                rho_col: "rho_AP",
            }
        ).copy()

        out["power_label"] = out["power_label"].astype(str).str.strip()
        out["B_z_T"] = pd.to_numeric(out["B_z_T"], errors="coerce")
        out["rho_AP"] = pd.to_numeric(out["rho_AP"], errors="coerce")

        out = out.dropna(subset=["power_label", "B_z_T", "rho_AP"]).copy()
        out = out[np.isfinite(out["B_z_T"]) & np.isfinite(out["rho_AP"])].copy()

        out["power_pW"] = out["power_label"].map(self._parse_power_label_to_pW)

        # Preserve appearance order for labels that may not parse numerically.
        out["_appearance_order"] = pd.Categorical(
            out["power_label"],
            categories=pd.unique(out["power_label"]),
            ordered=True,
        )

        # Sort by numeric power if available for all rows, otherwise by appearance order.
        if out["power_pW"].notna().all():
            out = out.sort_values(["power_pW", "B_z_T"], kind="mergesort")
        else:
            out = out.sort_values(["_appearance_order", "B_z_T"], kind="mergesort")

        out = out.drop(columns=["_appearance_order"]).reset_index(drop=True)
        return out

    @staticmethod
    def _find_column(columns: pd.Index, candidates: List[str]) -> Optional[str]:
        """Find a column by exact, lowercase, or alphanumeric-sanitized matching."""
        exact = {str(col): str(col) for col in columns}
        lower = {str(col).strip().lower(): str(col) for col in columns}
        sanitized = {
            re.sub(r"[^a-z0-9]+", "", str(col).strip().lower()): str(col)
            for col in columns
        }

        for candidate in candidates:
            if candidate in exact:
                return exact[candidate]

        for candidate in candidates:
            key = candidate.strip().lower()
            if key in lower:
                return lower[key]

        for candidate in candidates:
            key = re.sub(r"[^a-z0-9]+", "", candidate.strip().lower())
            if key in sanitized:
                return sanitized[key]

        return None

    @staticmethod
    def _parse_power_label_to_pW(label: str) -> float:
        """
        Parse a textual power label into pW.

        Supported examples:
            '4.7 pW', '10 nW', '0.2 uW', '3 mW'
        """
        if label is None:
            return np.nan

        text = str(label).strip()
        if not text:
            return np.nan

        text = text.replace("µ", "u").replace("μ", "u")
        match = re.search(
            r"([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*([fpnumkMG]?W)?",
            text,
        )
        if match is None:
            return np.nan

        value = float(match.group(1))
        unit = match.group(2) or "pW"
        unit = unit.strip()

        scale_to_pW = {
            "fW": 1e-3,
            "pW": 1.0,
            "nW": 1e3,
            "uW": 1e6,
            "mW": 1e9,
            "W": 1e12,
            "kW": 1e15,
            "MW": 1e18,
            "GW": 1e21,
        }

        return value * scale_to_pW.get(unit, np.nan)

    def _create_synthetic_dataframe(self) -> pd.DataFrame:
        """
        Create a small synthetic dataset so the instrument remains usable if the
        CSV is unavailable.
        """
        labels = ["4.7 pW", "10 pW", "22 pW"]
        fields = np.round(np.linspace(-0.3, 0.3, 7), 3)

        rows: List[Dict[str, Any]] = []
        for idx, label in enumerate(labels):
            power_pW = self._parse_power_label_to_pW(label)
            amplitude = 0.98 - 0.01 * idx
            skew = 0.008 * idx
            for b_val in fields:
                rho = amplitude * np.tanh(8.0 * b_val) + skew * np.sin(6.0 * b_val)
                rows.append(
                    {
                        "power_label": label,
                        "B_z_T": float(b_val),
                        "rho_AP": float(rho),
                        "power_pW": float(power_pW),
                    }
                )

        return pd.DataFrame(rows)

    def _build_trace_lookup(self) -> None:
        """Build per-power traces and 1D interpolators in B_z_T."""
        self._trace_data.clear()
        self._trace_interpolators.clear()
        self._label_to_power_pW.clear()

        if self._data.empty:
            raise ValueError("No data available to build the instrument trace lookup.")

        appearance_order = list(pd.unique(self._data["power_label"]))
        label_to_power = (
            self._data.groupby("power_label", sort=False)["power_pW"].first().to_dict()
        )

        all_numeric = all(np.isfinite(label_to_power.get(label, np.nan)) for label in appearance_order)
        if all_numeric:
            power_sorted = sorted(
                appearance_order,
                key=lambda label: (float(label_to_power[label]), appearance_order.index(label)),
            )
            self._power_labels = power_sorted
        else:
            self._power_labels = appearance_order

        for label in self._power_labels:
            self._label_to_power_pW[label] = float(label_to_power.get(label, np.nan))

            sub = self._data[self._data["power_label"] == label][["B_z_T", "rho_AP"]].copy()
            sub = sub.groupby("B_z_T", as_index=False)["rho_AP"].mean()
            sub = sub.sort_values("B_z_T", kind="mergesort")

            x = sub["B_z_T"].to_numpy(dtype=float)
            y = sub["rho_AP"].to_numpy(dtype=float)

            self._trace_data[label] = (x, y)

            if HAS_SCIPY and x.size >= 2:
                self._trace_interpolators[label] = interp1d(
                    x,
                    y,
                    kind="linear",
                    bounds_error=False,
                    fill_value=np.nan,
                    assume_sorted=True,
                )

        self._has_numeric_power_axis = all(
            np.isfinite(self._label_to_power_pW.get(label, np.nan)) for label in self._power_labels
        )

        self._B_min = float(np.nanmin(self._data["B_z_T"].to_numpy(dtype=float)))
        self._B_max = float(np.nanmax(self._data["B_z_T"].to_numpy(dtype=float)))

    def _initialize_state(self) -> None:
        """Initialize the selected power label and magnetic field state."""
        if not self._power_labels:
            raise ValueError("No power labels available in the dataset.")

        self._selected_power_label = self._power_labels[0]

        if self._B_min <= 0.0 <= self._B_max:
            self._selected_B_z_T = 0.0
        else:
            unique_fields = np.unique(self._data["B_z_T"].to_numpy(dtype=float))
            self._selected_B_z_T = float(np.median(unique_fields))

    # -------------------------------------------------------------------------
    # QCoDeS parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """Create QCoDeS parameters for controls, measurements, and stability metrics."""
        self.add_parameter(
            "power_label",
            label="Probe power label",
            unit="",
            get_cmd=self._get_power_label,
            set_cmd=self._set_power_label,
            vals=Enum(*self._power_labels),
        )

        if self._has_numeric_power_axis:
            power_min = float(min(self._label_to_power_pW[label] for label in self._power_labels))
            power_max = float(max(self._label_to_power_pW[label] for label in self._power_labels))
            self.add_parameter(
                "power_pW",
                label="Probe power",
                unit="pW",
                get_cmd=self._get_power_pW,
                set_cmd=self._set_power_pW,
                vals=Numbers(power_min, power_max),
            )
        else:
            self.add_parameter(
                "power_pW",
                label="Probe power",
                unit="pW",
                get_cmd=self._get_power_pW,
            )

        self.add_parameter(
            "B_z_T",
            label="Out-of-plane magnetic field",
            unit="T",
            get_cmd=self._get_B_z_T,
            set_cmd=self._set_B_z_T,
            vals=Numbers(self._B_min, self._B_max),
        )

        self.add_parameter(
            "rho_AP",
            label="Attractive-polaron response",
            unit="1",
            get_cmd=self._get_rho_AP,
        )

        self.add_parameter(
            "rho_AP_mean_across_power",
            label="Mean attractive-polaron response across power",
            unit="1",
            get_cmd=self._get_rho_AP_mean_across_power,
        )

        self.add_parameter(
            "rho_AP_std_across_power",
            label="Std attractive-polaron response across power",
            unit="1",
            get_cmd=self._get_rho_AP_std_across_power,
        )

        self.add_parameter(
            "rho_AP_range_across_power",
            label="Range of attractive-polaron response across power",
            unit="1",
            get_cmd=self._get_rho_AP_range_across_power,
        )

        self.add_parameter(
            "rho_AP_delta_from_power_mean",
            label="Selected-trace response minus cross-power mean",
            unit="1",
            get_cmd=self._get_rho_AP_delta_from_power_mean,
        )

        self.add_parameter(
            "n_power_labels",
            label="Number of available power labels",
            unit="",
            get_cmd=self._get_n_power_labels,
        )

        self.add_parameter(
            "available_power_labels",
            label="Available power labels",
            unit="",
            get_cmd=self._get_available_power_labels,
        )

        self.add_parameter(
            "global_mean_power_std",
            label="Global mean standard deviation across power",
            unit="1",
            get_cmd=self._get_global_mean_power_std,
        )

        self.add_parameter(
            "global_max_power_range",
            label="Global maximum range across power",
            unit="1",
            get_cmd=self._get_global_max_power_range,
        )

        self.add_parameter(
            "global_stability_ratio",
            label="Global power-spread to signal-span ratio",
            unit="1",
            get_cmd=self._get_global_stability_ratio,
        )

        self.add_parameter(
            "stability_summary",
            label="Magnetic readout stability summary",
            unit="",
            get_cmd=self._get_stability_summary,
        )

    # -------------------------------------------------------------------------
    # Setters and getters for independent parameters
    # -------------------------------------------------------------------------

    def _get_power_label(self) -> str:
        """Return the currently selected probe-power label."""
        return self._selected_power_label

    def _set_power_label(self, value: str) -> None:
        """Set the active probe-power label."""
        value = str(value)
        if value not in self._power_labels:
            raise ValueError(
                f"Unknown power_label '{value}'. Allowed values: {self._power_labels}"
            )
        self._selected_power_label = value

    def _get_power_pW(self) -> float:
        """
        Return the numeric power corresponding to the selected label, in pW.
        Returns NaN if the label cannot be parsed numerically.
        """
        return float(self._label_to_power_pW.get(self._selected_power_label, np.nan))

    def _set_power_pW(self, value: float) -> None:
        """
        Set the probe power numerically in pW by selecting the nearest measured
        power label available in the dataset.
        """
        if not self._has_numeric_power_axis:
            raise ValueError(
                "power_pW cannot be set because the dataset power labels are not numerically parseable."
            )

        target = float(value)
        nearest_label = min(
            self._power_labels,
            key=lambda label: abs(self._label_to_power_pW[label] - target),
        )
        self._selected_power_label = nearest_label

    def _get_B_z_T(self) -> float:
        """Return the current out-of-plane magnetic field."""
        return float(self._selected_B_z_T)

    def _set_B_z_T(self, value: float) -> None:
        """Set the current out-of-plane magnetic field."""
        self._selected_B_z_T = float(value)

    # -------------------------------------------------------------------------
    # Measurement interpolation
    # -------------------------------------------------------------------------

    def _interpolate_trace(self, power_label: str, b_value: float) -> float:
        """
        Interpolate rho_AP for a selected power trace at the requested B_z_T.

        The interpolation is linear in B_z_T within the chosen power trace.
        No extrapolation is performed; out-of-range values return NaN.
        """
        if power_label not in self._trace_data:
            return np.nan

        x, y = self._trace_data[power_label]
        if x.size == 0:
            return np.nan

        b_value = float(b_value)

        if x.size == 1:
            return float(y[0]) if np.isclose(b_value, x[0]) else np.nan

        if HAS_SCIPY and power_label in self._trace_interpolators:
            value = self._trace_interpolators[power_label](b_value)
            try:
                return float(np.asarray(value).item())
            except Exception:
                return float(value)

        return float(np.interp(b_value, x, y, left=np.nan, right=np.nan))

    def _get_rho_AP(self) -> float:
        """Return the interpolated attractive-polaron response at the current state."""
        return self._interpolate_trace(self._selected_power_label, self._selected_B_z_T)

    # -------------------------------------------------------------------------
    # Cross-power comparison metrics at the current B field
    # -------------------------------------------------------------------------

    def _values_across_power(self, b_value: Optional[float] = None) -> np.ndarray:
        """
        Evaluate rho_AP at the current or requested field for all available
        power traces and return only finite values.
        """
        b_eval = self._selected_B_z_T if b_value is None else float(b_value)
        values = np.array(
            [self._interpolate_trace(label, b_eval) for label in self._power_labels],
            dtype=float,
        )
        return values[np.isfinite(values)]

    def _get_rho_AP_mean_across_power(self) -> float:
        """Mean rho_AP across all available power traces at the current B_z_T."""
        values = self._values_across_power()
        if values.size == 0:
            return np.nan
        return float(np.mean(values))

    def _get_rho_AP_std_across_power(self) -> float:
        """Standard deviation of rho_AP across power traces at the current B_z_T."""
        values = self._values_across_power()
        if values.size == 0:
            return np.nan
        if values.size == 1:
            return 0.0
        return float(np.std(values, ddof=0))

    def _get_rho_AP_range_across_power(self) -> float:
        """Range of rho_AP across power traces at the current B_z_T."""
        values = self._values_across_power()
        if values.size == 0:
            return np.nan
        if values.size == 1:
            return 0.0
        return float(np.max(values) - np.min(values))

    def _get_rho_AP_delta_from_power_mean(self) -> float:
        """Selected-trace rho_AP minus the cross-power mean at the current B_z_T."""
        selected = self._get_rho_AP()
        mean_value = self._get_rho_AP_mean_across_power()
        if not (np.isfinite(selected) and np.isfinite(mean_value)):
            return np.nan
        return float(selected - mean_value)

    def _get_n_power_labels(self) -> int:
        """Return the number of distinct probe-power labels in the dataset."""
        return int(len(self._power_labels))

    def _get_available_power_labels(self) -> str:
        """Return a comma-separated list of available power labels."""
        return ", ".join(self._power_labels)

    # -------------------------------------------------------------------------
    # Global stability analysis across the dataset
    # -------------------------------------------------------------------------

    def _compute_global_stability_metrics(self) -> Dict[str, Any]:
        """
        Compute dataset-wide cross-power stability metrics.

        The comparison is performed over the common B_z_T overlap region whenever
        possible so that all available power traces can be compared fairly.
        """
        n_labels = len(self._power_labels)
        all_rho = self._data["rho_AP"].to_numpy(dtype=float)
        signal_span = float(np.nanmax(all_rho) - np.nanmin(all_rho)) if all_rho.size else np.nan

        if n_labels <= 1:
            return {
                "global_mean_power_std": 0.0,
                "global_max_power_range": 0.0,
                "global_stability_ratio": 0.0,
                "summary": "Only one probe-power label is available; cross-power stability cannot be assessed.",
            }

        mins = []
        maxs = []
        for label in self._power_labels:
            x, _ = self._trace_data[label]
            if x.size > 0:
                mins.append(float(np.min(x)))
                maxs.append(float(np.max(x)))

        common_min = max(mins) if mins else np.nan
        common_max = min(maxs) if maxs else np.nan

        if np.isfinite(common_min) and np.isfinite(common_max) and common_min <= common_max:
            grid_parts = []
            for label in self._power_labels:
                x, _ = self._trace_data[label]
                part = x[(x >= common_min) & (x <= common_max)]
                if part.size > 0:
                    grid_parts.append(part)

            if grid_parts:
                b_grid = np.unique(np.concatenate(grid_parts))
            else:
                b_grid = np.linspace(common_min, common_max, 101)

            min_required_count = n_labels
        else:
            b_grid = np.unique(self._data["B_z_T"].to_numpy(dtype=float))
            min_required_count = 2

        std_values: List[float] = []
        range_values: List[float] = []

        for b_val in b_grid:
            values = np.array(
                [self._interpolate_trace(label, float(b_val)) for label in self._power_labels],
                dtype=float,
            )
            finite = values[np.isfinite(values)]
            if finite.size >= min_required_count:
                std_values.append(float(np.std(finite, ddof=0)))
                range_values.append(float(np.max(finite) - np.min(finite)))

        if not std_values:
            # Fallback: use any field points with at least two valid traces.
            for b_val in np.unique(self._data["B_z_T"].to_numpy(dtype=float)):
                values = np.array(
                    [self._interpolate_trace(label, float(b_val)) for label in self._power_labels],
                    dtype=float,
                )
                finite = values[np.isfinite(values)]
                if finite.size >= 2:
                    std_values.append(float(np.std(finite, ddof=0)))
                    range_values.append(float(np.max(finite) - np.min(finite)))

        if std_values:
            global_mean_power_std = float(np.mean(std_values))
            global_max_power_range = float(np.max(range_values))
        else:
            global_mean_power_std = np.nan
            global_max_power_range = np.nan

        if np.isfinite(signal_span) and signal_span > 0 and np.isfinite(global_mean_power_std):
            global_stability_ratio = float(global_mean_power_std / signal_span)
        else:
            global_stability_ratio = np.nan

        summary = self._summarize_stability(
            n_labels=n_labels,
            signal_span=signal_span,
            mean_std=global_mean_power_std,
            max_range=global_max_power_range,
        )

        return {
            "global_mean_power_std": global_mean_power_std,
            "global_max_power_range": global_max_power_range,
            "global_stability_ratio": global_stability_ratio,
            "summary": summary,
        }

    @staticmethod
    def _summarize_stability(
        n_labels: int,
        signal_span: float,
        mean_std: float,
        max_range: float,
    ) -> str:
        """
        Convert quantitative cross-power spread metrics into a compact qualitative
        summary of readout stability.
        """
        if n_labels <= 1:
            return "Only one probe-power label is available; cross-power stability cannot be assessed."

        if not (
            np.isfinite(signal_span)
            and signal_span > 0
            and np.isfinite(mean_std)
            and np.isfinite(max_range)
        ):
            return "Cross-power stability could not be evaluated from the available data."

        ratio = float(mean_std / signal_span)
        max_ratio = float(max_range / signal_span)

        if ratio <= 0.02 and max_ratio <= 0.10:
            return (
                "Comparing rho_AP(B_z) traces across the available probe-power labels "
                "indicates a highly stable magnetic readout under low-power optical probing."
            )
        if ratio <= 0.05 and max_ratio <= 0.20:
            return (
                "Comparing rho_AP(B_z) traces across the available probe-power labels "
                "indicates a stable magnetic readout with only modest power dependence."
            )
        if ratio <= 0.10 and max_ratio <= 0.35:
            return (
                "Comparing rho_AP(B_z) traces across the available probe-power labels "
                "indicates noticeable but limited power dependence in the magnetic readout."
            )
        return (
            "Comparing rho_AP(B_z) traces across the available probe-power labels "
            "indicates substantial power dependence in the magnetic readout."
        )

    def _get_global_mean_power_std(self) -> float:
        """Return the dataset-wide mean standard deviation across power traces."""
        return float(self._global_stability_metrics.get("global_mean_power_std", np.nan))

    def _get_global_max_power_range(self) -> float:
        """Return the dataset-wide maximum rho_AP range across power traces."""
        return float(self._global_stability_metrics.get("global_max_power_range", np.nan))

    def _get_global_stability_ratio(self) -> float:
        """Return the mean cross-power spread normalized by the full rho_AP signal span."""
        return float(self._global_stability_metrics.get("global_stability_ratio", np.nan))

    def _get_stability_summary(self) -> str:
        """Return a qualitative summary of cross-power readout stability."""
        return str(self._global_stability_metrics.get("summary", ""))

    # -------------------------------------------------------------------------
    # Identification and snapshot
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """Return the virtual instrument identification dictionary."""
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_34UT2L2YY",
            "serial": "QDB-34UT2L2YY",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """Extend the default QCoDeS snapshot with dataset metadata."""
        try:
            snap = super().snapshot_base(
                update=update,
                params_to_skip_update=params_to_skip_update,
            )
        except TypeError:
            snap = super().snapshot_base(update=update)

        snap["data_file"] = str(self.data_file)
        snap["using_synthetic_data"] = bool(self._using_synthetic_data)
        snap["data_shape"] = tuple(self._data.shape)
        snap["n_power_labels"] = int(len(self._power_labels))
        snap["power_labels"] = list(self._power_labels)
        snap["selected_state"] = {
            "power_label": self._selected_power_label,
            "power_pW": self._get_power_pW(),
            "B_z_T": self._selected_B_z_T,
        }
        snap["global_stability_metrics"] = {
            "global_mean_power_std": self._get_global_mean_power_std(),
            "global_max_power_range": self._get_global_max_power_range(),
            "global_stability_ratio": self._get_global_stability_ratio(),
            "summary": self._get_stability_summary(),
        }
        return snap
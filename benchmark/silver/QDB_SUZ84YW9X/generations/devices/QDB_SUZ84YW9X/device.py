"""
Virtual QCoDeS instrument for QDB-SUZ84YW9X.

The strict packaged CSV contract is one measured point per row with explicit
numeric selectors for the trace family:
- density
- conductivity_proxy
- is_inset
- is_proximity
"""

from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    try:
        from qcodes.instrument import Instrument as DummyBase
    except Exception:
        from qcodes.instrument.instrument import Instrument as DummyBase

from qcodes.validators import Numbers

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False
    interp1d = None


class Device_QDB_SUZ84YW9X(DummyBase):
    DEFAULT_DATA_FILE = '.data/QDB-SUZ84YW9X_Figure 1A.csv'
    CONTRIBUTION_ID = "QDB-SUZ84YW9X"

    TRACE_META: Dict[Tuple[int, int], Dict[str, str]] = {
        (0, 0): {"trace_name": "remote_main", "panel": "main", "condition": "remote"},
        (0, 1): {"trace_name": "proximity_main", "panel": "main", "condition": "proximity"},
        (1, 0): {"trace_name": "remote_inset", "panel": "inset", "condition": "remote"},
        (1, 1): {"trace_name": "proximity_inset", "panel": "inset", "condition": "proximity"},
    }

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        super().__init__(name, **kwargs)
        self.data_file = str(self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE))
        self._param_values = {"density": 0.0, "is_inset": 0.0, "is_proximity": 0.0}
        self._loaded_data: Optional[pd.DataFrame] = None
        self._using_synthetic_data = False
        self._traces: Dict[Tuple[int, int], Dict[str, Any]] = {}
        self._metric_values: Dict[str, float] = {}

        self._prepare_traces()
        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute(path_str: str) -> bool:
        return len(path_str) >= 2 and path_str[1] == ":"

    @staticmethod
    def _golden_root() -> Path:
        return Path(__file__).resolve().parents[3]

    def _resolve_data_file(self, data_file: str) -> Path:
        path_str = str(data_file)
        candidate = Path(path_str)

        if (
            candidate.is_absolute()
            or self._looks_like_windows_absolute(path_str)
            or path_str.startswith("\\\\")
        ):
            return candidate

        return (self._golden_root() / candidate).resolve()

    def _load_dataframe(self, file_path: str) -> Optional[pd.DataFrame]:
        try:
            df = pd.read_csv(file_path, encoding="utf-8-sig")
        except FileNotFoundError as exc:
            raise FileNotFoundError(f"Required packaged data file not found: {file_path}") from exc
        except OSError as exc:
            raise OSError(f"Required packaged data file is unreadable: {file_path}") from exc
        except Exception as exc:
            raise RuntimeError(
                f"Failed to load required packaged data from {file_path}: {exc}"
            ) from exc

        if df.empty:
            raise ValueError(f"CSV file '{file_path}' is empty.")

        return df

    def _generate_fallback_dataframe(self) -> pd.DataFrame:
        rows = []
        for is_inset, is_proximity, x_span, center, width, baseline, depth in [
            (0, 0, (-0.055, 0.055, 601), 0.0004, 0.0065, 0.0034, 0.0030),
            (0, 1, (-0.055, 0.055, 601), 0.0001, 0.0030, 0.0083, 0.0080),
            (1, 0, (0.0002, 0.400954, 601), 0.0004, 0.0026, 0.0023, 0.0019),
            (1, 1, (1.25e-7, 0.084889188, 601), 0.0001, 0.00085, 0.0040, 0.00395),
        ]:
            x = np.linspace(*x_span)
            y = baseline - depth / (1.0 + ((x - center) / width) ** 2)
            trace_name = self.TRACE_META[(is_inset, is_proximity)]["trace_name"]
            panel = self.TRACE_META[(is_inset, is_proximity)]["panel"]
            condition = self.TRACE_META[(is_inset, is_proximity)]["condition"]
            for density, conductivity_proxy in zip(x, y):
                rows.append(
                    {
                        "density": float(density),
                        "conductivity_proxy": float(conductivity_proxy),
                        "is_inset": int(is_inset),
                        "is_proximity": int(is_proximity),
                        "panel": panel,
                        "condition": condition,
                        "trace_name": trace_name,
                    }
                )
        return pd.DataFrame(rows)

    @staticmethod
    def _build_interpolator(x: np.ndarray, y: np.ndarray):
        if HAS_SCIPY:
            return interp1d(
                x, y, kind="linear", bounds_error=False, fill_value=np.nan, assume_sorted=True
            )

        x_min = float(np.min(x))
        x_max = float(np.max(x))

        def _interp(value: float) -> float:
            values = np.atleast_1d(np.asarray(value, dtype=float))
            result = np.full(values.shape, np.nan, dtype=float)
            mask = (values >= x_min) & (values <= x_max)
            if np.any(mask):
                result[mask] = np.interp(values[mask], x, y)
            return float(result[0])

        return _interp

    @staticmethod
    def _linear_crossing(x1: float, y1: float, x2: float, y2: float, target: float) -> float:
        if not np.isfinite([x1, y1, x2, y2, target]).all():
            return np.nan
        if y2 == y1:
            return 0.5 * (x1 + x2)
        return float(x1 + (target - y1) * (x2 - x1) / (y2 - y1))

    def _find_level_crossing(
        self, x: np.ndarray, y: np.ndarray, center_idx: int, target: float, side: str
    ) -> float:
        if side == "left":
            for i in range(center_idx, 0, -1):
                if (y[i - 1] - target) * (y[i] - target) <= 0:
                    return self._linear_crossing(
                        float(x[i - 1]), float(y[i - 1]), float(x[i]), float(y[i]), target
                    )
        else:
            for i in range(center_idx, len(x) - 1):
                if (y[i] - target) * (y[i + 1] - target) <= 0:
                    return self._linear_crossing(
                        float(x[i]), float(y[i]), float(x[i + 1]), float(y[i + 1]), target
                    )
        return np.nan

    def _compute_dip_metrics(self, x: np.ndarray, y: np.ndarray) -> Dict[str, float]:
        dip_idx = int(np.nanargmin(y))
        dip_x = float(x[dip_idx])
        dip_y = float(y[dip_idx])
        baseline = float(np.nanmax(y))
        half_depth = baseline - 0.5 * (baseline - dip_y)
        left_cross = self._find_level_crossing(x, y, dip_idx, half_depth, "left")
        right_cross = self._find_level_crossing(x, y, dip_idx, half_depth, "right")
        return {
            "neutrality_density": dip_x,
            "minimum_conductivity_proxy": dip_y,
            "dip_fwhm": float(right_cross - left_cross)
            if np.isfinite(left_cross) and np.isfinite(right_cross)
            else np.nan,
        }

    def _normalize_dataframe(self, df: pd.DataFrame) -> pd.DataFrame:
        required = ["density", "conductivity_proxy", "is_inset", "is_proximity"]
        missing = [col for col in required if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")

        out = df.copy()
        for col in required:
            out[col] = pd.to_numeric(out[col], errors="coerce")
        out = out.dropna(subset=required)
        out["is_inset"] = out["is_inset"].round().astype(int)
        out["is_proximity"] = out["is_proximity"].round().astype(int)
        return out

    def _prepare_traces(self) -> None:
        self._loaded_data = self._load_dataframe(self.data_file)
        self._using_synthetic_data = False
        df = self._normalize_dataframe(self._loaded_data)

        for key, meta in self.TRACE_META.items():
            trace_df = df[(df["is_inset"] == key[0]) & (df["is_proximity"] == key[1])][
                ["density", "conductivity_proxy"]
            ].copy()
            trace_df = (
                trace_df.groupby("density", as_index=False)
                .agg({"conductivity_proxy": "mean"})
                .sort_values(by="density")
            )
            if len(trace_df) < 2:
                raise RuntimeError(f"Trace {meta['trace_name']} is incomplete.")

            x = trace_df["density"].to_numpy(dtype=float)
            y = trace_df["conductivity_proxy"].to_numpy(dtype=float)
            self._traces[key] = {
                "x": x,
                "y": y,
                "interpolator": self._build_interpolator(x, y),
                "metrics": self._compute_dip_metrics(x, y),
                "trace_name": meta["trace_name"],
            }

        self._density_min = float(min(np.min(trace["x"]) for trace in self._traces.values()))
        self._density_max = float(max(np.max(trace["x"]) for trace in self._traces.values()))
        self._param_values["density"] = float(self._traces[(0, 0)]["metrics"]["neutrality_density"])

        for trace in self._traces.values():
            prefix = trace["trace_name"]
            self._metric_values[f"{prefix}_neutrality_density"] = trace["metrics"][
                "neutrality_density"
            ]
            self._metric_values[f"{prefix}_minimum_conductivity_proxy"] = trace["metrics"][
                "minimum_conductivity_proxy"
            ]
            self._metric_values[f"{prefix}_dip_fwhm"] = trace["metrics"]["dip_fwhm"]

        self._metric_values["main_minimum_conductivity_ratio"] = self._safe_ratio(
            self._metric_values["proximity_main_minimum_conductivity_proxy"],
            self._metric_values["remote_main_minimum_conductivity_proxy"],
        )
        self._metric_values["main_dip_width_ratio"] = self._safe_ratio(
            self._metric_values["proximity_main_dip_fwhm"],
            self._metric_values["remote_main_dip_fwhm"],
        )
        self._metric_values["inset_minimum_conductivity_ratio"] = self._safe_ratio(
            self._metric_values["proximity_inset_minimum_conductivity_proxy"],
            self._metric_values["remote_inset_minimum_conductivity_proxy"],
        )
        self._metric_values["inset_dip_width_ratio"] = self._safe_ratio(
            self._metric_values["proximity_inset_dip_fwhm"],
            self._metric_values["remote_inset_dip_fwhm"],
        )

    @staticmethod
    def _safe_ratio(numerator: float, denominator: float) -> float:
        if not np.isfinite(numerator) or not np.isfinite(denominator) or denominator == 0:
            return np.nan
        return float(numerator / denominator)

    def _selected_key(self) -> Tuple[int, int]:
        return (
            int(round(self._param_values["is_inset"])),
            int(round(self._param_values["is_proximity"])),
        )

    def _selected_trace(self) -> Dict[str, Any]:
        return self._traces[self._selected_key()]

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "density",
            unit="10^12 cm^-2",
            get_cmd=partial(self._get_param, "density"),
            set_cmd=partial(self._set_param, "density"),
            vals=Numbers(self._density_min, self._density_max),
        )
        self.add_parameter(
            "is_inset",
            unit="",
            get_cmd=partial(self._get_param, "is_inset"),
            set_cmd=partial(self._set_param, "is_inset"),
            vals=Numbers(0, 1),
        )
        self.add_parameter(
            "is_proximity",
            unit="",
            get_cmd=partial(self._get_param, "is_proximity"),
            set_cmd=partial(self._set_param, "is_proximity"),
            vals=Numbers(0, 1),
        )
        self.add_parameter("conductivity_proxy", unit="1/Ohm", get_cmd=self._get_conductivity_proxy)
        self.add_parameter(
            "selected_neutrality_density",
            unit="10^12 cm^-2",
            get_cmd=self._get_selected_neutrality_density,
        )
        self.add_parameter(
            "selected_minimum_conductivity_proxy",
            unit="1/Ohm",
            get_cmd=self._get_selected_minimum_conductivity_proxy,
        )
        self.add_parameter(
            "selected_dip_fwhm", unit="10^12 cm^-2", get_cmd=self._get_selected_dip_fwhm
        )
        self.add_parameter(
            "main_minimum_conductivity_ratio",
            unit="",
            get_cmd=partial(self._get_metric, "main_minimum_conductivity_ratio"),
        )
        self.add_parameter(
            "main_dip_width_ratio",
            unit="",
            get_cmd=partial(self._get_metric, "main_dip_width_ratio"),
        )
        self.add_parameter(
            "inset_minimum_conductivity_ratio",
            unit="",
            get_cmd=partial(self._get_metric, "inset_minimum_conductivity_ratio"),
        )
        self.add_parameter(
            "inset_dip_width_ratio",
            unit="",
            get_cmd=partial(self._get_metric, "inset_dip_width_ratio"),
        )

    def _get_param(self, name: str) -> float:
        return float(self._param_values[name])

    def _set_param(self, name: str, value: float) -> None:
        self._param_values[name] = float(value)

    def _get_conductivity_proxy(self) -> float:
        trace = self._selected_trace()
        value = trace["interpolator"](float(self._param_values["density"]))
        return float(np.asarray(value).squeeze())

    def _get_selected_neutrality_density(self) -> float:
        return float(self._selected_trace()["metrics"]["neutrality_density"])

    def _get_selected_minimum_conductivity_proxy(self) -> float:
        return float(self._selected_trace()["metrics"]["minimum_conductivity_proxy"])

    def _get_selected_dip_fwhm(self) -> float:
        return float(self._selected_trace()["metrics"]["dip_fwhm"])

    def _get_metric(self, name: str) -> float:
        return float(self._metric_values[name])

    def get_idn(self) -> Dict[str, str]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self, update: bool = False, params_to_skip_update: Optional[list] = None
    ) -> Dict[str, Any]:
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["using_synthetic_data"] = self._using_synthetic_data
        snap["selected_trace"] = self._selected_trace()["trace_name"]
        snap["trace_lengths"] = {
            trace["trace_name"]: int(len(trace["x"])) for trace in self._traces.values()
        }
        return snap

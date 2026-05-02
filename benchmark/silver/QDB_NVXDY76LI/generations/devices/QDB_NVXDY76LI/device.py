from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, Optional, Sequence

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    from qcodes.instrument import Instrument as DummyBase  # type: ignore[attr-defined,assignment]

from qcodes.validators import Numbers


class Device_QDB_NVXDY76LI(DummyBase):  # type: ignore[misc]
    DEFAULT_DATA_FILE = r".data\QDB-NVXDY76LI_Fig.2a.csv"
    REQUIRED_COLUMNS = ("T_K", "dR_dT_Ohm_per_K")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._T = self._data["T_K"].to_numpy(dtype=float)
        self._dR_dT = self._data["dR_dT_Ohm_per_K"].to_numpy(dtype=float)
        self._current_T = float(self._T[0])
        self._metrics = self._infer_metrics()
        self._setup_parameters()

    def _resolve_data_path(self, data_file: str) -> Path:
        path = Path(str(data_file))
        if path.exists():
            return path
        if not path.is_absolute():
            local = Path.cwd() / path
            if local.exists():
                return local
        return path

    def _load_data(self) -> pd.DataFrame:
        df = pd.read_csv(self.data_file)
        df.columns = [str(col).strip() for col in df.columns]
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")
        df = df.loc[:, list(self.REQUIRED_COLUMNS)].apply(pd.to_numeric, errors="coerce").dropna()
        df = df.groupby("T_K", as_index=False)["dR_dT_Ohm_per_K"].mean().sort_values("T_K")
        if len(df) < 3:
            raise ValueError("Need at least three temperature points")
        return df.reset_index(drop=True)

    def _interp(self, T_K: float) -> float:
        if T_K < float(self._T[0]) or T_K > float(self._T[-1]):
            return float("nan")
        return float(np.interp(T_K, self._T, self._dR_dT))

    def _infer_metrics(self) -> Dict[str, float | int | str]:
        peak_idx = int(np.nanargmax(self._dR_dT))
        peak_val = float(self._dR_dT[peak_idx])
        if not np.isfinite(peak_val) or peak_val <= 0:
            return {
                "peak_temperature_K": float("nan"),
                "peak_dR_dT_Ohm_per_K": float("nan"),
                "transition_leading_edge_K": float("nan"),
                "transition_trailing_edge_K": float("nan"),
                "transition_width_K": float("nan"),
                "transition_detected": 0,
                "transition_behavior": "No dominant positive dR/dT transition peak resolved.",
            }

        half_max = 0.5 * peak_val
        idx = np.where(self._dR_dT >= half_max)[0]
        lead = float(self._T[idx[0]])
        trail = float(self._T[idx[-1]])

        return {
            "peak_temperature_K": float(self._T[peak_idx]),
            "peak_dR_dT_Ohm_per_K": peak_val,
            "transition_leading_edge_K": lead,
            "transition_trailing_edge_K": trail,
            "transition_width_K": float(trail - lead),
            "transition_detected": 1,
            "transition_behavior": (
                f"Dominant positive dR/dT peak near {float(self._T[peak_idx]):.2f} K "
                f"with main half-maximum interval from {lead:.2f} K to {trail:.2f} K."
            ),
        }

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "T_K",
            unit="K",
            get_cmd=lambda: float(self._current_T),
            set_cmd=lambda value: setattr(self, "_current_T", float(value)),
            vals=Numbers(float(self._T.min()), float(self._T.max())),
        )
        self.add_parameter(
            "dR_dT_Ohm_per_K",
            unit="Ohm/K",
            get_cmd=lambda: self._interp(float(self._current_T)),
        )
        for key, unit in (
            ("peak_temperature_K", "K"),
            ("peak_dR_dT_Ohm_per_K", "Ohm/K"),
            ("transition_leading_edge_K", "K"),
            ("transition_trailing_edge_K", "K"),
            ("transition_width_K", "K"),
            ("transition_detected", ""),
            ("transition_behavior", ""),
        ):
            self.add_parameter(key, unit=unit, get_cmd=lambda key=key: self._metrics[key])

    def get_idn(self) -> dict[str, str | None]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-NVXDY76LI",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: Optional[bool] = False,
        params_to_skip_update: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_shape"] = tuple(self._data.shape)
        snap["metrics"] = dict(self._metrics)
        return snap

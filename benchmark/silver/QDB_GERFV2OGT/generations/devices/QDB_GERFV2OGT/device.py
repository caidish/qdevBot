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


class Device_QDB_GERFV2OGT(DummyBase):  # type: ignore[misc]
    DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-GERFV2OGT_Fig_3b.csv"
    REQUIRED_COLUMNS = ("energy", "bin_true_e4", "bin_true_e1")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._energy = self._data["energy"].to_numpy(dtype=float)
        self._e4 = self._data["bin_true_e4"].to_numpy(dtype=float)
        self._e1 = self._data["bin_true_e1"].to_numpy(dtype=float)
        self._crossovers = self._find_crossovers()
        self._state = {
            "energy": 0.0
            if self._energy[0] <= 0.0 <= self._energy[-1]
            else float(np.median(self._energy))
        }
        self._setup_parameters()

    def _resolve_data_path(self, data_file: str) -> Path:
        raw = Path(str(data_file))
        if raw.exists():
            return raw
        if not raw.is_absolute():
            cwd = Path.cwd() / raw
            if cwd.exists():
                return cwd
            local = Path(__file__).resolve().parents[3] / raw
            if local.exists():
                return local
        return raw

    def _load_data(self) -> pd.DataFrame:
        df = pd.read_csv(self.data_file)
        df.columns = [str(col).strip() for col in df.columns]
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")
        df = df.loc[:, list(self.REQUIRED_COLUMNS)].apply(pd.to_numeric, errors="coerce").dropna()
        df = (
            df.groupby("energy", as_index=False)[["bin_true_e4", "bin_true_e1"]]
            .mean()
            .sort_values("energy")
        )
        if len(df) < 2:
            raise ValueError("Need at least two valid energy points")
        return df.reset_index(drop=True)

    def _interp(self, y: np.ndarray) -> float:
        x0 = float(self._state["energy"])
        if x0 < self._energy[0] or x0 > self._energy[-1]:
            return float("nan")
        return float(np.interp(x0, self._energy, y))

    def _find_crossovers(self) -> np.ndarray:
        diff = self._e4 - self._e1
        xs = []
        for i in range(len(diff) - 1):
            d0 = diff[i]
            d1 = diff[i + 1]
            if d0 == 0:
                xs.append(self._energy[i])
            elif d0 * d1 < 0:
                x0, x1 = self._energy[i], self._energy[i + 1]
                xs.append(float(x0 - d0 * (x1 - x0) / (d1 - d0)))
        return np.array(xs, dtype=float)

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "energy",
            unit="eV",
            get_cmd=lambda: float(self._state["energy"]),
            set_cmd=lambda value: self._state.__setitem__("energy", float(value)),
            vals=Numbers(float(self._energy.min()), float(self._energy.max())),
        )
        self.add_parameter("bin_true_e4", unit="a.u.", get_cmd=lambda: self._interp(self._e4))
        self.add_parameter("bin_true_e1", unit="a.u.", get_cmd=lambda: self._interp(self._e1))
        self.add_parameter(
            "trace_difference",
            unit="a.u.",
            get_cmd=lambda: float(self._interp(self._e4) - self._interp(self._e1)),
        )
        self.add_parameter(
            "normalized_asymmetry",
            unit="1",
            get_cmd=self._get_normalized_asymmetry,
        )
        self.add_parameter(
            "crossover_count",
            unit="1",
            get_cmd=lambda: float(len(self._crossovers)),
        )

    def _get_normalized_asymmetry(self) -> float:
        e4 = self._interp(self._e4)
        e1 = self._interp(self._e1)
        denom = abs(e4) + abs(e1)
        if not np.isfinite(denom) or denom == 0:
            return float("nan")
        return float((e4 - e1) / denom)

    def get_idn(self) -> dict[str, str | None]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-GERFV2OGT",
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
        snap["data_columns"] = list(self._data.columns)
        snap["crossover_count"] = int(len(self._crossovers))
        return snap

from __future__ import annotations

from pathlib import Path, PureWindowsPath
from typing import Any, Dict, Optional, Sequence

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    from qcodes.instrument import Instrument as DummyBase  # type: ignore[attr-defined,assignment]


from qcodes.validators import Numbers


class Device_QDB_REHSZJN5Y(DummyBase):  # type: ignore[misc]
    DEFAULT_DATA_FILE = r".data\QDB-REHSZJN5Y_41567_2023_2374_MOESM3_ESM.csv"
    REQUIRED_COLUMNS = ("magnetic_field", "r3_over_r2", "r3_over_r1")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._field = self._data["magnetic_field"].to_numpy(dtype=float)
        self._r32 = self._data["r3_over_r2"].to_numpy(dtype=float)
        self._r31 = self._data["r3_over_r1"].to_numpy(dtype=float)
        self._state = {
            "magnetic_field": float(self._field[np.argmin(np.abs(self._field))]),
        }
        self._setup_parameters()

    def _resolve_data_path(self, data_file: str) -> Path:
        raw = str(data_file)
        candidates = [Path(raw).expanduser()]
        try:
            win = PureWindowsPath(raw)
            candidates.extend(
                [
                    Path(win),
                    Path(win.name),
                    Path.cwd() / win.name,
                    Path(__file__).resolve().parent / win.name,
                    Path(__file__).resolve().parents[3] / win.name,
                ]
            )
        except Exception:
            pass
        for candidate in candidates:
            if candidate.exists():
                return candidate
        return candidates[0]

    def _load_data(self) -> pd.DataFrame:
        df = pd.read_csv(self.data_file)
        df.columns = [str(col).strip() for col in df.columns]
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")
        df = df.loc[:, list(self.REQUIRED_COLUMNS)].apply(pd.to_numeric, errors="coerce").dropna()
        df = (
            df.groupby("magnetic_field", as_index=False)[["r3_over_r2", "r3_over_r1"]]
            .mean()
            .sort_values("magnetic_field")
            .reset_index(drop=True)
        )
        if df.empty:
            raise ValueError("No valid numeric data found in CSV")
        return df

    def _interp(self, y: np.ndarray) -> float:
        x0 = float(self._state["magnetic_field"])
        if x0 < self._field[0] or x0 > self._field[-1]:
            return float("nan")
        return float(np.interp(x0, self._field, y))

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "magnetic_field",
            unit="T",
            get_cmd=lambda: float(self._state["magnetic_field"]),
            set_cmd=lambda value: self._state.__setitem__("magnetic_field", float(value)),
            vals=Numbers(float(self._field.min()), float(self._field.max())),
        )
        self.add_parameter("r3_over_r2", unit="1", get_cmd=lambda: self._interp(self._r32))
        self.add_parameter("r3_over_r1", unit="1", get_cmd=lambda: self._interp(self._r31))
        self.add_parameter(
            "trace_difference",
            unit="1",
            get_cmd=lambda: float(self._interp(self._r31) - self._interp(self._r32)),
        )
        self.add_parameter(
            "mean_ratio",
            unit="1",
            get_cmd=lambda: float(0.5 * (self._interp(self._r31) + self._interp(self._r32))),
        )
        self.add_parameter(
            "r3_over_r2_unity_deviation",
            unit="1",
            get_cmd=lambda: float(self._interp(self._r32) - 1.0),
        )
        self.add_parameter(
            "r3_over_r1_unity_deviation",
            unit="1",
            get_cmd=lambda: float(self._interp(self._r31) - 1.0),
        )

    def get_idn(self) -> dict[str, str | None]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-REHSZJN5Y",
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
        return snap

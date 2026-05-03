from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError:
    from qcodes.instrument import Instrument as DummyBase
    from qcodes.validators import Numbers


class Device_QDB_LYBPPEEDJ(DummyBase):
    DEFAULT_DATA_FILE = r".data\QDB-LYBPPEEDJ_41567_2025_2786_MOESM3_ESM.csv"
    REQUIRED_COLUMNS = ("panel_index", "point_index", "x", "y")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._panel_tables = self._build_panel_tables()
        self._panel_keys = sorted(self._panel_tables)
        self._panel_value = float(self._panel_keys[0])
        self._x_value = float(self._data["x"].min())
        self._setup_parameters()

    def _resolve_data_file(self, data_file: str) -> Path:
        raw = Path(str(data_file))
        if raw.is_absolute():
            return raw
        here = Path(__file__).resolve().parent
        for base in (here, *here.parents):
            if (base / "station.yaml").exists():
                return (base / raw).resolve()
        return (here / raw).resolve()

    def _load_data(self) -> pd.DataFrame:
        df = pd.read_csv(self.data_file)
        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")
        df = df[list(self.REQUIRED_COLUMNS)].copy()
        for col in self.REQUIRED_COLUMNS:
            df[col] = pd.to_numeric(df[col], errors="coerce")
        df = (
            df.dropna(subset=["panel_index", "x", "y"])
            .sort_values(["panel_index", "x", "point_index"])
            .reset_index(drop=True)
        )
        if df.empty:
            raise ValueError("No valid rows in long-form trace table")
        return df

    def _build_panel_tables(self) -> Dict[int, pd.DataFrame]:
        tables: Dict[int, pd.DataFrame] = {}
        for panel_value, group in self._data.groupby("panel_index"):
            panel_key = int(round(float(panel_value)))
            clean = group.sort_values(["x", "point_index"]).reset_index(drop=True)
            tables[panel_key] = clean
        return tables

    def _active_panel_key(self) -> int:
        rounded = int(round(float(self._panel_value)))
        return min(max(rounded, self._panel_keys[0]), self._panel_keys[-1])

    def _active_table(self) -> pd.DataFrame:
        return self._panel_tables[self._active_panel_key()]

    def _set_panel_index(self, value: float) -> None:
        self._panel_value = float(value)

    def _get_panel_index(self) -> float:
        return float(self._active_panel_key())

    def _set_x(self, value: float) -> None:
        self._x_value = float(value)

    def _get_x(self) -> float:
        return float(self._x_value)

    def _interp_y(self) -> float:
        table = self._active_table()
        x = table["x"].to_numpy(dtype=float)
        y = table["y"].to_numpy(dtype=float)
        return float(np.interp(self._x_value, x, y, left=y[0], right=y[-1]))

    def _nearest_row(self) -> pd.Series:
        table = self._active_table()
        idx = int(np.abs(table["x"].to_numpy(dtype=float) - self._x_value).argmin())
        return table.iloc[idx]

    def _setup_parameters(self) -> None:
        global_x_min = float(self._data["x"].min())
        global_x_max = float(self._data["x"].max())
        self.add_parameter(
            "panel_index",
            label="Panel index",
            unit="",
            set_cmd=self._set_panel_index,
            get_cmd=self._get_panel_index,
            vals=Numbers(float(self._panel_keys[0]), float(self._panel_keys[-1])),
        )
        self.add_parameter(
            "x",
            label="Trace x",
            unit="arb. u.",
            set_cmd=self._set_x,
            get_cmd=self._get_x,
            vals=Numbers(global_x_min, global_x_max),
        )
        self.add_parameter("y", label="Trace y", unit="arb. u.", get_cmd=self._interp_y)
        self.add_parameter(
            "point_index",
            label="Nearest point index",
            unit="",
            get_cmd=lambda: float(self._nearest_row()["point_index"]),
        )
        self.add_parameter(
            "points_in_panel",
            label="Points in active panel",
            unit="",
            get_cmd=lambda: float(len(self._active_table())),
        )
        self.add_parameter(
            "x_min",
            label="Active-panel x min",
            unit="arb. u.",
            get_cmd=lambda: float(self._active_table()["x"].min()),
        )
        self.add_parameter(
            "x_max",
            label="Active-panel x max",
            unit="arb. u.",
            get_cmd=lambda: float(self._active_table()["x"].max()),
        )

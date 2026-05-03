from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd

from qcodes.instrument import Instrument

from qcodes.validators import Numbers


class Device_QDB_NNZ2WEVP6(Instrument):
    DEFAULT_DATA_FILE = r".data\QDB-NNZ2WEVP6_Sheet1.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._data = pd.read_csv(self.data_file)
        for column in ["primary_axis", "secondary_axis", "resistance"]:
            self._data[column] = pd.to_numeric(self._data[column], errors="coerce")
        self._data = self._data.dropna().reset_index(drop=True)
        self._points = self._data[["primary_axis", "secondary_axis"]].to_numpy(dtype=float)
        self._values = self._data["resistance"].to_numpy(dtype=float)
        self._lookup = {
            (round(float(px), 12), round(float(py), 12)): float(val)
            for px, py, val in self._data[
                ["primary_axis", "secondary_axis", "resistance"]
            ].itertuples(index=False)
        }

        self._primary_axis = float(self._data["primary_axis"].iloc[0])
        self._secondary_axis = float(self._data["secondary_axis"].iloc[0])
        self._primary_min = float(self._data["primary_axis"].min())
        self._primary_max = float(self._data["primary_axis"].max())
        self._secondary_min = float(self._data["secondary_axis"].min())
        self._secondary_max = float(self._data["secondary_axis"].max())

        self.add_parameter(
            "primary_axis",
            unit="V",
            set_cmd=self._set_primary_axis,
            get_cmd=self._get_primary_axis,
            vals=Numbers(self._primary_min, self._primary_max),
        )
        self.add_parameter(
            "secondary_axis",
            unit="V",
            set_cmd=self._set_secondary_axis,
            get_cmd=self._get_secondary_axis,
            vals=Numbers(self._secondary_min, self._secondary_max),
        )
        self.add_parameter("resistance", unit="Ohm", get_cmd=self._get_resistance)

        # Compatibility aliases.
        self.add_parameter(
            "axis_0", unit="V", set_cmd=self._set_primary_axis, get_cmd=self._get_primary_axis
        )
        self.add_parameter(
            "primary_setpoint",
            unit="V",
            set_cmd=self._set_primary_axis,
            get_cmd=self._get_primary_axis,
        )
        self.add_parameter(
            "secondary_setpoint",
            unit="V",
            set_cmd=self._set_secondary_axis,
            get_cmd=self._get_secondary_axis,
        )
        self.add_parameter(
            "selector_setpoint",
            unit="V",
            set_cmd=self._set_secondary_axis,
            get_cmd=self._get_secondary_axis,
        )
        self.add_parameter("resistance_nearest", unit="Ohm", get_cmd=self._get_resistance)

    def _resolve_data_file(self, data_file: str) -> Path:
        path = Path(str(data_file))
        if path.exists():
            return path
        module_dir = Path(__file__).resolve().parent
        for base in [Path.cwd(), module_dir, *module_dir.parents]:
            candidate = (base / path).resolve()
            if candidate.exists():
                return candidate
        return path

    def _set_primary_axis(self, value: float) -> None:
        self._primary_axis = float(value)

    def _get_primary_axis(self) -> float:
        return float(self._primary_axis)

    def _set_secondary_axis(self, value: float) -> None:
        self._secondary_axis = float(value)

    def _get_secondary_axis(self) -> float:
        return float(self._secondary_axis)

    def _get_resistance(self) -> float:
        key = (round(self._primary_axis, 12), round(self._secondary_axis, 12))
        if key in self._lookup:
            return self._lookup[key]
        deltas = self._points - np.array([[self._primary_axis, self._secondary_axis]], dtype=float)
        index = int(np.argmin(np.sum(deltas * deltas, axis=1)))
        return float(self._values[index])

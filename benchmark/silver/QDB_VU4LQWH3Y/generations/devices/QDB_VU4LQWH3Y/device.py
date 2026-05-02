from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd

from qcodes.instrument import Instrument

from qcodes.validators import Numbers


class Device_QDB_VU4LQWH3Y(Instrument):
    DEFAULT_DATA_FILE = r".data\QDB-VU4LQWH3Y_edfig7a.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._data = pd.read_csv(self.data_file)
        for column in ["row_index", "column_index", "matrix_value"]:
            self._data[column] = pd.to_numeric(self._data[column], errors="coerce")
        self._data = self._data.dropna().reset_index(drop=True)
        self._points = self._data[["row_index", "column_index"]].to_numpy(dtype=float)
        self._values = self._data["matrix_value"].to_numpy(dtype=float)
        self._lookup = {
            (round(float(rx), 12), round(float(cx), 12)): float(val)
            for rx, cx, val in self._data[["row_index", "column_index", "matrix_value"]].itertuples(
                index=False
            )
        }

        self._row_index = float(self._data["row_index"].iloc[0])
        self._column_index = float(self._data["column_index"].iloc[0])
        self._row_min = float(self._data["row_index"].min())
        self._row_max = float(self._data["row_index"].max())
        self._column_min = float(self._data["column_index"].min())
        self._column_max = float(self._data["column_index"].max())

        self.add_parameter(
            "row_index",
            unit="index",
            set_cmd=self._set_row_index,
            get_cmd=self._get_row_index,
            vals=Numbers(self._row_min, self._row_max),
        )
        self.add_parameter(
            "column_index",
            unit="index",
            set_cmd=self._set_column_index,
            get_cmd=self._get_column_index,
            vals=Numbers(self._column_min, self._column_max),
        )
        self.add_parameter("matrix_value", unit="%", get_cmd=self._get_matrix_value)

        self.add_parameter(
            "nu_index",
            unit="index",
            set_cmd=self._set_row_index,
            get_cmd=self._get_row_index,
        )
        self.add_parameter(
            "d_over_eps0_index",
            unit="index",
            set_cmd=self._set_column_index,
            get_cmd=self._get_column_index,
        )
        self.add_parameter("rmcd_contrast", unit="%", get_cmd=self._get_matrix_value)

        # Compatibility aliases.
        self.add_parameter(
            "column_coordinate",
            unit="index",
            set_cmd=self._set_column_index,
            get_cmd=self._get_column_index,
        )
        self.add_parameter("nearest_matrix_value", unit="%", get_cmd=self._get_matrix_value)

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

    def _set_row_index(self, value: float) -> None:
        self._row_index = float(value)

    def _get_row_index(self) -> float:
        return float(self._row_index)

    def _set_column_index(self, value: float) -> None:
        self._column_index = float(value)

    def _get_column_index(self) -> float:
        return float(self._column_index)

    def _get_matrix_value(self) -> float:
        key = (round(self._row_index, 12), round(self._column_index, 12))
        if key in self._lookup:
            return self._lookup[key]
        deltas = self._points - np.array([[self._row_index, self._column_index]], dtype=float)
        index = int(np.argmin(np.sum(deltas * deltas, axis=1)))
        return float(self._values[index])

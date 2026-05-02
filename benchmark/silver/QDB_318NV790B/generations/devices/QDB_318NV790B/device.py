from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd

from qcodes.instrument import Instrument

from qcodes.validators import Numbers


class Device_QDB_318NV790B(Instrument):
    DEFAULT_DATA_FILE = r".data\QDB-318NV790B_Fig1b.csv"

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._data = pd.read_csv(self.data_file)
        for column in ["channel_width_um", "temperature_K", "mean_free_path_um"]:
            self._data[column] = pd.to_numeric(self._data[column], errors="coerce")
        self._data = self._data.dropna().reset_index(drop=True)

        self._widths = np.sort(self._data["channel_width_um"].unique().astype(float))
        self._series = {}
        for width in self._widths:
            sub = self._data[self._data["channel_width_um"] == width].copy()
            order = np.argsort(np.asarray(sub["temperature_K"], dtype=float), kind="mergesort")
            self._series[float(width)] = (
                np.asarray(sub["temperature_K"], dtype=float)[order],
                np.asarray(sub["mean_free_path_um"], dtype=float)[order],
            )

        self._channel_width_um = float(self._widths[0])
        self._temperature_K = float(self._data["temperature_K"].iloc[0])

        self.add_parameter(
            "channel_width_um",
            unit="um",
            set_cmd=self._set_channel_width_um,
            get_cmd=self._get_channel_width_um,
            vals=Numbers(float(self._widths.min()), float(self._widths.max())),
        )
        self.add_parameter(
            "temperature_K",
            unit="K",
            set_cmd=self._set_temperature_K,
            get_cmd=self._get_temperature_K,
            vals=Numbers(
                float(self._data["temperature_K"].min()), float(self._data["temperature_K"].max())
            ),
        )
        self.add_parameter("mean_free_path_um", unit="um", get_cmd=self._get_mean_free_path_um)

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

    def _set_channel_width_um(self, value: float) -> None:
        self._channel_width_um = float(value)

    def _get_channel_width_um(self) -> float:
        return float(self._channel_width_um)

    def _set_temperature_K(self, value: float) -> None:
        self._temperature_K = float(value)

    def _get_temperature_K(self) -> float:
        return float(self._temperature_K)

    def _get_mean_free_path_um(self) -> float:
        width = float(self._widths[np.argmin(np.abs(self._widths - self._channel_width_um))])
        temperatures, mfp = self._series[width]
        if self._temperature_K < temperatures.min() or self._temperature_K > temperatures.max():
            return float("nan")
        return float(np.interp(self._temperature_K, temperatures, mfp))

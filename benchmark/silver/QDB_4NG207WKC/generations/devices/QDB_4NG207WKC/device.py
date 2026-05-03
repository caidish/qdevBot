from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, Optional, Sequence

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    from qcodes.instrument import Instrument as DummyBase  # type: ignore[attr-defined,assignment]

from qcodes.validators import Numbers

try:
    from scipy.interpolate import RegularGridInterpolator

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_4NG207WKC(DummyBase):  # type: ignore[misc]
    DEFAULT_DATA_FILE = r"D:\qdevbench\.data\QDB-4NG207WKC_averaged_conductivity.csv"
    REQUIRED_COLUMNS = (
        "gate_voltage",
        "carrier_density",
        "temperature",
        "averaged_conductivity",
    )

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._prepare_arrays()
        self._state = {
            "gate_voltage": 0.0,
            "carrier_density": float(np.interp(0.0, self._gate_values, self._density_by_gate)),
            "temperature": float(self._temperature_values[0]),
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
        if df.empty:
            raise ValueError("No valid numeric data found in CSV")
        return (
            df.groupby(["temperature", "gate_voltage", "carrier_density"], as_index=False)[
                "averaged_conductivity"
            ]
            .mean()
            .sort_values(by=["temperature", "gate_voltage"])
            .reset_index(drop=True)
        )

    def _prepare_arrays(self) -> None:
        self._gate_values = np.array(
            sorted(float(x) for x in self._data["gate_voltage"].unique()), dtype=float
        )
        self._temperature_values = np.array(
            sorted(float(x) for x in self._data["temperature"].unique()), dtype=float
        )
        pivot = self._data.pivot(
            index="temperature", columns="gate_voltage", values="averaged_conductivity"
        )
        pivot = pivot.sort_index().sort_index(axis=1)
        self._grid = pivot.to_numpy(dtype=float)
        if pivot.shape != (len(self._temperature_values), len(self._gate_values)):
            raise ValueError("CSV does not form a complete temperature x gate grid")
        density_by_gate = self._data.groupby("gate_voltage", as_index=False)[
            "carrier_density"
        ].mean()
        density_by_gate = density_by_gate.set_index("gate_voltage").reindex(self._gate_values)
        self._density_by_gate = density_by_gate["carrier_density"].to_numpy(dtype=float)
        self._trace_labels = {
            float(temp): f"avg_{int(temp)}K" if float(temp).is_integer() else f"avg_{temp:g}K"
            for temp in self._temperature_values
        }
        self._trace_values = {
            self._trace_labels[float(temp)]: pivot.loc[float(temp)].to_numpy(dtype=float)
            for temp in self._temperature_values
        }
        self._interp2d = None
        if HAS_SCIPY:
            self._interp2d = RegularGridInterpolator(  # type: ignore[misc]
                (self._temperature_values, self._gate_values),
                self._grid,
                bounds_error=False,
                fill_value=np.nan,
            )

    def _interp_gate_trace(self, values: np.ndarray, gate_voltage: float) -> float:
        if gate_voltage < self._gate_values[0] or gate_voltage > self._gate_values[-1]:
            return float("nan")
        return float(np.interp(gate_voltage, self._gate_values, values))

    def _interp_density(self, gate_voltage: float) -> float:
        if gate_voltage < self._gate_values[0] or gate_voltage > self._gate_values[-1]:
            return float("nan")
        return float(np.interp(gate_voltage, self._gate_values, self._density_by_gate))

    def _interp_gate(self, carrier_density: float) -> float:
        x = self._density_by_gate
        if carrier_density < x.min() or carrier_density > x.max():
            return float("nan")
        return float(np.interp(carrier_density, x, self._gate_values))

    def _interp_conductivity(self, gate_voltage: float, temperature: float) -> float:
        if self._interp2d is not None:
            value = float(self._interp2d((temperature, gate_voltage)))
            if np.isfinite(value):
                return value
        if temperature < self._temperature_values[0] or temperature > self._temperature_values[-1]:
            return float("nan")
        values_at_gate = np.array(
            [
                self._interp_gate_trace(
                    self._trace_values[self._trace_labels[float(temp)]], gate_voltage
                )
                for temp in self._temperature_values
            ],
            dtype=float,
        )
        if not np.isfinite(values_at_gate).all():
            return float("nan")
        return float(np.interp(temperature, self._temperature_values, values_at_gate))

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "gate_voltage",
            unit="V",
            get_cmd=lambda: float(self._state["gate_voltage"]),
            set_cmd=self._set_gate_voltage,
            vals=Numbers(float(self._gate_values.min()), float(self._gate_values.max())),
        )
        self.add_parameter(
            "carrier_density",
            unit="10^12 cm^-2",
            get_cmd=lambda: float(self._state["carrier_density"]),
            set_cmd=self._set_carrier_density,
            vals=Numbers(float(self._density_by_gate.min()), float(self._density_by_gate.max())),
        )
        self.add_parameter(
            "temperature",
            unit="K",
            get_cmd=lambda: float(self._state["temperature"]),
            set_cmd=lambda value: self._state.__setitem__("temperature", float(value)),
            vals=Numbers(
                float(self._temperature_values.min()), float(self._temperature_values.max())
            ),
        )
        self.add_parameter(
            "averaged_conductivity",
            unit="S",
            get_cmd=lambda: self._interp_conductivity(
                float(self._state["gate_voltage"]), float(self._state["temperature"])
            ),
        )
        for label, values in self._trace_values.items():
            self.add_parameter(
                re.sub(r"[^0-9A-Za-z_]+", "_", label).strip("_"),
                unit="S",
                get_cmd=lambda vals=values: self._interp_gate_trace(
                    vals, float(self._state["gate_voltage"])
                ),
            )

    def _set_gate_voltage(self, value: float) -> None:
        gate = float(value)
        self._state["gate_voltage"] = gate
        density = self._interp_density(gate)
        if np.isfinite(density):
            self._state["carrier_density"] = density

    def _set_carrier_density(self, value: float) -> None:
        density = float(value)
        gate = self._interp_gate(density)
        if not np.isfinite(gate):
            raise ValueError("carrier_density is outside the tabulated range")
        self._state["carrier_density"] = density
        self._state["gate_voltage"] = gate

    def get_idn(self) -> dict[str, str | None]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-4NG207WKC",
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
        snap["temperatures_K"] = [float(x) for x in self._temperature_values.tolist()]
        return snap

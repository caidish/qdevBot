from __future__ import annotations

from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument import Instrument
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


class Device_QDB_HQKZU5K89(Instrument):
    DEFAULT_DATA_FILE = r".data\QDB-HQKZU5K89_Figure 3b.csv"
    REQUIRED_COLUMNS = ("L", "L_err", "U", "U_err")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_file(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._inverse_l = float(self._data["inverse_L"].iloc[0])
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

        work = df.copy()
        for col in work.columns:
            work[col] = pd.to_numeric(work[col], errors="coerce")

        work = work.dropna(subset=["L", "U"]).copy()
        if work.empty:
            raise ValueError("No valid rows in Figure 3b table")

        if "sample_index" not in work.columns:
            work["sample_index"] = np.arange(len(work), dtype=float)

        work = work[work["L"] > 0].copy()
        work["inverse_L"] = 1.0 / work["L"]

        if "inverse_L_err" not in work.columns or bool(pd.isna(work["inverse_L_err"]).all()):
            work["inverse_L_err"] = np.abs(work["L_err"]) / np.square(work["L"])

        work = work.loc[
            :, ["sample_index", "L", "L_err", "inverse_L", "inverse_L_err", "U", "U_err"]
        ].copy()
        work = work.sort_values("inverse_L").reset_index(drop=True)
        return work

    def _set_inverse_l(self, value: float) -> None:
        self._inverse_l = float(value)

    def _interp(self, column: str) -> float:
        x = self._data["inverse_L"].to_numpy(dtype=float)
        y = self._data[column].to_numpy(dtype=float)
        if len(x) == 1:
            return float(y[0])
        return float(np.interp(self._inverse_l, x, y))

    def _setup_parameters(self) -> None:
        inverse_min = float(self._data["inverse_L"].min())
        inverse_max = float(self._data["inverse_L"].max())
        self.add_parameter(
            "inverse_L",
            label="Inverse length",
            unit="1/nm",
            set_cmd=self._set_inverse_l,
            get_cmd=lambda: float(self._inverse_l),
            vals=Numbers(inverse_min, inverse_max),
        )
        self.add_parameter("L", label="Length", unit="nm", get_cmd=lambda: self._interp("L"))
        self.add_parameter(
            "L_err",
            label="Length error",
            unit="nm",
            get_cmd=lambda: self._interp("L_err"),
        )
        self.add_parameter(
            "inverse_L_err",
            label="Inverse length error",
            unit="1/nm",
            get_cmd=lambda: self._interp("inverse_L_err"),
        )
        self.add_parameter("U", label="Energy scale", unit="meV", get_cmd=lambda: self._interp("U"))
        self.add_parameter(
            "U_err",
            label="Energy scale error",
            unit="meV",
            get_cmd=lambda: self._interp("U_err"),
        )
        self.add_parameter(
            "n_samples", label="Number of samples", unit="", get_cmd=lambda: float(len(self._data))
        )
        self.add_parameter(
            "l_min", label="Minimum length", unit="nm", get_cmd=lambda: float(self._data["L"].min())
        )
        self.add_parameter(
            "l_max", label="Maximum length", unit="nm", get_cmd=lambda: float(self._data["L"].max())
        )
        self.add_parameter(
            "inverse_l_min",
            label="Minimum inverse length",
            unit="1/nm",
            get_cmd=lambda: float(self._data["inverse_L"].min()),
        )
        self.add_parameter(
            "inverse_l_max",
            label="Maximum inverse length",
            unit="1/nm",
            get_cmd=lambda: float(self._data["inverse_L"].max()),
        )
        self.add_parameter(
            "u_min", label="Minimum U", unit="meV", get_cmd=lambda: float(self._data["U"].min())
        )
        self.add_parameter(
            "u_max", label="Maximum U", unit="meV", get_cmd=lambda: float(self._data["U"].max())
        )

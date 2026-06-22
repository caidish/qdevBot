from __future__ import annotations

from functools import partial
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
except Exception:
    from qcodes.instrument import Instrument as DummyBase  # type: ignore[attr-defined,assignment]

from qcodes.validators import Numbers


class Device_QDB_2LXECTRRD(DummyBase):  # type: ignore[misc]
    DEFAULT_DATA_FILE = r".data\QDB-2LXECTRRD_Fig. 1f.csv"
    REQUIRED_COLUMNS = ("ne", "d_delta_B_dne", "d_kappa_dne")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        super().__init__(name, **kwargs)
        self.data_file = self._resolve_data_path(data_file or self.DEFAULT_DATA_FILE)
        self._data = self._load_data()
        self._ne = self._data["ne"].to_numpy(dtype=float)
        self._ddb = self._data["d_delta_B_dne"].to_numpy(dtype=float)
        self._dk = self._data["d_kappa_dne"].to_numpy(dtype=float)
        spacing = np.diff(self._ne)
        base_tol = max(float(np.median(spacing[spacing > 0])) * 5.0, 0.01)
        self._state = {"ne": float(self._ne[0]), "transition_tolerance": base_tol}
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
        df = df.groupby("ne", as_index=False).mean(numeric_only=True).sort_values("ne")
        if len(df) < 5:
            raise ValueError("Need at least five density points")
        return df.reset_index(drop=True)

    def _interp(self, values: np.ndarray, ne: float) -> float:
        if ne < float(self._ne[0]) or ne > float(self._ne[-1]):
            return float("nan")
        return float(np.interp(ne, self._ne, values))

    @staticmethod
    def _feature_score(values: np.ndarray) -> np.ndarray:
        mag = np.abs(values)
        scale = float(np.nanmax(mag)) if mag.size else 0.0
        return mag / scale if scale > 0 else np.zeros_like(mag)

    def _peak_indices(self, score: np.ndarray) -> List[int]:
        peaks: List[int] = []
        if len(score) < 3:
            return peaks
        threshold = max(0.35 * float(np.nanmax(score)), 0.25)
        for i in range(1, len(score) - 1):
            if score[i] >= threshold and score[i] >= score[i - 1] and score[i] >= score[i + 1]:
                peaks.append(i)
        if not peaks:
            peaks = list(np.argsort(score)[-3:][::-1])
        return peaks

    def _candidate_transitions(self) -> List[Dict[str, float]]:
        tol = float(self._state["transition_tolerance"])
        score1 = self._feature_score(self._ddb)
        score2 = self._feature_score(self._dk)
        p1 = self._peak_indices(score1)
        p2 = self._peak_indices(score2)
        candidates: List[Dict[str, float]] = []
        used2: set[int] = set()

        for i in sorted(p1, key=lambda idx: score1[idx], reverse=True):
            matches = [j for j in p2 if j not in used2 and abs(self._ne[j] - self._ne[i]) <= tol]
            if not matches:
                continue
            j = max(matches, key=lambda idx: score2[idx])
            used2.add(j)
            candidates.append(
                {
                    "density": float(0.5 * (self._ne[i] + self._ne[j])),
                    "score": float(score1[i] + score2[j]),
                }
            )

        singles = [{"density": float(self._ne[i]), "score": float(score1[i])} for i in p1]
        singles += [{"density": float(self._ne[j]), "score": float(score2[j])} for j in p2]
        singles.sort(key=lambda item: item["score"], reverse=True)
        for cand in singles:
            if not any(
                abs(cand["density"] - existing["density"]) <= tol for existing in candidates
            ):
                candidates.append(cand)

        candidates.sort(key=lambda item: item["score"], reverse=True)
        return candidates[:3]

    def _candidate_value(self, rank: int, key: str) -> float:
        candidates = self._candidate_transitions()
        idx = rank - 1
        if 0 <= idx < len(candidates):
            return float(candidates[idx][key])
        return float("nan")

    def _nearest_transition_density(self) -> float:
        candidates = self._candidate_transitions()
        if not candidates:
            return float("nan")
        ne = float(self._state["ne"])
        return float(min(candidates, key=lambda item: abs(item["density"] - ne))["density"])

    def _distance_to_nearest_transition(self) -> float:
        nearest = self._nearest_transition_density()
        if not np.isfinite(nearest):
            return float("nan")
        return abs(float(self._state["ne"]) - nearest)

    def _setup_parameters(self) -> None:
        self.add_parameter(
            "ne",
            unit="10^12 cm^-2",
            get_cmd=lambda: float(self._state["ne"]),
            set_cmd=lambda value: self._state.__setitem__("ne", float(value)),
            vals=Numbers(float(self._ne.min()), float(self._ne.max())),
        )
        self.add_parameter(
            "transition_tolerance",
            unit="10^12 cm^-2",
            get_cmd=lambda: float(self._state["transition_tolerance"]),
            set_cmd=lambda value: self._state.__setitem__("transition_tolerance", float(value)),
            vals=Numbers(0.0, float(self._ne.max() - self._ne.min())),
        )
        self.add_parameter(
            "d_delta_B_dne",
            unit="nT / (10^12 cm^-2)",
            get_cmd=lambda: self._interp(self._ddb, float(self._state["ne"])),
        )
        self.add_parameter(
            "d_kappa_dne",
            unit="eV*A_uc / (10^12 cm^-2)",
            get_cmd=lambda: self._interp(self._dk, float(self._state["ne"])),
        )
        self.add_parameter(
            "d_delta_B_dne_feature_score",
            unit="arb.",
            get_cmd=lambda: self._interp(self._feature_score(self._ddb), float(self._state["ne"])),
        )
        self.add_parameter(
            "d_kappa_dne_feature_score",
            unit="arb.",
            get_cmd=lambda: self._interp(self._feature_score(self._dk), float(self._state["ne"])),
        )
        self.add_parameter(
            "candidate_transition_count",
            unit="",
            get_cmd=lambda: len(self._candidate_transitions()),
        )
        for rank in (1, 2, 3):
            self.add_parameter(
                f"candidate_transition_density_{rank}",
                unit="10^12 cm^-2",
                get_cmd=partial(self._candidate_value, rank, "density"),
            )
            self.add_parameter(
                f"candidate_transition_score_{rank}",
                unit="arb.",
                get_cmd=partial(self._candidate_value, rank, "score"),
            )
        self.add_parameter(
            "nearest_transition_density",
            unit="10^12 cm^-2",
            get_cmd=self._nearest_transition_density,
        )
        self.add_parameter(
            "distance_to_nearest_transition",
            unit="10^12 cm^-2",
            get_cmd=self._distance_to_nearest_transition,
        )

    def get_idn(self) -> Dict[str, str]:
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": "QDB-2LXECTRRD",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self, update: bool = False, params_to_skip_update: Optional[List[str]] = None
    ) -> Dict[str, Any]:
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_shape"] = tuple(self._data.shape)
        snap["candidate_transitions"] = self._candidate_transitions()
        return snap

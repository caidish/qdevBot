"""
Auto-generated QCoDeS virtual instrument for QDB-OEB8J0O9G.

This device exposes the selected L=5 site-resolved comparison data from a CSV
dataset with columns:
    - Site
    - L=5 EXP
    - L=5 ED
    - Theory

The instrument provides:
    - a controllable site coordinate
    - selectable interpolation mode for between-site queries
    - direct access to experimental, ED, and Theory values
    - derived difference metrics
    - qualitative site-wise and global comparison summaries
"""

from __future__ import annotations

import re
import warnings
from functools import partial
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Bool, Enum, Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc


class Device_QDB_OEB8J0O9G(DummyBase):
    """
    Virtual QCoDeS instrument for the site-resolved L=5 Olympicene comparison data.

    The CSV is treated as a 1D site-indexed dataset. The independent parameter is
    `site`, and the dependent parameters are interpolated from the three measured
    or computed traces:
        - L=5 EXP
        - L=5 ED
        - Theory

    Additional derived parameters provide convenient comparisons between the traces,
    including signed differences, absolute differences, peak-site metrics, average
    agreement metrics, and qualitative text summaries.
    """

    CONTRIBUTION_ID = "QDB-OEB8J0O9G"
    DEFAULT_DATA_FILE = r".data\QDB-OEB8J0O9G_e_DATA-FILE.csv"

    SITE_COLUMN = "Site"
    DATA_COLUMNS = ("L=5 EXP", "L=5 ED", "Theory")
    REQUIRED_COLUMNS = (SITE_COLUMN,) + DATA_COLUMNS

    ZERO_ATOL = 1e-3

    def __init__(
        self,
        name: str,
        data_file: Optional[str] = None,
        interpolation_mode: str = "linear",
        **kwargs: Any,
    ) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional CSV path. If omitted, the default contribution path
                is used.
            interpolation_mode: Either "linear" or "nearest".
            **kwargs: Forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self._requested_data_file = data_file or self.DEFAULT_DATA_FILE
        self.data_file = self._resolve_data_path(self._requested_data_file)

        self._load_error: Optional[str] = None
        self._using_fallback_data: bool = False
        self._data_loaded: bool = False

        self._data = self._load_data()
        self._refresh_cached_data()

        self._current_site = float(self._site_values[0]) if len(self._site_values) else 1.0
        self._interpolation_mode = "linear"
        self._set_interpolation_mode(interpolation_mode)

        self._metrics: Dict[str, Any] = {}
        self._refresh_global_metrics()

        self._setup_parameters()

    @staticmethod
    def _looks_like_windows_absolute(path_string: str) -> bool:
        """Return True if a path looks like a Windows absolute path."""
        return bool(re.match(r"^[A-Za-z]:[\\/]", path_string))

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve the requested data file path.

        Windows-style absolute paths are preserved even on non-Windows hosts.
        Relative paths are resolved relative to the current file.
        """
        path_string = str(data_file)

        if self._looks_like_windows_absolute(path_string):
            return Path(path_string)

        path = Path(path_string).expanduser()
        if path.is_absolute():
            return path

        cwd_candidate = (Path.cwd() / path).resolve()
        if cwd_candidate.exists():
            return cwd_candidate

        return (Path(__file__).resolve().parent / path).resolve()

    @staticmethod
    def _normalize_header(header: str) -> str:
        """
        Normalize a CSV header for robust matching.

        Example:
            " L=5 EXP " -> "l5exp"
        """
        return "".join(ch.lower() for ch in str(header).strip() if ch.isalnum())

    def _create_fallback_dataframe(self) -> pd.DataFrame:
        """
        Create a minimal embedded fallback dataset.

        This uses the sample rows supplied with the contribution description so that
        the instrument remains functional even if the source CSV is unavailable.
        """
        return pd.DataFrame(
            [
                {"Site": 1, "L=5 EXP": 0.64944, "L=5 ED": 0.75082, "Theory": 0.63224},
                {"Site": 2, "L=5 EXP": 0.0, "L=5 ED": 0.0, "Theory": 0.00968},
                {"Site": 3, "L=5 EXP": 1.0, "L=5 ED": 1.0, "Theory": 0.58911},
            ]
        )

    def _prepare_data(self, dataframe: pd.DataFrame) -> pd.DataFrame:
        """
        Clean, validate, and standardize the loaded CSV data.

        Returns:
            A sorted dataframe containing only the required columns.

        Raises:
            ValueError: If the dataframe cannot be cleaned into the required format.
        """
        df = dataframe.copy()
        df.columns = [str(col).strip() for col in df.columns]

        expected_map = {
            self._normalize_header(self.SITE_COLUMN): self.SITE_COLUMN,
            self._normalize_header("L=5 EXP"): "L=5 EXP",
            self._normalize_header("L=5 ED"): "L=5 ED",
            self._normalize_header("Theory"): "Theory",
        }

        rename_map: Dict[str, str] = {}
        for col in df.columns:
            normalized = self._normalize_header(col)
            if normalized in expected_map:
                rename_map[col] = expected_map[normalized]
        df = df.rename(columns=rename_map)

        missing = [col for col in self.REQUIRED_COLUMNS if col not in df.columns]
        if missing:
            raise ValueError(f"Missing required columns: {missing}")

        for col in self.REQUIRED_COLUMNS:
            df[col] = pd.to_numeric(df[col], errors="coerce")

        df = df[list(self.REQUIRED_COLUMNS)]
        df = df.dropna(subset=[self.SITE_COLUMN])
        df = df.dropna(subset=list(self.DATA_COLUMNS), how="all")

        if df.empty:
            raise ValueError("No valid rows found after numeric conversion and NaN filtering.")

        # Average duplicate site entries if present.
        df = df.groupby(self.SITE_COLUMN, as_index=False).mean()
        df = df.sort_values(self.SITE_COLUMN, kind="mergesort").reset_index(drop=True)

        if df.empty:
            raise ValueError("Prepared dataframe is empty after grouping.")

        return df

    def _load_data(self) -> pd.DataFrame:
        """
        Load the CSV data and fall back to embedded sample data if needed.
        """
        try:
            raw_df = pd.read_csv(self.data_file)
            prepared_df = self._prepare_data(raw_df)
            self._data_loaded = True
            self._using_fallback_data = False
            self._load_error = None
            return prepared_df
        except Exception as exc:
            self._load_error = f"{type(exc).__name__}: {exc}"
            warnings.warn(
                f"Could not load contribution CSV from {self.data_file!s}. "
                f"Using embedded fallback sample data instead. Original error: {self._load_error}",
                RuntimeWarning,
            )

        fallback_df = self._create_fallback_dataframe()
        prepared_fallback = self._prepare_data(fallback_df)
        self._data_loaded = True
        self._using_fallback_data = True
        return prepared_fallback

    def _refresh_cached_data(self) -> None:
        """Refresh cached numpy arrays derived from the dataframe."""
        if self._data is None or self._data.empty:
            self._site_values = np.array([1.0], dtype=float)
            self._site_min = 1.0
            self._site_max = 1.0
            self._column_arrays = {
                "L=5 EXP": np.array([], dtype=float),
                "L=5 ED": np.array([], dtype=float),
                "Theory": np.array([], dtype=float),
            }
            return

        self._site_values = self._data[self.SITE_COLUMN].to_numpy(dtype=float)
        self._site_min = float(np.nanmin(self._site_values))
        self._site_max = float(np.nanmax(self._site_values))
        self._column_arrays = {
            col: self._data[col].to_numpy(dtype=float) for col in self.DATA_COLUMNS
        }

    def _setup_parameters(self) -> None:
        """Register QCoDeS parameters."""
        self.add_parameter(
            "site",
            label="Site",
            unit="index",
            get_cmd=self._get_site,
            set_cmd=self._set_site,
            vals=Numbers(self._site_min, self._site_max),
        )

        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            get_cmd=self._get_interpolation_mode,
            set_cmd=self._set_interpolation_mode,
            vals=Enum("linear", "nearest"),
        )

        self.add_parameter(
            "nearest_site",
            label="Nearest listed site",
            unit="index",
            get_cmd=self._get_nearest_site,
        )

        self.add_parameter(
            "l5_exp",
            label="L=5 EXP",
            unit="1",
            get_cmd=partial(self._get_data_value, "L=5 EXP"),
        )

        self.add_parameter(
            "l5_ed",
            label="L=5 ED",
            unit="1",
            get_cmd=partial(self._get_data_value, "L=5 ED"),
        )

        self.add_parameter(
            "theory",
            label="Theory",
            unit="1",
            get_cmd=partial(self._get_data_value, "Theory"),
        )

        self.add_parameter(
            "exp_minus_ed",
            label="EXP - ED",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 EXP", "L=5 ED", False),
        )

        self.add_parameter(
            "exp_minus_theory",
            label="EXP - Theory",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 EXP", "Theory", False),
        )

        self.add_parameter(
            "ed_minus_theory",
            label="ED - Theory",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 ED", "Theory", False),
        )

        self.add_parameter(
            "abs_exp_minus_ed",
            label="|EXP - ED|",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 EXP", "L=5 ED", True),
        )

        self.add_parameter(
            "abs_exp_minus_theory",
            label="|EXP - Theory|",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 EXP", "Theory", True),
        )

        self.add_parameter(
            "abs_ed_minus_theory",
            label="|ED - Theory|",
            unit="1",
            get_cmd=partial(self._get_difference, "L=5 ED", "Theory", True),
        )

        self.add_parameter(
            "closest_model_to_exp",
            label="Closest model to EXP",
            get_cmd=self._get_closest_model_to_exp,
        )

        self.add_parameter(
            "site_comparison",
            label="Site comparison summary",
            get_cmd=self._get_site_comparison,
        )

        self.add_parameter(
            "global_summary",
            label="Global comparison summary",
            get_cmd=self._get_global_summary,
        )

        self.add_parameter(
            "peak_site_exp",
            label="Peak site of EXP",
            unit="index",
            get_cmd=partial(self._get_global_metric, "peak_site_exp"),
        )

        self.add_parameter(
            "peak_site_ed",
            label="Peak site of ED",
            unit="index",
            get_cmd=partial(self._get_global_metric, "peak_site_ed"),
        )

        self.add_parameter(
            "peak_site_theory",
            label="Peak site of Theory",
            unit="index",
            get_cmd=partial(self._get_global_metric, "peak_site_theory"),
        )

        self.add_parameter(
            "mae_ed_to_exp",
            label="MAE(ED, EXP)",
            unit="1",
            get_cmd=partial(self._get_global_metric, "mae_ed_to_exp"),
        )

        self.add_parameter(
            "mae_theory_to_exp",
            label="MAE(Theory, EXP)",
            unit="1",
            get_cmd=partial(self._get_global_metric, "mae_theory_to_exp"),
        )

        self.add_parameter(
            "corr_exp_ed",
            label="corr(EXP, ED)",
            unit="1",
            get_cmd=partial(self._get_global_metric, "corr_exp_ed"),
        )

        self.add_parameter(
            "corr_exp_theory",
            label="corr(EXP, Theory)",
            unit="1",
            get_cmd=partial(self._get_global_metric, "corr_exp_theory"),
        )

        self.add_parameter(
            "site_count",
            label="Number of listed sites",
            get_cmd=self._get_site_count,
        )

        self.add_parameter(
            "available_sites",
            label="Available sites",
            get_cmd=self._get_available_sites,
        )

        self.add_parameter(
            "data_loaded",
            label="Data loaded",
            get_cmd=self._get_data_loaded,
            vals=Bool(),
        )

        self.add_parameter(
            "using_fallback_data",
            label="Using fallback data",
            get_cmd=self._get_using_fallback_data,
            vals=Bool(),
        )

        self.add_parameter(
            "data_status",
            label="Data status",
            get_cmd=self._get_data_status,
        )

    def _get_site(self) -> float:
        """Return the current query site."""
        return float(self._current_site)

    def _set_site(self, value: float) -> None:
        """Set the current query site."""
        value = float(value)
        if not np.isfinite(value):
            raise ValueError("Site must be a finite numeric value.")
        self._current_site = value

    def _get_interpolation_mode(self) -> str:
        """Return the current interpolation mode."""
        return self._interpolation_mode

    def _set_interpolation_mode(self, value: str) -> None:
        """Set the interpolation mode."""
        value = str(value).strip().lower()
        if value not in ("linear", "nearest"):
            raise ValueError("interpolation_mode must be 'linear' or 'nearest'.")
        self._interpolation_mode = value

    def _is_exact_site_query(self, site: float) -> bool:
        """Return True if the current query coincides with a listed site."""
        if len(self._site_values) == 0:
            return False
        return bool(np.any(np.isclose(self._site_values, site, atol=1e-12, rtol=0.0)))

    def _get_nearest_site(self) -> float:
        """Return the nearest listed site to the current query."""
        if len(self._site_values) == 0:
            return float("nan")
        idx = int(np.argmin(np.abs(self._site_values - self._current_site)))
        return float(self._site_values[idx])

    def _interpolate_column(self, column: str, site: float) -> float:
        """
        Interpolate or nearest-sample a dependent column at the requested site.
        """
        if self._data is None or self._data.empty:
            return float("nan")

        x = self._site_values
        y = self._column_arrays.get(column, np.array([], dtype=float))

        if len(x) == 0 or len(y) == 0:
            return float("nan")

        mask = np.isfinite(x) & np.isfinite(y)
        if not np.any(mask):
            return float("nan")

        x_valid = x[mask]
        y_valid = y[mask]

        if self._interpolation_mode == "nearest":
            idx = int(np.argmin(np.abs(x_valid - site)))
            return float(y_valid[idx])

        # Linear interpolation for between-site queries.
        if len(x_valid) == 1:
            if np.isclose(site, x_valid[0], atol=1e-12, rtol=0.0):
                return float(y_valid[0])
            return float("nan")

        if site < float(np.min(x_valid)) or site > float(np.max(x_valid)):
            return float("nan")

        return float(np.interp(site, x_valid, y_valid))

    def _get_data_value(self, column: str) -> float:
        """Return the interpolated value of a named data column at the current site."""
        return self._interpolate_column(column, self._current_site)

    def _get_difference(self, left: str, right: str, absolute: bool = False) -> float:
        """Return a signed or absolute difference between two dependent traces."""
        left_value = self._get_data_value(left)
        right_value = self._get_data_value(right)

        if not np.isfinite(left_value) or not np.isfinite(right_value):
            return float("nan")

        diff = float(left_value - right_value)
        return abs(diff) if absolute else diff

    def _get_closest_model_to_exp(self) -> str:
        """
        Return which model is closer to the experimental value at the current site.
        """
        exp_value = self._get_data_value("L=5 EXP")
        ed_value = self._get_data_value("L=5 ED")
        theory_value = self._get_data_value("Theory")

        if not np.isfinite(exp_value):
            return "unavailable"

        candidates = []
        if np.isfinite(ed_value):
            candidates.append(("ED", abs(exp_value - ed_value)))
        if np.isfinite(theory_value):
            candidates.append(("Theory", abs(exp_value - theory_value)))

        if not candidates:
            return "unavailable"

        if len(candidates) == 2 and np.isclose(
            candidates[0][1], candidates[1][1], atol=1e-12, rtol=1e-9
        ):
            return "tie"

        return min(candidates, key=lambda item: item[1])[0]

    def _get_site_comparison(self) -> str:
        """
        Return a concise human-readable comparison at the current site.
        """
        site = self._current_site
        exp_value = self._get_data_value("L=5 EXP")
        ed_value = self._get_data_value("L=5 ED")
        theory_value = self._get_data_value("Theory")

        values = {
            "EXP": exp_value,
            "ED": ed_value,
            "Theory": theory_value,
        }
        finite_values = {k: v for k, v in values.items() if np.isfinite(v)}

        if not finite_values:
            return f"Site {self._format_site(site)}: no valid data available."

        location = (
            f"Site {self._format_site(site)}"
            if self._is_exact_site_query(site)
            else f"Interpolated position {self._format_site(site)}"
        )

        parts = [
            (
                f"{location}: EXP={exp_value:.5g}, ED={ed_value:.5g}, Theory={theory_value:.5g}"
                if all(np.isfinite([exp_value, ed_value, theory_value]))
                else f"{location}: available values {finite_values}"
            )
        ]

        closest = self._get_closest_model_to_exp()
        if closest == "ED":
            parts.append("ED is closer to EXP than Theory")
        elif closest == "Theory":
            parts.append("Theory is closer to EXP than ED")
        elif closest == "tie":
            parts.append("ED and Theory are equally close to EXP")

        if len(finite_values) >= 2:
            ordering = sorted(finite_values.items(), key=lambda item: item[1], reverse=True)
            parts.append("ordering: " + " > ".join(name for name, _ in ordering))

        if all(np.isfinite([exp_value, ed_value, theory_value])):
            low_model = min(ed_value, theory_value)
            high_model = max(ed_value, theory_value)
            if low_model <= exp_value <= high_model:
                parts.append("EXP lies between the two model values")
            elif exp_value > high_model:
                parts.append("EXP is above both model values")
            else:
                parts.append("EXP is below both model values")

        return ". ".join(parts) + "."

    @staticmethod
    def _safe_mae(reference: np.ndarray, comparison: np.ndarray) -> float:
        """Compute mean absolute error while ignoring NaNs."""
        mask = np.isfinite(reference) & np.isfinite(comparison)
        if not np.any(mask):
            return float("nan")
        return float(np.mean(np.abs(reference[mask] - comparison[mask])))

    @staticmethod
    def _safe_corr(x: np.ndarray, y: np.ndarray) -> float:
        """Compute a robust Pearson correlation while ignoring NaNs."""
        mask = np.isfinite(x) & np.isfinite(y)
        if np.count_nonzero(mask) < 2:
            return float("nan")

        x_valid = x[mask]
        y_valid = y[mask]

        if np.allclose(x_valid, x_valid[0]) or np.allclose(y_valid, y_valid[0]):
            return float("nan")

        return float(np.corrcoef(x_valid, y_valid)[0, 1])

    @staticmethod
    def _peak_site(sites: np.ndarray, values: np.ndarray) -> float:
        """Return the site at which a trace reaches its maximum."""
        mask = np.isfinite(sites) & np.isfinite(values)
        if not np.any(mask):
            return float("nan")
        sites_valid = sites[mask]
        values_valid = values[mask]
        return float(sites_valid[int(np.argmax(values_valid))])

    def _zero_sites(self, sites: np.ndarray, values: np.ndarray) -> list[float]:
        """Return sites at which a trace is approximately zero."""
        mask = (
            np.isfinite(sites)
            & np.isfinite(values)
            & np.isclose(values, 0.0, atol=self.ZERO_ATOL, rtol=0.0)
        )
        return [float(site) for site in sites[mask]]

    @staticmethod
    def _format_site(site: float) -> str:
        """Format a site index compactly for display."""
        if not np.isfinite(site):
            return "nan"
        rounded = round(float(site))
        if np.isclose(site, rounded, atol=1e-12, rtol=0.0):
            return str(int(rounded))
        return f"{float(site):g}"

    def _format_site_list(self, sites: list[float]) -> str:
        """Format a list of sites for display."""
        if not sites:
            return "none"
        return ", ".join(self._format_site(site) for site in sites)

    def _compute_global_metrics(self) -> Dict[str, Any]:
        """
        Compute dataset-level metrics comparing EXP, ED, and Theory.
        """
        metrics: Dict[str, Any] = {
            "n_sites": 0,
            "peak_site_exp": float("nan"),
            "peak_site_ed": float("nan"),
            "peak_site_theory": float("nan"),
            "mae_ed_to_exp": float("nan"),
            "mae_theory_to_exp": float("nan"),
            "corr_exp_ed": float("nan"),
            "corr_exp_theory": float("nan"),
            "zero_sites_exp": [],
            "zero_sites_ed": [],
            "zero_sites_theory": [],
            "theory_nonzero_at_exp_zero": False,
            "global_summary": "No site-resolved data available.",
        }

        if self._data is None or self._data.empty:
            return metrics

        sites = self._data[self.SITE_COLUMN].to_numpy(dtype=float)
        exp_values = self._data["L=5 EXP"].to_numpy(dtype=float)
        ed_values = self._data["L=5 ED"].to_numpy(dtype=float)
        theory_values = self._data["Theory"].to_numpy(dtype=float)

        metrics["n_sites"] = int(len(sites))
        metrics["peak_site_exp"] = self._peak_site(sites, exp_values)
        metrics["peak_site_ed"] = self._peak_site(sites, ed_values)
        metrics["peak_site_theory"] = self._peak_site(sites, theory_values)
        metrics["mae_ed_to_exp"] = self._safe_mae(exp_values, ed_values)
        metrics["mae_theory_to_exp"] = self._safe_mae(exp_values, theory_values)
        metrics["corr_exp_ed"] = self._safe_corr(exp_values, ed_values)
        metrics["corr_exp_theory"] = self._safe_corr(exp_values, theory_values)
        metrics["zero_sites_exp"] = self._zero_sites(sites, exp_values)
        metrics["zero_sites_ed"] = self._zero_sites(sites, ed_values)
        metrics["zero_sites_theory"] = self._zero_sites(sites, theory_values)

        exp_zero_mask = np.isfinite(exp_values) & np.isclose(
            exp_values, 0.0, atol=self.ZERO_ATOL, rtol=0.0
        )
        metrics["theory_nonzero_at_exp_zero"] = bool(
            np.any(
                exp_zero_mask
                & np.isfinite(theory_values)
                & ~np.isclose(theory_values, 0.0, atol=self.ZERO_ATOL, rtol=0.0)
            )
        )

        metrics["global_summary"] = self._build_global_summary(metrics)
        return metrics

    def _build_global_summary(self, metrics: Dict[str, Any]) -> str:
        """
        Build a human-readable summary of visible agreements and differences.
        """
        n_sites = int(metrics.get("n_sites", 0))
        if n_sites == 0:
            return "No site-resolved data available."

        parts = [f"Directly visible across the listed L=5 data ({n_sites} site(s))"]

        peak_exp = metrics.get("peak_site_exp", float("nan"))
        peak_ed = metrics.get("peak_site_ed", float("nan"))
        peak_theory = metrics.get("peak_site_theory", float("nan"))

        if all(np.isfinite([peak_exp, peak_ed, peak_theory])):
            same_exp_ed = np.isclose(peak_exp, peak_ed, atol=1e-12, rtol=0.0)
            same_exp_theory = np.isclose(peak_exp, peak_theory, atol=1e-12, rtol=0.0)
            same_ed_theory = np.isclose(peak_ed, peak_theory, atol=1e-12, rtol=0.0)

            if same_exp_ed and same_exp_theory:
                parts.append(f"EXP, ED, and Theory all peak at site {self._format_site(peak_exp)}")
            elif same_exp_ed:
                parts.append(
                    f"EXP and ED peak at the same site ({self._format_site(peak_exp)}), "
                    f"while Theory peaks at site {self._format_site(peak_theory)}"
                )
            elif same_exp_theory:
                parts.append(
                    f"EXP and Theory peak at the same site ({self._format_site(peak_exp)}), "
                    f"while ED peaks at site {self._format_site(peak_ed)}"
                )
            elif same_ed_theory:
                parts.append(
                    f"ED and Theory peak at the same site ({self._format_site(peak_ed)}), "
                    f"while EXP peaks at site {self._format_site(peak_exp)}"
                )
            else:
                parts.append(
                    f"Peak sites differ: EXP at {self._format_site(peak_exp)}, "
                    f"ED at {self._format_site(peak_ed)}, "
                    f"Theory at {self._format_site(peak_theory)}"
                )

        zero_exp = metrics.get("zero_sites_exp", [])
        zero_ed = metrics.get("zero_sites_ed", [])
        zero_theory = metrics.get("zero_sites_theory", [])

        if zero_exp == zero_ed and zero_exp:
            text = f"EXP and ED both drop to ~0 at site(s) {self._format_site_list(zero_exp)}"
            if metrics.get("theory_nonzero_at_exp_zero", False):
                text += ", whereas Theory remains finite there"
            elif zero_theory == zero_exp:
                text += ", and Theory does as well"
            parts.append(text)
        elif zero_exp or zero_ed or zero_theory:
            parts.append(
                "Near-zero locations are not identical: "
                f"EXP at {self._format_site_list(zero_exp)}, "
                f"ED at {self._format_site_list(zero_ed)}, "
                f"Theory at {self._format_site_list(zero_theory)}"
            )

        mae_ed = metrics.get("mae_ed_to_exp", float("nan"))
        mae_theory = metrics.get("mae_theory_to_exp", float("nan"))
        if np.isfinite(mae_ed) and np.isfinite(mae_theory):
            if np.isclose(mae_ed, mae_theory, atol=1e-9, rtol=1e-3):
                parts.append(
                    f"ED and Theory are similarly close to EXP on average "
                    f"(MAE {mae_ed:.4f} vs {mae_theory:.4f})"
                )
            elif mae_ed < mae_theory:
                parts.append(
                    f"ED is closer to EXP on average than Theory "
                    f"(MAE {mae_ed:.4f} vs {mae_theory:.4f})"
                )
            else:
                parts.append(
                    f"Theory is closer to EXP on average than ED "
                    f"(MAE {mae_theory:.4f} vs {mae_ed:.4f})"
                )

        corr_ed = metrics.get("corr_exp_ed", float("nan"))
        corr_theory = metrics.get("corr_exp_theory", float("nan"))
        if np.isfinite(corr_ed) and np.isfinite(corr_theory):
            if not np.isclose(corr_ed, corr_theory, atol=1e-3, rtol=1e-3):
                if corr_ed > corr_theory:
                    parts.append(
                        f"ED also follows the site-to-site EXP pattern more closely "
                        f"(corr {corr_ed:.3f} vs {corr_theory:.3f})"
                    )
                else:
                    parts.append(
                        f"Theory follows the site-to-site EXP pattern more closely "
                        f"(corr {corr_theory:.3f} vs {corr_ed:.3f})"
                    )

        return ". ".join(parts) + "."

    def _refresh_global_metrics(self) -> None:
        """Refresh cached dataset-level metrics."""
        self._metrics = self._compute_global_metrics()

    def _get_global_metric(self, metric_name: str) -> float:
        """Return a numeric cached global metric."""
        value = self._metrics.get(metric_name, float("nan"))
        try:
            return float(value)
        except Exception:
            return float("nan")

    def _get_global_summary(self) -> str:
        """Return the cached qualitative global summary."""
        return str(self._metrics.get("global_summary", "No site-resolved data available."))

    def _get_available_sites(self) -> str:
        """Return a comma-separated list of available site values."""
        return self._format_site_list([float(site) for site in self._site_values])

    def _get_site_count(self) -> int:
        """Return the number of distinct listed sites."""
        return int(len(self._site_values))

    def _get_data_loaded(self) -> bool:
        """Return whether a usable dataset is loaded."""
        return bool(self._data_loaded)

    def _get_using_fallback_data(self) -> bool:
        """Return whether fallback sample data is currently in use."""
        return bool(self._using_fallback_data)

    def _get_data_status(self) -> str:
        """Return a short status string describing the data source."""
        if self._using_fallback_data:
            if self._load_error:
                return (
                    "using embedded fallback sample data; "
                    f"original load failed with {self._load_error}"
                )
            return "using embedded fallback sample data"

        if self._data_loaded:
            return f"loaded data from {self.data_file}"

        return "no data available"

    def get_idn(self) -> Dict[str, str]:
        """Return standard instrument identification information."""
        return {
            "vendor": "QDevBench",
            "model": self.__class__.__name__,
            "serial": self.CONTRIBUTION_ID,
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[list] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard QCoDeS snapshot with dataset metadata.
        """
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["has_data"] = bool(self._data is not None and not self._data.empty)
        snap["using_fallback_data"] = bool(self._using_fallback_data)
        snap["load_error"] = self._load_error
        snap["csv_columns"] = list(self._data.columns) if self._data is not None else []
        snap["data_shape"] = list(self._data.shape) if self._data is not None else [0, 0]
        snap["site_range"] = [float(self._site_min), float(self._site_max)]
        return snap

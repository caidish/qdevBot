import math
import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

try:
    from qcodes.instrument_drivers.mock_instruments import DummyBase
    from qcodes.validators import Numbers
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import interp1d

    HAS_SCIPY = True
except Exception:
    HAS_SCIPY = False


class Device_QDB_6BX2D8M0V(DummyBase):
    """
    Virtual QCoDeS instrument for a derived device-level comparison dataset.

    This instrument represents a post-processed summary table for QAHI hybrid Hall-bar
    devices. The CSV is treated as a width-dependence comparison between:

    - SEM_W_Nb: SEM-measured Nb finger width in nm
    - ΔR_D: reported change in downstream resistance in ohms
    - Error bars: uncertainty associated with ΔR_D in ohms

    Important note:
    This is not a raw control-metadata transport dataset. It does not explicitly encode
    bias, contact configuration, magnetization state, temperature, or field history.
    The instrument therefore uses Nb finger width as the independent selector and
    returns interpolated summary values and fit-derived relationship metrics.
    """

    DEFAULT_DATA_FILE = r".data\QDB-6BX2D8M0V_Fig3b.csv"

    # Embedded fallback using the provided sample rows so the class remains usable
    # even if the external CSV file is not present.
    FALLBACK_ROWS = [
        {"SEM_W_Nb (nm)": 160, "ΔR_D (Ω)\n": 260, "Error bars (Ω)": 28},
        {"SEM_W_Nb (nm)": 160, "ΔR_D (Ω)\n": 282, "Error bars (Ω)": 28},
        {"SEM_W_Nb (nm)": 160, "ΔR_D (Ω)\n": 307, "Error bars (Ω)": 28},
    ]

    RELATIONSHIP_NEGATIVE = -1.0
    RELATIONSHIP_NONE = 0.0
    RELATIONSHIP_POSITIVE = 1.0

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any):
        """
        Initialize the virtual device.

        Args:
            name: QCoDeS instrument name.
            data_file: Optional path to the CSV file. If omitted, the default path
                specified by the contribution metadata is used.
            **kwargs: Additional keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = Path(data_file) if data_file is not None else Path(self.DEFAULT_DATA_FILE)

        self._data_raw: pd.DataFrame = pd.DataFrame()
        self._data: pd.DataFrame = pd.DataFrame()
        self._grouped: pd.DataFrame = pd.DataFrame()
        self._interpolators: Dict[str, Any] = {}
        self._analysis: Dict[str, float] = {}
        self._raw_columns: List[str] = []
        self._column_mapping: Dict[str, Optional[str]] = {
            "width": None,
            "delta_r_d": None,
            "error_bars": None,
        }
        self._data_source = "uninitialized"

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._sweep_rate_limits: Dict[str, float] = {}

        self._available_widths = np.array([], dtype=float)
        self._sem_min = 0.0
        self._sem_max = 1e6

        self._load_data()
        self._prepare_data()
        self._setup_interpolation()
        self._analyze_relationship()
        self._setup_parameters()

    @staticmethod
    def _canonical_tokens(text: Any) -> List[str]:
        """
        Convert a raw column label to a simple list of lowercase ASCII-like tokens.
        """
        s = str(text)
        replacements = {
            "Δ": " delta ",
            "δ": " delta ",
            "Ω": " ohm ",
            "ω": " ohm ",
            "µ": " u ",
            "μ": " u ",
            "\n": " ",
            "\r": " ",
            "\t": " ",
        }
        for old, new in replacements.items():
            s = s.replace(old, new)
        s = s.lower()
        s = re.sub(r"[^0-9a-z]+", " ", s)
        return [token for token in s.split() if token]

    @staticmethod
    def _is_unnamed_column(col: Any) -> bool:
        label = str(col).strip().lower()
        return label == "" or label.startswith("unnamed")

    def _try_read_csv(self, path: Path) -> pd.DataFrame:
        """
        Try a few robust CSV-reading strategies.
        """
        read_attempts = [
            {"encoding": "utf-8-sig"},
            {"encoding": "utf-8-sig", "sep": None, "engine": "python"},
            {"encoding": "utf-8"},
            {"encoding": "utf-8", "sep": None, "engine": "python"},
            {"encoding": "latin1"},
            {"encoding": "latin1", "sep": None, "engine": "python"},
        ]

        last_error: Optional[Exception] = None
        best_df: Optional[pd.DataFrame] = None

        for kwargs in read_attempts:
            try:
                df = pd.read_csv(path, **kwargs)
                if best_df is None:
                    best_df = df
                if df.shape[1] >= 2:
                    return df
            except Exception as exc:
                last_error = exc

        if best_df is not None:
            return best_df

        if last_error is not None:
            raise last_error

        raise ValueError(f"Could not read CSV file: {path}")

    def _load_data(self) -> None:
        """
        Load the CSV file, falling back to embedded sample rows if necessary.
        """
        if self.data_file.exists():
            try:
                self._data_raw = self._try_read_csv(self.data_file)
                self._data_source = "file"
            except Exception as exc:
                warnings.warn(
                    f"Failed to load CSV from {self.data_file!s}; "
                    f"using embedded fallback sample data instead. Error: {exc}"
                )
                self._data_raw = pd.DataFrame(self.FALLBACK_ROWS)
                self._data_source = "embedded_fallback_after_read_error"
        else:
            warnings.warn(
                f"Data file not found at {self.data_file!s}; "
                "using embedded fallback sample data."
            )
            self._data_raw = pd.DataFrame(self.FALLBACK_ROWS)
            self._data_source = "embedded_fallback_missing_file"

        self._raw_columns = [str(c) for c in self._data_raw.columns]

    def _detect_columns(self, df: pd.DataFrame) -> Dict[str, Optional[str]]:
        """
        Detect the relevant columns from the CSV using token-based heuristics.
        """
        width_col: Optional[str] = None
        delta_col: Optional[str] = None
        error_col: Optional[str] = None

        valid_columns = [col for col in df.columns if not self._is_unnamed_column(col)]

        # First-pass strict matching
        for col in valid_columns:
            tokens = set(self._canonical_tokens(col))

            if width_col is None and {"sem", "w", "nb"}.issubset(tokens):
                width_col = str(col)

            if delta_col is None and "delta" in tokens and "r" in tokens and "d" in tokens:
                delta_col = str(col)

            if error_col is None and "error" in tokens and ("bar" in tokens or "bars" in tokens):
                error_col = str(col)

        # Second-pass looser matching
        for col in valid_columns:
            tokens = set(self._canonical_tokens(col))

            if width_col is None and "sem" in tokens and "nb" in tokens:
                width_col = str(col)

            if delta_col is None and "delta" in tokens:
                delta_col = str(col)

            if error_col is None and "error" in tokens:
                error_col = str(col)

        # Final numeric fallback if needed
        numeric_candidates: List[str] = []
        for col in valid_columns:
            converted = pd.to_numeric(df[col], errors="coerce")
            if converted.notna().sum() > 0:
                numeric_candidates.append(str(col))

        if width_col is None and len(numeric_candidates) >= 1:
            width_col = numeric_candidates[0]
        if delta_col is None and len(numeric_candidates) >= 2:
            delta_col = numeric_candidates[1]
        if error_col is None and len(numeric_candidates) >= 3:
            error_col = numeric_candidates[2]

        return {
            "width": width_col,
            "delta_r_d": delta_col,
            "error_bars": error_col,
        }

    def _prepare_data(self) -> None:
        """
        Standardize the raw CSV into internal numeric columns.

        Internal columns:
            - width_nm
            - delta_r_d_ohm
            - error_bars_ohm
        """
        df = self._data_raw.copy()

        if df.empty:
            self._data = pd.DataFrame(columns=["width_nm", "delta_r_d_ohm", "error_bars_ohm"])
            self._grouped = pd.DataFrame(
                columns=[
                    "width_nm",
                    "delta_r_d_ohm",
                    "error_bars_ohm",
                    "n_devices",
                    "delta_r_d_std",
                    "delta_r_d_min",
                    "delta_r_d_max",
                ]
            )
            return

        # Drop clearly empty or index-like columns
        cols_to_keep = [col for col in df.columns if not self._is_unnamed_column(col)]
        if cols_to_keep:
            df = df[cols_to_keep]

        self._column_mapping = self._detect_columns(df)

        width_col = self._column_mapping["width"]
        delta_col = self._column_mapping["delta_r_d"]
        error_col = self._column_mapping["error_bars"]

        if width_col is None or delta_col is None:
            warnings.warn(
                "Could not robustly detect required width and ΔR_D columns. "
                "Falling back to embedded sample rows."
            )
            df = pd.DataFrame(self.FALLBACK_ROWS)
            self._column_mapping = self._detect_columns(df)
            width_col = self._column_mapping["width"]
            delta_col = self._column_mapping["delta_r_d"]
            error_col = self._column_mapping["error_bars"]

        prepared = pd.DataFrame(
            {
                "width_nm": pd.to_numeric(df[width_col], errors="coerce") if width_col is not None else np.nan,
                "delta_r_d_ohm": pd.to_numeric(df[delta_col], errors="coerce") if delta_col is not None else np.nan,
            }
        )

        if error_col is not None:
            prepared["error_bars_ohm"] = pd.to_numeric(df[error_col], errors="coerce")
        else:
            prepared["error_bars_ohm"] = np.nan

        prepared = prepared.replace([np.inf, -np.inf], np.nan)
        prepared = prepared.dropna(subset=["width_nm", "delta_r_d_ohm"])
        prepared = prepared.sort_values("width_nm").reset_index(drop=True)

        self._data = prepared

        if self._data.empty:
            self._grouped = pd.DataFrame(
                columns=[
                    "width_nm",
                    "delta_r_d_ohm",
                    "error_bars_ohm",
                    "n_devices",
                    "delta_r_d_std",
                    "delta_r_d_min",
                    "delta_r_d_max",
                ]
            )
            self._available_widths = np.array([], dtype=float)
            self._sem_min = 0.0
            self._sem_max = 1e6
            return

        self._grouped = self._build_grouped_table(self._data)
        self._available_widths = np.sort(self._grouped["width_nm"].to_numpy(dtype=float))

        if self._available_widths.size >= 2:
            self._sem_min = float(np.nanmin(self._available_widths))
            self._sem_max = float(np.nanmax(self._available_widths))
        else:
            # Allow broader manual selection when there is insufficient width variation
            self._sem_min = 0.0
            self._sem_max = 1e6

    def _build_grouped_table(self, df: pd.DataFrame) -> pd.DataFrame:
        """
        Group rows by width and compute a representative ΔR_D and uncertainty at each width.

        For repeated widths, ΔR_D is combined using inverse-variance weighting whenever
        positive finite error bars are available. The returned grouped error is the
        standard error of the weighted mean when possible.
        """
        records: List[Dict[str, float]] = []

        for width, group in df.groupby("width_nm", sort=True):
            y = group["delta_r_d_ohm"].to_numpy(dtype=float)
            sigma = group["error_bars_ohm"].to_numpy(dtype=float)

            valid_sigma = np.isfinite(sigma) & (sigma > 0)

            if np.any(valid_sigma):
                y_w = y[valid_sigma]
                sigma_w = sigma[valid_sigma]
                weights = 1.0 / np.square(sigma_w)
                weighted_mean = float(np.sum(weights * y_w) / np.sum(weights))
                effective_sigma = float(math.sqrt(1.0 / np.sum(weights)))
            else:
                weighted_mean = float(np.mean(y))
                if y.size > 1:
                    effective_sigma = float(np.std(y, ddof=1) / math.sqrt(y.size))
                else:
                    effective_sigma = float("nan")

            std_val = float(np.std(y, ddof=1)) if y.size > 1 else 0.0
            min_val = float(np.min(y))
            max_val = float(np.max(y))

            records.append(
                {
                    "width_nm": float(width),
                    "delta_r_d_ohm": weighted_mean,
                    "error_bars_ohm": effective_sigma,
                    "n_devices": float(len(group)),
                    "delta_r_d_std": std_val,
                    "delta_r_d_min": min_val,
                    "delta_r_d_max": max_val,
                }
            )

        return pd.DataFrame.from_records(records).sort_values("width_nm").reset_index(drop=True)

    def _setup_interpolation(self) -> None:
        """
        Create 1D interpolators for grouped ΔR_D and grouped error bars.
        """
        self._interpolators = {}

        if self._grouped.empty:
            return

        x = self._grouped["width_nm"].to_numpy(dtype=float)

        for column in ("delta_r_d_ohm", "error_bars_ohm"):
            y = self._grouped[column].to_numpy(dtype=float)
            mask = np.isfinite(x) & np.isfinite(y)

            x_valid = x[mask]
            y_valid = y[mask]

            if x_valid.size == 0:
                continue

            if x_valid.size == 1:
                self._interpolators[column] = ("constant", float(x_valid[0]), float(y_valid[0]))
                continue

            if HAS_SCIPY:
                self._interpolators[column] = interp1d(
                    x_valid,
                    y_valid,
                    kind="linear",
                    assume_sorted=True,
                    bounds_error=False,
                    fill_value=np.nan,
                )
            else:
                self._interpolators[column] = ("numpy", x_valid, y_valid)

    def _analyze_relationship(self) -> None:
        """
        Perform a weighted linear fit of ΔR_D versus width using the provided error bars.

        Exposed metrics:
            - slope, intercept
            - slope_stderr, intercept_stderr
            - z_score, p_value (normal approximation)
            - weighted_r
            - reduced_chi2
            - significant (1 if |z| >= 1.96 else 0)
            - relationship_code: +1 positive significant, -1 negative significant, 0 no clear significant slope
        """
        self._analysis = {
            "slope": float("nan"),
            "intercept": float("nan"),
            "slope_stderr": float("nan"),
            "intercept_stderr": float("nan"),
            "z_score": float("nan"),
            "p_value": float("nan"),
            "weighted_r": float("nan"),
            "reduced_chi2": float("nan"),
            "significant": float("nan"),
            "relationship_code": float("nan"),
        }

        if self._data.empty or self._data["width_nm"].nunique() < 2 or len(self._data) < 2:
            return

        x = self._data["width_nm"].to_numpy(dtype=float)
        y = self._data["delta_r_d_ohm"].to_numpy(dtype=float)
        sigma = self._data["error_bars_ohm"].to_numpy(dtype=float)

        positive_sigma = sigma[np.isfinite(sigma) & (sigma > 0)]
        if positive_sigma.size == 0:
            sigma_fit = np.ones_like(y)
        else:
            replacement = float(np.median(positive_sigma))
            sigma_fit = np.where(np.isfinite(sigma) & (sigma > 0), sigma, replacement)

        weights = 1.0 / np.square(sigma_fit)

        X = np.column_stack((x, np.ones_like(x)))
        xtwx = X.T @ (weights[:, None] * X)

        try:
            cov = np.linalg.inv(xtwx)
        except np.linalg.LinAlgError:
            return

        beta = cov @ (X.T @ (weights * y))
        slope = float(beta[0])
        intercept = float(beta[1])

        slope_stderr = float(math.sqrt(cov[0, 0])) if cov[0, 0] >= 0 else float("nan")
        intercept_stderr = float(math.sqrt(cov[1, 1])) if cov[1, 1] >= 0 else float("nan")

        y_fit = slope * x + intercept
        residuals = y - y_fit
        chi2 = float(np.sum(np.square(residuals / sigma_fit)))
        dof = int(len(y) - 2)
        reduced_chi2 = float(chi2 / dof) if dof > 0 else float("nan")

        if np.isfinite(slope_stderr) and slope_stderr > 0:
            z_score = float(slope / slope_stderr)
            p_value = float(math.erfc(abs(z_score) / math.sqrt(2.0)))
            significant = float(abs(z_score) >= 1.96)
        else:
            z_score = float("nan")
            p_value = float("nan")
            significant = float("nan")

        wsum = float(np.sum(weights))
        if wsum > 0:
            x_bar = float(np.sum(weights * x) / wsum)
            y_bar = float(np.sum(weights * y) / wsum)

            cov_xy = float(np.sum(weights * (x - x_bar) * (y - y_bar)) / wsum)
            var_x = float(np.sum(weights * np.square(x - x_bar)) / wsum)
            var_y = float(np.sum(weights * np.square(y - y_bar)) / wsum)

            if var_x > 0 and var_y > 0:
                weighted_r = float(cov_xy / math.sqrt(var_x * var_y))
            else:
                weighted_r = float("nan")
        else:
            weighted_r = float("nan")

        if np.isfinite(significant) and significant == 1.0:
            if slope > 0:
                relationship_code = self.RELATIONSHIP_POSITIVE
            elif slope < 0:
                relationship_code = self.RELATIONSHIP_NEGATIVE
            else:
                relationship_code = self.RELATIONSHIP_NONE
        elif np.isfinite(significant):
            relationship_code = self.RELATIONSHIP_NONE
        else:
            relationship_code = float("nan")

        self._analysis.update(
            {
                "slope": slope,
                "intercept": intercept,
                "slope_stderr": slope_stderr,
                "intercept_stderr": intercept_stderr,
                "z_score": z_score,
                "p_value": p_value,
                "weighted_r": weighted_r,
                "reduced_chi2": reduced_chi2,
                "significant": significant,
                "relationship_code": relationship_code,
            }
        )

    def relationship_summary(self) -> str:
        """
        Return a concise human-readable interpretation of the fit result.
        """
        slope = self._analysis.get("slope", float("nan"))
        z_score = self._analysis.get("z_score", float("nan"))
        significant = self._analysis.get("significant", float("nan"))

        if not np.isfinite(slope) or not np.isfinite(z_score) or not np.isfinite(significant):
            return "Insufficient width variation or uncertainty information to determine a reliable trend."

        if significant != 1.0:
            return (
                "No statistically clear monotonic relationship is resolved between SEM-measured Nb width "
                "and ΔR_D once the provided error bars are taken into account."
            )

        if slope > 0:
            return "A statistically significant positive relationship is resolved: larger Nb width corresponds to larger ΔR_D."
        if slope < 0:
            return "A statistically significant negative relationship is resolved: larger Nb width corresponds to smaller ΔR_D."
        return "The fitted slope is effectively zero within the available uncertainty."

    def _setup_parameters(self) -> None:
        """
        Define QCoDeS parameters.
        """
        if self._available_widths.size > 0:
            initial_width = float(self._available_widths[0])
        else:
            initial_width = 160.0

        self._param_values["SEM_W_Nb"] = initial_width
        self._param_timestamps["SEM_W_Nb"] = time.time()

        self.add_parameter(
            "SEM_W_Nb",
            label="SEM-measured Nb finger width",
            unit="nm",
            get_cmd=self._get_sem_w_nb,
            set_cmd=self._set_sem_w_nb,
            vals=Numbers(self._sem_min, self._sem_max),
        )

        self.add_parameter(
            "delta_R_D",
            label="ΔR_D",
            unit="Ohm",
            get_cmd=self._get_delta_r_d,
        )

        self.add_parameter(
            "error_bars",
            label="ΔR_D error bar",
            unit="Ohm",
            get_cmd=self._get_error_bars,
        )

        self.add_parameter(
            "n_devices",
            label="Number of devices at selected exact width",
            unit="",
            get_cmd=self._get_n_devices,
        )

        self.add_parameter(
            "fit_delta_R_D",
            label="Weighted-fit ΔR_D",
            unit="Ohm",
            get_cmd=self._get_fit_delta_r_d,
        )

        self.add_parameter(
            "relationship_slope",
            label="Weighted slope d(ΔR_D)/dW",
            unit="Ohm/nm",
            get_cmd=lambda: float(self._analysis.get("slope", float("nan"))),
        )

        self.add_parameter(
            "relationship_intercept",
            label="Weighted fit intercept",
            unit="Ohm",
            get_cmd=lambda: float(self._analysis.get("intercept", float("nan"))),
        )

        self.add_parameter(
            "relationship_slope_stderr",
            label="Slope standard error",
            unit="Ohm/nm",
            get_cmd=lambda: float(self._analysis.get("slope_stderr", float("nan"))),
        )

        self.add_parameter(
            "relationship_z_score",
            label="Slope z-score",
            unit="",
            get_cmd=lambda: float(self._analysis.get("z_score", float("nan"))),
        )

        self.add_parameter(
            "relationship_p_value",
            label="Approximate two-sided p-value",
            unit="",
            get_cmd=lambda: float(self._analysis.get("p_value", float("nan"))),
        )

        self.add_parameter(
            "relationship_weighted_r",
            label="Weighted correlation coefficient",
            unit="",
            get_cmd=lambda: float(self._analysis.get("weighted_r", float("nan"))),
        )

        self.add_parameter(
            "relationship_reduced_chi2",
            label="Reduced chi-squared of weighted linear fit",
            unit="",
            get_cmd=lambda: float(self._analysis.get("reduced_chi2", float("nan"))),
        )

        self.add_parameter(
            "relationship_significant",
            label="Slope significance flag (|z| >= 1.96)",
            unit="",
            get_cmd=lambda: float(self._analysis.get("significant", float("nan"))),
        )

        self.add_parameter(
            "relationship_code",
            label="Trend code: +1 positive, 0 none, -1 negative",
            unit="",
            get_cmd=lambda: float(self._analysis.get("relationship_code", float("nan"))),
        )

    def _get_sem_w_nb(self) -> float:
        """
        Get the selected Nb width.
        """
        return float(self._param_values.get("SEM_W_Nb", float("nan")))

    def _set_sem_w_nb(self, value: float) -> None:
        """
        Set the selected Nb width.

        A sweep-rate limiter can be added here in the future if needed. No explicit
        rate limit was specified for this dataset.
        """
        value = float(value)
        self._param_values["SEM_W_Nb"] = value
        self._param_timestamps["SEM_W_Nb"] = time.time()

    def _is_exact_width_match(self, query_width: float) -> np.ndarray:
        """
        Return a boolean mask for rows in the grouped table matching the selected width.
        """
        if self._grouped.empty:
            return np.array([], dtype=bool)

        widths = self._grouped["width_nm"].to_numpy(dtype=float)
        atol = max(1e-12, 1e-9 * max(1.0, abs(query_width)))
        return np.isclose(widths, query_width, rtol=0.0, atol=atol)

    def _evaluate_interpolator(self, key: str, xq: float) -> float:
        """
        Evaluate a 1D interpolator safely.

        Returns NaN for out-of-range queries or unavailable data.
        """
        if self._grouped.empty or not np.isfinite(xq):
            return float("nan")

        if key not in self._interpolators:
            return float("nan")

        interp_obj = self._interpolators[key]

        if isinstance(interp_obj, tuple):
            mode = interp_obj[0]

            if mode == "constant":
                x0 = float(interp_obj[1])
                y0 = float(interp_obj[2])
                if np.isclose(xq, x0, rtol=0.0, atol=max(1e-12, 1e-9 * max(1.0, abs(x0)))):
                    return y0
                return float("nan")

            if mode == "numpy":
                x = np.asarray(interp_obj[1], dtype=float)
                y = np.asarray(interp_obj[2], dtype=float)
                if x.size == 0:
                    return float("nan")
                if xq < float(np.min(x)) or xq > float(np.max(x)):
                    return float("nan")
                return float(np.interp(xq, x, y))

            return float("nan")

        val = interp_obj(xq)
        if np.isscalar(val):
            return float(val) if np.isfinite(val) else float("nan")

        arr = np.asarray(val, dtype=float).reshape(-1)
        if arr.size == 0:
            return float("nan")
        return float(arr[0]) if np.isfinite(arr[0]) else float("nan")

    def _get_delta_r_d(self) -> float:
        """
        Get interpolated grouped ΔR_D at the selected width.
        """
        return self._evaluate_interpolator("delta_r_d_ohm", self._get_sem_w_nb())

    def _get_error_bars(self) -> float:
        """
        Get interpolated grouped uncertainty associated with ΔR_D.
        """
        return self._evaluate_interpolator("error_bars_ohm", self._get_sem_w_nb())

    def _get_n_devices(self) -> float:
        """
        Return the number of raw devices at the selected exact width.

        If the selected width is interpolated between actual widths, NaN is returned.
        """
        if self._grouped.empty:
            return float("nan")

        query_width = self._get_sem_w_nb()
        mask = self._is_exact_width_match(query_width)

        if not np.any(mask):
            return float("nan")

        return float(self._grouped.loc[mask, "n_devices"].iloc[0])

    def _get_fit_delta_r_d(self) -> float:
        """
        Return the weighted linear-fit prediction of ΔR_D at the selected width.
        """
        slope = self._analysis.get("slope", float("nan"))
        intercept = self._analysis.get("intercept", float("nan"))
        x = self._get_sem_w_nb()

        if not np.isfinite(slope) or not np.isfinite(intercept) or not np.isfinite(x):
            return float("nan")

        return float(slope * x + intercept)

    def get_idn(self) -> Dict[str, str]:
        """
        Return instrument identification metadata.
        """
        return {
            "vendor": "QDevBench",
            "model": "Device_QDB_6BX2D8M0V",
            "serial": "QDB-6BX2D8M0V",
            "firmware": "1.0.0",
        }

    def snapshot_base(
        self,
        update: bool = False,
        params_to_skip_update: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        Extend the standard snapshot with data provenance and analysis metadata.
        """
        snap = super().snapshot_base(update=update, params_to_skip_update=params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["data_source"] = self._data_source
        snap["raw_columns"] = list(self._raw_columns)
        snap["column_mapping"] = dict(self._column_mapping)
        snap["has_data"] = not self._data.empty
        snap["data_shape"] = tuple(self._data.shape)
        snap["grouped_shape"] = tuple(self._grouped.shape)
        snap["available_widths_nm"] = [float(v) for v in self._available_widths.tolist()]
        snap["relationship_analysis"] = {k: float(v) if np.isfinite(v) else float("nan") for k, v in self._analysis.items()}
        snap["relationship_summary"] = self.relationship_summary()
        return snap
"""
Virtual QCoDeS instrument for the figure-level Fig. 1a momentum-space map from

QDB-8J6JBIRI0

This device models a 2D ARPES/Fermi-surface-like intensity map on a regular
momentum grid. It exposes the row and column momentum coordinates as settable
parameters and returns interpolated intensity at the selected point. It also
provides several derived parameters that are useful for qualitative inspection
of the map and for targeting a candidate region for follow-up study.
"""

from __future__ import annotations

import csv
import re
import time
import warnings
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

try:
    from qcodes.validators import Enum, Numbers

    try:
        from qcodes.instrument_drivers.mock_instruments import DummyBase
    except Exception:
        try:
            from qcodes.instrument import Instrument
        except Exception:
            from qcodes.instrument.base import Instrument

        class DummyBase(Instrument):
            """Fallback DummyBase for QCoDeS versions without mock DummyBase."""

            pass
except ImportError as exc:
    raise ImportError("qcodes is required. Install with: pip install qcodes") from exc

try:
    from scipy.interpolate import RegularGridInterpolator

    HAS_SCIPY = True
except ImportError:
    HAS_SCIPY = False


class Device_QDB_8J6JBIRI0(DummyBase):
    """
    Virtual quantum-device instrument for a 2D momentum-space intensity map.

    The underlying file is a figure-level spreadsheet export, likely representing
    a post-processed ARPES Fermi-surface or surface-state map. The instrument
    reconstructs the row and column momentum axes from embedded metadata when
    possible and interpolates the 2D intensity matrix.

    Exposed controls:
    - k_row: selected row momentum coordinate
    - k_col: selected column momentum coordinate
    - roi_center_k_row / roi_center_k_col / roi_halfwidth: region-of-interest
      controls for targeting a candidate feature region
    - interpolation_mode: linear or nearest sampling

    Exposed readouts:
    - intensity: interpolated intensity at (k_row, k_col)
    - normalized_intensity: min-max normalized intensity
    - peak_k_row / peak_k_col / peak_intensity: global map peak location/value
    - roi_mean_intensity / roi_peak_intensity: ROI summary values
    - dominant_orientation_deg / orientation_anisotropy: simple qualitative
      orientation metrics for the brightest region of the map
    - feature_summary: brief qualitative string summary
    """

    CONTRIBUTION_ID = "QDB-8J6JBIRI0"
    DATA_FILE_DEFAULT = (
        r".data\QDB-8J6JBIRI0_Fig1(a).csv"
    )

    MOMENTUM_UNIT = "Å^-1"
    INTENSITY_UNIT = "a.u."

    DEFAULT_ROW_COUNT = 1130
    DEFAULT_COL_COUNT = 1130
    DEFAULT_ROW_START = -0.7148
    DEFAULT_COL_START = -0.65423
    DEFAULT_ROW_DELTA = 0.00121153
    DEFAULT_COL_DELTA = 0.00121153

    _META_PATTERN = re.compile(
        r"(Rows|Columns)\s*:\s*(\d+).*?Start\s*:\s*([-+0-9.eE]+).*?Delta\s*:\s*([-+0-9.eE]+).*?Units\s*:\s*(.+)",
        re.IGNORECASE,
    )
    _COLUMN_LABEL_PATTERN = re.compile(r"^[Cc]\d+$")
    _ROW_LABEL_PATTERN = re.compile(r"^[Rr]\d+$")

    def __init__(self, name: str, data_file: Optional[str] = None, **kwargs: Any) -> None:
        """
        Initialize the virtual instrument.

        Args:
            name: Instrument name.
            data_file: Optional CSV file path. If omitted, uses the specified
                contribution path.
            **kwargs: Extra keyword arguments forwarded to DummyBase.
        """
        super().__init__(name, **kwargs)

        self.data_file = self._resolve_data_path(data_file or self.DATA_FILE_DEFAULT)

        self._using_synthetic_data: bool = False
        self._metadata: Dict[str, Any] = {}
        self._row_labels: List[str] = []
        self._column_labels: List[str] = []

        self._row_axis: np.ndarray = np.array([], dtype=float)
        self._col_axis: np.ndarray = np.array([], dtype=float)
        self._intensity_map: np.ndarray = np.empty((0, 0), dtype=float)
        self._interp_map: np.ndarray = np.empty((0, 0), dtype=float)

        self._row_min: float = float("nan")
        self._row_max: float = float("nan")
        self._col_min: float = float("nan")
        self._col_max: float = float("nan")
        self._row_step: float = self.DEFAULT_ROW_DELTA
        self._col_step: float = self.DEFAULT_COL_DELTA

        self._intensity_min: float = 0.0
        self._intensity_max: float = 1.0
        self._intensity_median: float = 0.0

        self._peak_k_row: float = 0.0
        self._peak_k_col: float = 0.0
        self._peak_intensity: float = 0.0

        self._dominant_orientation_deg: float = 0.0
        self._orientation_anisotropy: float = 1.0

        self._interpolator = None
        self._interpolation_mode: str = "linear"

        self._param_values: Dict[str, float] = {}
        self._param_timestamps: Dict[str, float] = {}
        self._rate_limits: Dict[str, float] = {}

        self._load_data()
        self._sanitize_dataset()
        self._setup_interpolator()
        self._analyze_map()
        self._initialize_parameter_state()
        self._setup_parameters()

    # -------------------------------------------------------------------------
    # Data loading and parsing
    # -------------------------------------------------------------------------

    def _resolve_data_path(self, data_file: str) -> Path:
        """
        Resolve a data path while preserving Windows-style absolute paths.
        """
        data_file_str = str(data_file)
        if re.match(r"^[A-Za-z]:[\\/]", data_file_str):
            return Path(data_file_str)

        path = Path(data_file_str).expanduser()
        if path.is_absolute():
            return path

        cwd_candidate = (Path.cwd() / path).resolve()
        if cwd_candidate.exists():
            return cwd_candidate

        return (Path(__file__).resolve().parent / path).resolve()

    def _read_csv_rows(self, path: Path) -> List[List[str]]:
        """
        Read CSV rows using a small encoding fallback list.
        """
        encodings = ("utf-8-sig", "utf-8", "latin-1")
        last_error: Optional[Exception] = None

        for encoding in encodings:
            try:
                with path.open("r", newline="", encoding=encoding) as handle:
                    return [list(row) for row in csv.reader(handle)]
            except UnicodeDecodeError as exc:
                last_error = exc

        if last_error is not None:
            raise last_error
        raise RuntimeError(f"Failed to read CSV file: {path}")

    def _load_data(self) -> None:
        """
        Load the CSV data. A specialized parser is tried first, followed by a
        generic numeric parser. If no file is available, a deterministic
        synthetic map is created so the instrument remains usable.
        """
        if not self.data_file.exists():
            warnings.warn(
                f"Data file not found: {self.data_file}. Falling back to synthetic data.",
                RuntimeWarning,
            )
            self._create_synthetic_dataset()
            return

        try:
            rows = self._read_csv_rows(self.data_file)
            parsed = self._parse_explicit_point_csv(rows)
            if not parsed:
                parsed = self._parse_special_figure_csv(rows)
            if not parsed:
                parsed = self._parse_generic_numeric_csv(rows)

            if not parsed:
                raise ValueError("CSV format could not be parsed into a usable 2D map.")

            self._using_synthetic_data = False
        except Exception as exc:
            warnings.warn(
                f"Failed to parse data file {self.data_file!s}: {exc}. "
                "Falling back to synthetic data.",
                RuntimeWarning,
            )
            self._create_synthetic_dataset()

    def _parse_explicit_point_csv(self, rows: Sequence[Sequence[str]]) -> bool:
        """
        Parse a strict long-form CSV with explicit point coordinates.

        Expected columns are equivalent to:
        - k_row
        - k_col
        - intensity
        with one measured map point per row.
        """
        if len(rows) < 2:
            return False

        header = [self._normalize_header(cell) for cell in rows[0]]
        try:
            row_idx = header.index("k_row")
            col_idx = header.index("k_col")
            intensity_idx = header.index("intensity")
        except ValueError:
            return False

        point_rows = []
        for row in rows[1:]:
            if max(row_idx, col_idx, intensity_idx) >= len(row):
                continue
            k_row = self._safe_float(row[row_idx])
            k_col = self._safe_float(row[col_idx])
            intensity = self._safe_float(row[intensity_idx])
            if not (np.isfinite(k_row) and np.isfinite(k_col) and np.isfinite(intensity)):
                continue
            point_rows.append((float(k_row), float(k_col), float(intensity)))

        if not point_rows:
            return False

        points = np.asarray(point_rows, dtype=float)
        row_axis = np.unique(points[:, 0])
        col_axis = np.unique(points[:, 1])
        if row_axis.size == 0 or col_axis.size == 0:
            return False

        row_lookup = {float(value): idx for idx, value in enumerate(row_axis)}
        col_lookup = {float(value): idx for idx, value in enumerate(col_axis)}
        intensity_map = np.full((row_axis.size, col_axis.size), np.nan, dtype=float)

        for k_row, k_col, intensity in point_rows:
            intensity_map[row_lookup[float(k_row)], col_lookup[float(k_col)]] = float(intensity)

        self._row_labels = [f"R{i}" for i in range(row_axis.size)]
        self._column_labels = [f"C{i}" for i in range(col_axis.size)]
        self._row_axis = row_axis.astype(float)
        self._col_axis = col_axis.astype(float)
        self._intensity_map = intensity_map
        self._metadata = {
            "format": "explicit_point_csv",
            "shape": [int(intensity_map.shape[0]), int(intensity_map.shape[1])],
        }
        return True

    def _parse_special_figure_csv(self, rows: Sequence[Sequence[str]]) -> bool:
        """
        Parse the figure-export format indicated by the provided CSV preview.

        Expected structure:
        - metadata row containing row-axis info
        - metadata row containing column-axis info
        - optional blank row(s)
        - label row: empty first cell, then C0, C1, ...
        - data rows: row-label in first cell, intensity values after that
        """
        if not rows:
            return False

        normalized_rows = self._pad_rows(rows)

        row_meta: Optional[Dict[str, Any]] = None
        col_meta: Optional[Dict[str, Any]] = None

        for row in normalized_rows[:10]:
            for cell in row[: min(len(row), 5)]:
                meta = self._parse_axis_metadata(cell)
                if meta is None:
                    continue
                if meta["kind"] == "rows":
                    row_meta = meta
                elif meta["kind"] == "columns":
                    col_meta = meta

        label_row_idx = self._find_column_label_row(normalized_rows)
        if label_row_idx is None:
            return False

        raw_column_labels = [
            str(cell).strip() for cell in normalized_rows[label_row_idx][1:] if str(cell).strip()
        ]
        ncols_declared = int(col_meta["count"]) if col_meta is not None else len(raw_column_labels)
        if ncols_declared <= 0:
            return False

        self._column_labels = raw_column_labels[:ncols_declared]

        matrix_rows: List[List[float]] = []
        row_labels: List[str] = []

        nrows_target = int(row_meta["count"]) if row_meta is not None else None

        for row in normalized_rows[label_row_idx + 1 :]:
            intensity_cells = list(row[1 : 1 + ncols_declared])
            if len(intensity_cells) < ncols_declared:
                intensity_cells += [""] * (ncols_declared - len(intensity_cells))

            if not any(str(cell).strip() for cell in intensity_cells):
                continue

            values = [self._safe_float(cell) for cell in intensity_cells]
            if np.count_nonzero(np.isfinite(values)) == 0:
                continue

            matrix_rows.append(values)
            row_labels.append(str(row[0]).strip())

            if nrows_target is not None and len(matrix_rows) >= nrows_target:
                break

        if len(matrix_rows) == 0:
            return False

        intensity_map = np.asarray(matrix_rows, dtype=float)
        nrows, ncols = intensity_map.shape

        row_axis = self._infer_row_axis(row_labels, row_meta, nrows)
        col_axis = self._infer_col_axis(self._column_labels, col_meta, ncols)

        self._row_labels = row_labels[:nrows]
        self._row_axis = row_axis
        self._col_axis = col_axis
        self._intensity_map = intensity_map

        self._metadata = {
            "format": "special_figure_csv",
            "row_meta": row_meta or {},
            "col_meta": col_meta or {},
            "shape": [int(nrows), int(ncols)],
        }
        return True

    def _parse_generic_numeric_csv(self, rows: Sequence[Sequence[str]]) -> bool:
        """
        Generic numeric parser fallback.

        It converts every cell to float when possible, drops all-NaN rows and
        columns, and tries to interpret the remainder as either:
        - [row_axis, col_axis, matrix] if first row and first column are numeric
        - or a raw numeric matrix otherwise
        """
        if not rows:
            return False

        normalized_rows = self._pad_rows(rows)
        numeric = np.asarray(
            [[self._safe_float(cell) for cell in row] for row in normalized_rows],
            dtype=float,
        )

        row_mask = np.any(np.isfinite(numeric), axis=1)
        col_mask = np.any(np.isfinite(numeric), axis=0)

        if not np.any(row_mask) or not np.any(col_mask):
            return False

        numeric = numeric[row_mask][:, col_mask]
        if numeric.size == 0 or min(numeric.shape) < 1:
            return False

        row_axis: Optional[np.ndarray] = None
        col_axis: Optional[np.ndarray] = None
        intensity_map = numeric

        if numeric.shape[0] >= 3 and numeric.shape[1] >= 3:
            first_row_numeric = np.isfinite(numeric[0, 1:]).sum() >= max(
                2, int(0.9 * (numeric.shape[1] - 1))
            )
            first_col_numeric = np.isfinite(numeric[1:, 0]).sum() >= max(
                2, int(0.9 * (numeric.shape[0] - 1))
            )

            if first_row_numeric and first_col_numeric:
                col_axis = numeric[0, 1:].astype(float)
                row_axis = numeric[1:, 0].astype(float)
                intensity_map = numeric[1:, 1:].astype(float)

        nrows, ncols = intensity_map.shape
        if nrows == 0 or ncols == 0:
            return False

        if row_axis is None or len(row_axis) != nrows:
            row_axis = self._make_uniform_axis(
                nrows,
                self.DEFAULT_ROW_START,
                self.DEFAULT_ROW_DELTA,
            )
        if col_axis is None or len(col_axis) != ncols:
            col_axis = self._make_uniform_axis(
                ncols,
                self.DEFAULT_COL_START,
                self.DEFAULT_COL_DELTA,
            )

        self._row_axis = np.asarray(row_axis, dtype=float)
        self._col_axis = np.asarray(col_axis, dtype=float)
        self._intensity_map = np.asarray(intensity_map, dtype=float)

        self._metadata = {
            "format": "generic_numeric_csv",
            "shape": [int(nrows), int(ncols)],
        }
        return True

    def _create_synthetic_dataset(self) -> None:
        """
        Create a deterministic synthetic map so the instrument can still be used
        when the source file is unavailable.
        """
        self._using_synthetic_data = True
        self._row_axis = self._make_uniform_axis(
            self.DEFAULT_ROW_COUNT,
            self.DEFAULT_ROW_START,
            self.DEFAULT_ROW_DELTA,
        )
        self._col_axis = self._make_uniform_axis(
            self.DEFAULT_COL_COUNT,
            self.DEFAULT_COL_START,
            self.DEFAULT_COL_DELTA,
        )

        k_row, k_col = np.meshgrid(self._row_axis, self._col_axis, indexing="ij")

        bulk_pocket = np.exp(-0.5 * (((k_row + 0.05) / 0.18) ** 2 + ((k_col + 0.02) / 0.14) ** 2))

        arc_center_row = 0.20
        arc_center_col = 0.28
        arc_radius = 0.12
        radius = np.sqrt((k_row - arc_center_row) ** 2 + (k_col - arc_center_col) ** 2)
        arc = np.exp(-0.5 * ((radius - arc_radius) / 0.012) ** 2)
        arc *= np.exp(-0.5 * ((k_row - arc_center_row) / 0.07) ** 2)

        ridge = np.exp(-0.5 * (((k_row + 0.18) / 0.03) ** 2 + ((k_col - 0.10) / 0.18) ** 2))

        background = 0.08 * np.exp(-0.5 * (((k_row) / 0.45) ** 2 + ((k_col) / 0.45) ** 2))

        self._intensity_map = 0.65 * bulk_pocket + 0.85 * arc + 0.35 * ridge + background

        self._row_labels = [f"R{i}" for i in range(self.DEFAULT_ROW_COUNT)]
        self._column_labels = [f"C{i}" for i in range(self.DEFAULT_COL_COUNT)]
        self._metadata = {
            "format": "synthetic",
            "shape": [int(self.DEFAULT_ROW_COUNT), int(self.DEFAULT_COL_COUNT)],
            "row_meta": {
                "kind": "rows",
                "count": self.DEFAULT_ROW_COUNT,
                "start": self.DEFAULT_ROW_START,
                "delta": self.DEFAULT_ROW_DELTA,
                "units": self.MOMENTUM_UNIT,
            },
            "col_meta": {
                "kind": "columns",
                "count": self.DEFAULT_COL_COUNT,
                "start": self.DEFAULT_COL_START,
                "delta": self.DEFAULT_COL_DELTA,
                "units": self.MOMENTUM_UNIT,
            },
        }

    # -------------------------------------------------------------------------
    # Parsing helpers
    # -------------------------------------------------------------------------

    def _pad_rows(self, rows: Sequence[Sequence[str]]) -> List[List[str]]:
        """
        Pad all rows to a common length.
        """
        max_len = max(len(row) for row in rows)
        return [list(row) + [""] * (max_len - len(row)) for row in rows]

    @staticmethod
    def _normalize_header(value: Any) -> str:
        text = str(value).strip().lower()
        return re.sub(r"[^a-z0-9]+", "_", text).strip("_")

    def _parse_axis_metadata(self, text: Any) -> Optional[Dict[str, Any]]:
        """
        Parse metadata strings like:
        'Rows: 1130  Start: -0.7148  Delta: 0.00121153  Units: Å^-1'
        """
        if text is None:
            return None

        text_str = str(text).strip()
        if not text_str:
            return None

        match = self._META_PATTERN.search(text_str)
        if match is None:
            return None

        kind = match.group(1).strip().lower()
        count = int(match.group(2))
        start = float(match.group(3))
        delta = float(match.group(4))
        units = match.group(5).strip()

        return {
            "kind": "rows" if kind.startswith("row") else "columns",
            "count": count,
            "start": start,
            "delta": delta,
            "units": units,
        }

    def _find_column_label_row(self, rows: Sequence[Sequence[str]]) -> Optional[int]:
        """
        Find the row containing C0, C1, C2, ... style labels.
        """
        for idx, row in enumerate(rows):
            labels = [str(cell).strip() for cell in row[1:] if str(cell).strip()]
            if len(labels) < 8:
                continue
            matches = sum(bool(self._COLUMN_LABEL_PATTERN.fullmatch(label)) for label in labels)
            if matches >= max(8, int(0.8 * len(labels))):
                return idx
        return None

    def _infer_row_axis(
        self,
        row_labels: Sequence[str],
        row_meta: Optional[Dict[str, Any]],
        nrows: int,
    ) -> np.ndarray:
        """
        Infer the row axis from numeric row labels or from metadata.
        """
        numeric_labels = np.asarray(
            [self._safe_float(lbl) for lbl in row_labels[:nrows]], dtype=float
        )
        if self._is_monotonic_numeric_axis(numeric_labels):
            return numeric_labels

        start = row_meta["start"] if row_meta is not None else self.DEFAULT_ROW_START
        delta = row_meta["delta"] if row_meta is not None else self.DEFAULT_ROW_DELTA
        return self._make_uniform_axis(nrows, float(start), float(delta))

    def _infer_col_axis(
        self,
        col_labels: Sequence[str],
        col_meta: Optional[Dict[str, Any]],
        ncols: int,
    ) -> np.ndarray:
        """
        Infer the column axis from numeric labels or from metadata.
        """
        numeric_labels = np.asarray(
            [self._safe_float(lbl) for lbl in col_labels[:ncols]], dtype=float
        )
        if self._is_monotonic_numeric_axis(numeric_labels):
            return numeric_labels

        start = col_meta["start"] if col_meta is not None else self.DEFAULT_COL_START
        delta = col_meta["delta"] if col_meta is not None else self.DEFAULT_COL_DELTA
        return self._make_uniform_axis(ncols, float(start), float(delta))

    def _is_monotonic_numeric_axis(self, axis: np.ndarray) -> bool:
        """
        Return True if an array is finite and strictly monotonic.
        """
        if axis.ndim != 1 or axis.size < 2:
            return False
        if not np.all(np.isfinite(axis)):
            return False
        diffs = np.diff(axis)
        return bool(np.all(diffs > 0) or np.all(diffs < 0))

    def _make_uniform_axis(self, count: int, start: float, delta: float) -> np.ndarray:
        """
        Construct a uniformly sampled axis.
        """
        return start + delta * np.arange(int(count), dtype=float)

    def _safe_float(self, value: Any) -> float:
        """
        Convert a CSV cell to float where possible, otherwise NaN.
        """
        if value is None:
            return float("nan")

        if isinstance(value, (float, int, np.floating, np.integer)):
            return float(value)

        text = str(value).strip()
        if text == "":
            return float("nan")

        lowered = text.lower()
        if lowered in {"nan", "na", "null", "none"}:
            return float("nan")

        try:
            return float(text)
        except Exception:
            return float("nan")

    # -------------------------------------------------------------------------
    # Dataset cleanup and analysis
    # -------------------------------------------------------------------------

    def _sanitize_dataset(self) -> None:
        """
        Make sure axes and data shapes are consistent and interpolation-safe.
        """
        self._intensity_map = np.asarray(self._intensity_map, dtype=float)
        if self._intensity_map.ndim != 2 or min(self._intensity_map.shape) < 1:
            raise ValueError("Intensity data must be a non-empty 2D array.")

        nrows, ncols = self._intensity_map.shape

        if self._row_axis.size != nrows:
            self._row_axis = self._make_uniform_axis(
                nrows, self.DEFAULT_ROW_START, self.DEFAULT_ROW_DELTA
            )
        if self._col_axis.size != ncols:
            self._col_axis = self._make_uniform_axis(
                ncols, self.DEFAULT_COL_START, self.DEFAULT_COL_DELTA
            )

        self._row_axis = np.asarray(self._row_axis, dtype=float)
        self._col_axis = np.asarray(self._col_axis, dtype=float)

        if self._row_axis[0] > self._row_axis[-1]:
            self._row_axis = self._row_axis[::-1]
            self._intensity_map = self._intensity_map[::-1, :]

        if self._col_axis[0] > self._col_axis[-1]:
            self._col_axis = self._col_axis[::-1]
            self._intensity_map = self._intensity_map[:, ::-1]

        if not np.all(np.diff(self._row_axis) > 0):
            self._row_axis = np.linspace(
                float(np.nanmin(self._row_axis)), float(np.nanmax(self._row_axis)), nrows
            )

        if not np.all(np.diff(self._col_axis) > 0):
            self._col_axis = np.linspace(
                float(np.nanmin(self._col_axis)), float(np.nanmax(self._col_axis)), ncols
            )

        if not np.any(np.isfinite(self._intensity_map)):
            self._intensity_map = np.zeros_like(self._intensity_map, dtype=float)

        finite_values = self._intensity_map[np.isfinite(self._intensity_map)]
        fill_value = float(np.nanmedian(finite_values)) if finite_values.size else 0.0
        self._interp_map = np.where(
            np.isfinite(self._intensity_map), self._intensity_map, fill_value
        )

        self._row_min = float(self._row_axis[0])
        self._row_max = float(self._row_axis[-1])
        self._col_min = float(self._col_axis[0])
        self._col_max = float(self._col_axis[-1])

        if self._row_axis.size > 1:
            self._row_step = float(np.nanmedian(np.diff(self._row_axis)))
        if self._col_axis.size > 1:
            self._col_step = float(np.nanmedian(np.diff(self._col_axis)))

    def _setup_interpolator(self) -> None:
        """
        Build a regular-grid interpolator when SciPy is available.
        """
        if HAS_SCIPY:
            self._interpolator = RegularGridInterpolator(
                (self._row_axis, self._col_axis),
                self._interp_map,
                bounds_error=False,
                fill_value=np.nan,
            )
        else:
            self._interpolator = None

    def _analyze_map(self) -> None:
        """
        Compute summary quantities from the loaded map.
        """
        finite_mask = np.isfinite(self._intensity_map)
        finite_values = self._intensity_map[finite_mask]

        if finite_values.size == 0:
            self._intensity_min = 0.0
            self._intensity_max = 0.0
            self._intensity_median = 0.0
            self._peak_k_row = float(self._row_axis[len(self._row_axis) // 2])
            self._peak_k_col = float(self._col_axis[len(self._col_axis) // 2])
            self._peak_intensity = 0.0
            self._dominant_orientation_deg = 0.0
            self._orientation_anisotropy = 1.0
            return

        self._intensity_min = float(np.nanmin(finite_values))
        self._intensity_max = float(np.nanmax(finite_values))
        self._intensity_median = float(np.nanmedian(finite_values))

        peak_flat_index = int(np.nanargmax(self._intensity_map))
        peak_row_idx, peak_col_idx = np.unravel_index(peak_flat_index, self._intensity_map.shape)
        self._peak_k_row = float(self._row_axis[peak_row_idx])
        self._peak_k_col = float(self._col_axis[peak_col_idx])
        self._peak_intensity = float(self._intensity_map[peak_row_idx, peak_col_idx])

        orientation_deg, anisotropy = self._compute_orientation_metrics()
        self._dominant_orientation_deg = float(orientation_deg)
        self._orientation_anisotropy = float(anisotropy)

    def _compute_orientation_metrics(self) -> Tuple[float, float]:
        """
        Estimate a dominant orientation from the brightest portion of the map
        using a simple weighted covariance analysis.
        """
        finite_mask = np.isfinite(self._intensity_map)
        finite_values = self._intensity_map[finite_mask]
        if finite_values.size < 3:
            return 0.0, 1.0

        threshold = float(np.nanpercentile(finite_values, 98.0))
        bright_mask = finite_mask & (self._intensity_map >= threshold)

        if np.count_nonzero(bright_mask) < 10:
            threshold = float(np.nanpercentile(finite_values, 92.0))
            bright_mask = finite_mask & (self._intensity_map >= threshold)

        if np.count_nonzero(bright_mask) < 3:
            return 0.0, 1.0

        k_row_grid, k_col_grid = np.meshgrid(self._row_axis, self._col_axis, indexing="ij")

        coords = np.column_stack(
            [
                k_col_grid[bright_mask],  # x-like
                k_row_grid[bright_mask],  # y-like
            ]
        )

        weights = self._intensity_map[bright_mask].astype(float)
        weights = weights - np.nanmin(weights) + 1e-12
        weight_sum = float(np.sum(weights))
        if not np.isfinite(weight_sum) or weight_sum <= 0:
            return 0.0, 1.0

        centroid = np.sum(coords * weights[:, None], axis=0) / weight_sum
        centered = coords - centroid[None, :]
        weighted = centered * np.sqrt(weights[:, None])

        covariance = (weighted.T @ weighted) / weight_sum
        if covariance.shape != (2, 2) or not np.all(np.isfinite(covariance)):
            return 0.0, 1.0

        evals, evecs = np.linalg.eigh(covariance)
        if not np.all(np.isfinite(evals)) or not np.all(np.isfinite(evecs)):
            return 0.0, 1.0

        order = np.argsort(evals)
        min_eval = float(max(evals[order[0]], 1e-18))
        max_eval = float(max(evals[order[1]], 1e-18))
        principal_vec = evecs[:, order[1]]

        angle_deg = float(np.degrees(np.arctan2(principal_vec[1], principal_vec[0])))
        angle_deg = ((angle_deg + 90.0) % 180.0) - 90.0

        anisotropy = float(np.sqrt(max_eval / min_eval))
        anisotropy = min(max(anisotropy, 1.0), 1e6)

        return angle_deg, anisotropy

    def _initialize_parameter_state(self) -> None:
        """
        Initialize internal storage for settable parameters.
        """
        now = time.time()
        center_row = 0.5 * (self._row_min + self._row_max)
        center_col = 0.5 * (self._col_min + self._col_max)
        default_halfwidth = max(0.02, 5.0 * max(abs(self._row_step), abs(self._col_step)))
        max_halfwidth = 0.5 * max(self._row_max - self._row_min, self._col_max - self._col_min)
        default_halfwidth = min(default_halfwidth, max_halfwidth)

        self._param_values = {
            "k_row": float(center_row),
            "k_col": float(center_col),
            "roi_center_k_row": float(self._peak_k_row),
            "roi_center_k_col": float(self._peak_k_col),
            "roi_halfwidth": float(default_halfwidth),
        }
        self._param_timestamps = {key: now for key in self._param_values}
        self._rate_limits = {}

    # -------------------------------------------------------------------------
    # QCoDeS parameter setup
    # -------------------------------------------------------------------------

    def _setup_parameters(self) -> None:
        """
        Register QCoDeS parameters.
        """
        max_halfwidth = 0.5 * max(self._row_max - self._row_min, self._col_max - self._col_min)

        self.add_parameter(
            "k_row",
            label="Row momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_k_row,
            set_cmd=self._set_k_row,
            vals=Numbers(self._row_min, self._row_max),
        )

        self.add_parameter(
            "k_col",
            label="Column momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_k_col,
            set_cmd=self._set_k_col,
            vals=Numbers(self._col_min, self._col_max),
        )

        self.add_parameter(
            "roi_center_k_row",
            label="ROI center row momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_roi_center_k_row,
            set_cmd=self._set_roi_center_k_row,
            vals=Numbers(self._row_min, self._row_max),
        )

        self.add_parameter(
            "roi_center_k_col",
            label="ROI center column momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_roi_center_k_col,
            set_cmd=self._set_roi_center_k_col,
            vals=Numbers(self._col_min, self._col_max),
        )

        self.add_parameter(
            "roi_halfwidth",
            label="ROI half-width",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_roi_halfwidth,
            set_cmd=self._set_roi_halfwidth,
            vals=Numbers(0.0, max_halfwidth),
        )

        self.add_parameter(
            "interpolation_mode",
            label="Interpolation mode",
            get_cmd=self._get_interpolation_mode,
            set_cmd=self._set_interpolation_mode,
            vals=Enum("linear", "nearest"),
        )

        self.add_parameter(
            "intensity",
            label="Interpolated intensity",
            unit=self.INTENSITY_UNIT,
            get_cmd=self._get_intensity,
        )

        self.add_parameter(
            "normalized_intensity",
            label="Normalized intensity",
            unit="",
            get_cmd=self._get_normalized_intensity,
        )

        self.add_parameter(
            "peak_k_row",
            label="Peak row momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_peak_k_row,
        )

        self.add_parameter(
            "peak_k_col",
            label="Peak column momentum",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_peak_k_col,
        )

        self.add_parameter(
            "peak_intensity",
            label="Peak intensity",
            unit=self.INTENSITY_UNIT,
            get_cmd=self._get_peak_intensity,
        )

        self.add_parameter(
            "roi_mean_intensity",
            label="ROI mean intensity",
            unit=self.INTENSITY_UNIT,
            get_cmd=self._get_roi_mean_intensity,
        )

        self.add_parameter(
            "roi_peak_intensity",
            label="ROI peak intensity",
            unit=self.INTENSITY_UNIT,
            get_cmd=self._get_roi_peak_intensity,
        )

        self.add_parameter(
            "dominant_orientation_deg",
            label="Dominant orientation",
            unit="deg",
            get_cmd=self._get_dominant_orientation_deg,
        )

        self.add_parameter(
            "orientation_anisotropy",
            label="Orientation anisotropy",
            unit="",
            get_cmd=self._get_orientation_anisotropy,
        )

        self.add_parameter(
            "feature_summary",
            label="Feature summary",
            get_cmd=self.infer_feature_summary,
        )

        self.add_parameter(
            "row_axis",
            label="Row momentum axis",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_row_axis,
            snapshot_value=False,
        )

        self.add_parameter(
            "col_axis",
            label="Column momentum axis",
            unit=self.MOMENTUM_UNIT,
            get_cmd=self._get_col_axis,
            snapshot_value=False,
        )

        self.add_parameter(
            "intensity_map",
            label="Intensity map",
            unit=self.INTENSITY_UNIT,
            get_cmd=self._get_intensity_map,
            snapshot_value=False,
        )

        self.parameters[
            "k_row"
        ].__doc__ = "Row momentum coordinate reconstructed from the CSV row-axis metadata."
        self.parameters[
            "k_col"
        ].__doc__ = "Column momentum coordinate reconstructed from the CSV column-axis metadata."
        self.parameters[
            "intensity"
        ].__doc__ = "Interpolated 2D map intensity at the currently selected (k_row, k_col)."
        self.parameters[
            "roi_center_k_row"
        ].__doc__ = "Row-momentum center of the candidate region of interest."
        self.parameters[
            "roi_center_k_col"
        ].__doc__ = "Column-momentum center of the candidate region of interest."
        self.parameters[
            "roi_halfwidth"
        ].__doc__ = "Half-width of the square region of interest used for ROI metrics."
        self.parameters[
            "dominant_orientation_deg"
        ].__doc__ = (
            "Orientation of the brightest elongated part of the map, estimated by weighted PCA."
        )
        self.parameters[
            "feature_summary"
        ].__doc__ = "A short qualitative summary of the dominant map feature and its orientation."

    # -------------------------------------------------------------------------
    # Setters and getters for settable parameters
    # -------------------------------------------------------------------------

    def _set_numeric_parameter(
        self, name: str, value: float, max_rate: Optional[float] = None
    ) -> None:
        """
        Store a numeric parameter, optionally enforcing a maximum sweep rate in
        units per second.
        """
        new_value = float(value)
        now = time.time()

        if max_rate is not None:
            old_time = self._param_timestamps.get(name, now)
            old_value = self._param_values.get(name, new_value)
            dt = now - old_time
            if dt > 0:
                rate = abs(new_value - old_value) / dt
                if rate > max_rate:
                    raise ValueError(
                        f"Sweep rate {rate:.6g} {name}/s exceeds maximum allowed "
                        f"rate of {max_rate:.6g} for parameter '{name}'."
                    )

        self._param_values[name] = new_value
        self._param_timestamps[name] = now

    def _get_k_row(self) -> float:
        return float(self._param_values["k_row"])

    def _set_k_row(self, value: float) -> None:
        self._set_numeric_parameter("k_row", value, self._rate_limits.get("k_row"))

    def _get_k_col(self) -> float:
        return float(self._param_values["k_col"])

    def _set_k_col(self, value: float) -> None:
        self._set_numeric_parameter("k_col", value, self._rate_limits.get("k_col"))

    def _get_roi_center_k_row(self) -> float:
        return float(self._param_values["roi_center_k_row"])

    def _set_roi_center_k_row(self, value: float) -> None:
        self._set_numeric_parameter(
            "roi_center_k_row", value, self._rate_limits.get("roi_center_k_row")
        )

    def _get_roi_center_k_col(self) -> float:
        return float(self._param_values["roi_center_k_col"])

    def _set_roi_center_k_col(self, value: float) -> None:
        self._set_numeric_parameter(
            "roi_center_k_col", value, self._rate_limits.get("roi_center_k_col")
        )

    def _get_roi_halfwidth(self) -> float:
        return float(self._param_values["roi_halfwidth"])

    def _set_roi_halfwidth(self, value: float) -> None:
        self._set_numeric_parameter("roi_halfwidth", value, self._rate_limits.get("roi_halfwidth"))

    def _get_interpolation_mode(self) -> str:
        return str(self._interpolation_mode)

    def _set_interpolation_mode(self, value: str) -> None:
        self._interpolation_mode = str(value)

    # -------------------------------------------------------------------------
    # Interpolation and measurement methods
    # -------------------------------------------------------------------------

    def _evaluate_intensity(self, k_row: float, k_col: float, mode: Optional[str] = None) -> float:
        """
        Evaluate the map at the requested momentum coordinate.
        """
        interp_mode = str(mode or self._interpolation_mode).lower()

        if (
            k_row < self._row_min
            or k_row > self._row_max
            or k_col < self._col_min
            or k_col > self._col_max
        ):
            return float("nan")

        if interp_mode == "nearest":
            return self._nearest_value(k_row, k_col)

        if self._interpolator is not None:
            value = self._interpolator((float(k_row), float(k_col)))
            if isinstance(value, np.ndarray):
                value = value.item()
            return float(value) if np.isfinite(value) else float("nan")

        return self._manual_bilinear_value(k_row, k_col)

    def _nearest_value(self, k_row: float, k_col: float) -> float:
        """
        Nearest-neighbor sampling on the regular momentum grid.
        """
        row_idx = int(np.argmin(np.abs(self._row_axis - k_row)))
        col_idx = int(np.argmin(np.abs(self._col_axis - k_col)))
        return float(self._interp_map[row_idx, col_idx])

    def _manual_bilinear_value(self, k_row: float, k_col: float) -> float:
        """
        Manual bilinear interpolation fallback for environments without SciPy.
        """
        i1 = int(np.searchsorted(self._row_axis, k_row, side="left"))
        j1 = int(np.searchsorted(self._col_axis, k_col, side="left"))

        if i1 <= 0:
            i0 = i1 = 0
        elif i1 >= len(self._row_axis):
            i0 = i1 = len(self._row_axis) - 1
        else:
            i0 = i1 - 1

        if j1 <= 0:
            j0 = j1 = 0
        elif j1 >= len(self._col_axis):
            j0 = j1 = len(self._col_axis) - 1
        else:
            j0 = j1 - 1

        if i0 == i1 and j0 == j1:
            return float(self._interp_map[i0, j0])

        r0 = float(self._row_axis[i0])
        r1 = float(self._row_axis[i1])
        c0 = float(self._col_axis[j0])
        c1 = float(self._col_axis[j1])

        t = 0.0 if r1 == r0 else (k_row - r0) / (r1 - r0)
        u = 0.0 if c1 == c0 else (k_col - c0) / (c1 - c0)

        f00 = float(self._interp_map[i0, j0])
        f10 = float(self._interp_map[i1, j0])
        f01 = float(self._interp_map[i0, j1])
        f11 = float(self._interp_map[i1, j1])

        return float(
            (1.0 - t) * (1.0 - u) * f00 + t * (1.0 - u) * f10 + (1.0 - t) * u * f01 + t * u * f11
        )

    def _get_intensity(self) -> float:
        return self._evaluate_intensity(self._get_k_row(), self._get_k_col())

    def _get_normalized_intensity(self) -> float:
        value = self._get_intensity()
        denom = self._intensity_max - self._intensity_min
        if not np.isfinite(value) or denom <= 0:
            return 0.0
        return float((value - self._intensity_min) / denom)

    # -------------------------------------------------------------------------
    # Derived measurement getters
    # -------------------------------------------------------------------------

    def _get_peak_k_row(self) -> float:
        return float(self._peak_k_row)

    def _get_peak_k_col(self) -> float:
        return float(self._peak_k_col)

    def _get_peak_intensity(self) -> float:
        return float(self._peak_intensity)

    def _get_dominant_orientation_deg(self) -> float:
        return float(self._dominant_orientation_deg)

    def _get_orientation_anisotropy(self) -> float:
        return float(self._orientation_anisotropy)

    def _get_row_axis(self) -> np.ndarray:
        return self._row_axis.copy()

    def _get_col_axis(self) -> np.ndarray:
        return self._col_axis.copy()

    def _get_intensity_map(self) -> np.ndarray:
        return self._intensity_map.copy()

    def _roi_mask(self) -> np.ndarray:
        """
        Build a square ROI mask centered on the current ROI center.
        """
        center_row = self._get_roi_center_k_row()
        center_col = self._get_roi_center_k_col()
        halfwidth = self._get_roi_halfwidth()

        row_mask = np.abs(self._row_axis - center_row) <= halfwidth
        col_mask = np.abs(self._col_axis - center_col) <= halfwidth
        return np.outer(row_mask, col_mask)

    def _get_roi_mean_intensity(self) -> float:
        mask = self._roi_mask()
        values = self._intensity_map[mask]
        values = values[np.isfinite(values)]
        if values.size == 0:
            return float("nan")
        return float(np.nanmean(values))

    def _get_roi_peak_intensity(self) -> float:
        mask = self._roi_mask()
        values = self._intensity_map[mask]
        values = values[np.isfinite(values)]
        if values.size == 0:
            return float("nan")
        return float(np.nanmax(values))

    # -------------------------------------------------------------------------
    # Convenience methods
    # -------------------------------------------------------------------------

    def set_roi_to_peak(self) -> None:
        """
        Move the ROI center to the current global map peak.
        """
        self.roi_center_k_row(self._peak_k_row)
        self.roi_center_k_col(self._peak_k_col)

    def extract_row_linecut(self, k_row: Optional[float] = None) -> np.ndarray:
        """
        Return a linecut along k_col at the nearest row-axis position.
        """
        if k_row is None:
            k_row = self._get_k_row()
        row_idx = int(np.argmin(np.abs(self._row_axis - float(k_row))))
        return self._intensity_map[row_idx, :].copy()

    def extract_col_linecut(self, k_col: Optional[float] = None) -> np.ndarray:
        """
        Return a linecut along k_row at the nearest column-axis position.
        """
        if k_col is None:
            k_col = self._get_k_col()
        col_idx = int(np.argmin(np.abs(self._col_axis - float(k_col))))
        return self._intensity_map[:, col_idx].copy()

    def candidate_region(self) -> Dict[str, float]:
        """
        Return a simple candidate-region dictionary for follow-up targeting.
        """
        return {
            "k_row": float(self._get_roi_center_k_row()),
            "k_col": float(self._get_roi_center_k_col()),
            "roi_halfwidth": float(self._get_roi_halfwidth()),
            "roi_mean_intensity": float(self._get_roi_mean_intensity()),
            "roi_peak_intensity": float(self._get_roi_peak_intensity()),
            "dominant_orientation_deg": float(self._get_dominant_orientation_deg()),
        }

    def infer_feature_summary(self) -> str:
        """
        Produce a brief qualitative summary of the dominant map feature.
        """
        angle = float(self._dominant_orientation_deg)
        anis = float(self._orientation_anisotropy)

        if abs(angle) <= 15.0:
            orientation_text = "aligned mainly along k_col"
        elif abs(abs(angle) - 90.0) <= 15.0:
            orientation_text = "aligned mainly along k_row"
        elif angle > 0:
            orientation_text = "tilted from lower-left to upper-right"
        else:
            orientation_text = "tilted from upper-left to lower-right"

        if anis >= 3.0:
            feature_text = "a strongly elongated bright feature"
        elif anis >= 1.5:
            feature_text = "a moderately elongated bright feature"
        else:
            feature_text = "a comparatively compact bright feature"

        return (
            f"The map shows {feature_text}, {orientation_text}, with strongest "
            f"intensity near k_row={self._peak_k_row:.4f} {self.MOMENTUM_UNIT} and "
            f"k_col={self._peak_k_col:.4f} {self.MOMENTUM_UNIT}. "
            f"The ROI controls can be used to target this candidate region for "
            f"more detailed follow-up inspection."
        )

    # -------------------------------------------------------------------------
    # Instrument metadata and snapshots
    # -------------------------------------------------------------------------

    def get_idn(self) -> Dict[str, str]:
        """
        Return instrument identification information.
        """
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
        Extend the base snapshot with dataset metadata.
        """
        snap = super().snapshot_base(update, params_to_skip_update)
        snap["data_file"] = str(self.data_file)
        snap["using_synthetic_data"] = bool(self._using_synthetic_data)
        snap["map_shape"] = [int(self._intensity_map.shape[0]), int(self._intensity_map.shape[1])]
        snap["row_range"] = [float(self._row_min), float(self._row_max)]
        snap["col_range"] = [float(self._col_min), float(self._col_max)]
        snap["peak_position"] = {
            "k_row": float(self._peak_k_row),
            "k_col": float(self._peak_k_col),
            "intensity": float(self._peak_intensity),
        }
        snap["dominant_orientation_deg"] = float(self._dominant_orientation_deg)
        snap["orientation_anisotropy"] = float(self._orientation_anisotropy)
        snap["metadata"] = {
            "format": str(self._metadata.get("format", "unknown")),
            "shape": list(self._metadata.get("shape", [])),
        }
        return snap

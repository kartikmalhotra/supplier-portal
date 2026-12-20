"""Opening a workbook that somebody outside the company uploaded.

An .xlsx is a ZIP archive of XML files, so three things are checked before any spreadsheet library
touches it: that it is a ZIP at all, that it does not expand into something enormous (a "zip bomb"),
and that it has the parts a workbook must have. The XML is then parsed with defusedxml, which refuses
entity-expansion and external-entity tricks. Formulas are never evaluated and macros are never run:
openpyxl only reads the values Excel cached the last time the file was saved.
"""

from __future__ import annotations

import io
import zipfile
from dataclasses import dataclass, field

from openpyxl import load_workbook
from openpyxl.workbook import Workbook

ZIP_MAGIC = b"PK\x03\x04"
#: Old binary Office files, and workbooks encrypted with a password, are OLE compound files.
OLE_MAGIC = bytes.fromhex("d0cf11e0a1b11ae1")
MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024
MAX_COMPRESSION_RATIO = 200
MAX_ARCHIVE_ENTRIES = 5_000
#: Scan limits. A cost breakdown is a small table; anything beyond these is not read.
MAX_SHEETS = 20
MAX_SCAN_ROWS = 200
MAX_SCAN_COLS = 60
MAX_DATA_ROWS = 500


class ExtractionError(Exception):
    """The file cannot be read at all. The API marks the upload as failed and shows `message` to the supplier."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Cell:
    value: object
    coordinate: str
    number_format: str | None = None


@dataclass
class Sheet:
    name: str
    hidden: bool
    #: Rows as read, top-left at [0][0], limited to the scan window.
    rows: list[list[Cell]] = field(default_factory=list)


@dataclass
class OpenedWorkbook:
    sheets: list[Sheet]
    has_macros: bool
    #: Coordinates per sheet that hold a formula. Filled lazily by `formula_cells`.
    _data: bytes = b""
    _formulas: dict[str, set[str]] | None = None

    def is_formula(self, sheet: str, coordinate: str) -> bool:
        """True when the cell holds a formula. Used to explain an empty value: the file was never recalculated."""
        if self._formulas is None:
            self._formulas = _formula_cells(self._data)
        return coordinate in self._formulas.get(sheet, set())


def open_workbook(data: bytes) -> OpenedWorkbook:
    has_macros = _inspect_archive(data)
    damaged = ExtractionError(
        "UNREADABLE_WORKBOOK",
        "This workbook is damaged and cannot be opened. Save it again from Excel as .xlsx and upload it.",
    )
    # Everything in this block is parsing of supplier-controlled bytes, and a hostile or broken file can
    # make a parser raise almost anything. Whatever it raises, the cause is the file, so the answer is the
    # same: unreadable. Running out of memory is the one exception; that is our problem, not the file's.
    try:
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True, keep_links=False)
    except MemoryError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise damaged from exc
    try:
        return OpenedWorkbook(sheets=_read_sheets(workbook), has_macros=has_macros, _data=data)
    except MemoryError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise damaged from exc
    finally:
        workbook.close()


def _inspect_archive(data: bytes) -> bool:
    if not zipfile.is_zipfile(io.BytesIO(data)):
        if data[:4] == ZIP_MAGIC:
            # It starts like a workbook but the archive is not complete: a cut-off upload or a damaged file.
            raise ExtractionError("UNREADABLE_WORKBOOK", "This workbook is incomplete or damaged and cannot be opened. Save it again from Excel as .xlsx and upload it.")
        if data[:8] == OLE_MAGIC:
            raise ExtractionError(
                "NOT_A_WORKBOOK",
                "This file is in the old .xls format or is password-protected. Save it as an unprotected .xlsx and upload it again.",
            )
        raise ExtractionError("NOT_A_WORKBOOK", "This file is not an Excel workbook. Upload the cost breakdown as .xlsx.")
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entries = archive.infolist()
            names = {entry.filename for entry in entries}
            if len(entries) > MAX_ARCHIVE_ENTRIES:
                raise ExtractionError("WORKBOOK_TOO_LARGE", "This workbook has too many parts to process.")
            uncompressed = sum(entry.file_size for entry in entries)
            compressed = max(sum(entry.compress_size for entry in entries), 1)
            if uncompressed > MAX_UNCOMPRESSED_BYTES or uncompressed / compressed > MAX_COMPRESSION_RATIO:
                raise ExtractionError("WORKBOOK_TOO_LARGE", "This workbook expands to more data than the portal accepts.")
            if "xl/workbook.xml" not in names:
                raise ExtractionError("NOT_A_WORKBOOK", "This file is a ZIP archive but not an Excel workbook.")
            return any(name.endswith("vbaProject.bin") for name in names)
    except zipfile.BadZipFile as exc:
        raise ExtractionError("UNREADABLE_WORKBOOK", "This workbook is damaged and cannot be opened. Save it again from Excel as .xlsx and upload it.") from exc


def _read_sheets(workbook: Workbook) -> list[Sheet]:
    sheets: list[Sheet] = []
    for worksheet in workbook.worksheets[:MAX_SHEETS]:
        # Some writers store wrong dimensions; iterating with explicit limits does not rely on them.
        rows: list[list[Cell]] = []
        for row in worksheet.iter_rows(min_row=1, max_row=MAX_SCAN_ROWS + MAX_DATA_ROWS, max_col=MAX_SCAN_COLS):
            cells = [
                Cell(value=cell.value, coordinate=cell.coordinate, number_format=getattr(cell, "number_format", None))
                if getattr(cell, "coordinate", None)
                else Cell(value=None, coordinate="")
                for cell in row
            ]
            rows.append(cells)
        sheets.append(Sheet(name=worksheet.title, hidden=worksheet.sheet_state != "visible", rows=rows))
    # Visible sheets first: a hidden sheet is read only if nothing better is found.
    sheets.sort(key=lambda sheet: sheet.hidden)
    return sheets


def _formula_cells(data: bytes) -> dict[str, set[str]]:
    """A second, cheap pass that keeps formulas as text, to tell "empty" from "formula without a cached result"."""
    found: dict[str, set[str]] = {}
    try:
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=False, keep_links=False)
    except Exception:  # noqa: BLE001 - the first pass already opened this file; failing here only loses the explanation
        return found
    try:
        for worksheet in workbook.worksheets[:MAX_SHEETS]:
            cells: set[str] = set()
            for row in worksheet.iter_rows(min_row=1, max_row=MAX_SCAN_ROWS + MAX_DATA_ROWS, max_col=MAX_SCAN_COLS):
                for cell in row:
                    if isinstance(cell.value, str) and cell.value.startswith("=") and getattr(cell, "coordinate", None):
                        cells.add(cell.coordinate)
            found[worksheet.title] = cells
    finally:
        workbook.close()
    return found

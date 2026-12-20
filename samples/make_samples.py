"""Builds the cost breakdown template and the sample workbooks in this folder.

    python samples/make_samples.py

The workbooks are committed, so nobody needs to run this to use the portal. It exists so that the
samples are reproducible and their intended content is written down in one place.

If LibreOffice is installed, the clean sample is passed through it once so that its total formula
carries a calculated result, exactly like a template a supplier filled in and saved from Excel.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from datetime import date
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.worksheet.worksheet import Worksheet

HERE = Path(__file__).resolve().parent
PART_NUMBER = "CV-100-A"
PART_NAME = "Concept vehicle, body and chassis assembly"
RFQ_NUMBER = "RFQ-2026-0001"

HEADERS = ["Part number", "Part name", "Material", "Process", "Overhead", "Tooling", "Logistics", "Margin", "Total unit price"]
HEADER_ROW = 9
FIRST_DATA_ROW = HEADER_ROW + 1

BOLD = Font(bold=True)
HEAD_FILL = PatternFill("solid", fgColor="DDE5ED")
INPUT_FILL = PatternFill("solid", fgColor="FFF8E1")
THIN = Side(style="thin", color="9AA5B1")
BOX = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
MONEY = "#,##0.00"


def template_sheet(wb: Workbook, supplier: str = "", currency: str = "", rfq: str = "") -> Worksheet:
    ws = wb.active
    ws.title = "Cost Breakdown"
    ws["A1"] = "Cost Breakdown"
    ws["A1"].font = Font(bold=True, size=14)
    ws["A2"] = "One row per part. All amounts are per unit, in the quote currency."
    for row, (label, value) in enumerate([("RFQ number", rfq), ("Supplier", supplier), ("Currency", currency), ("Quote date", None)], start=4):
        ws.cell(row=row, column=1, value=label).font = BOLD
        cell = ws.cell(row=row, column=2, value=value)
        cell.fill = INPUT_FILL
        cell.border = BOX
    for column, header in enumerate(HEADERS, start=1):
        cell = ws.cell(row=HEADER_ROW, column=column, value=header)
        cell.font = BOLD
        cell.fill = HEAD_FILL
        cell.border = BOX
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    widths = [16, 42, 12, 12, 12, 12, 12, 12, 16]
    for column, width in enumerate(widths, start=1):
        ws.column_dimensions[chr(64 + column)].width = width
    ws.row_dimensions[HEADER_ROW].height = 30
    ws.freeze_panes = ws.cell(row=FIRST_DATA_ROW, column=3)
    return ws


def data_row(ws: Worksheet, row: int, part: str, name: str, amounts: list[object], total: object) -> None:
    ws.cell(row=row, column=1, value=part).border = BOX
    ws.cell(row=row, column=2, value=name).border = BOX
    for offset, amount in enumerate(amounts):
        cell = ws.cell(row=row, column=3 + offset, value=amount)
        cell.number_format = MONEY
        cell.fill = INPUT_FILL
        cell.border = BOX
    cell = ws.cell(row=row, column=9, value=total)
    cell.number_format = MONEY
    cell.font = BOLD
    cell.border = BOX


def instructions(wb: Workbook) -> None:
    ws = wb.create_sheet("Instructions")
    lines = [
        ("How to fill in this workbook", True),
        ("1. Enter the RFQ number, your company name, the quote currency (ISO code, for example EUR) and the date.", False),
        ("2. Enter one row per part on the RFQ. Keep the part number as written on the RFQ.", False),
        ("3. Enter every cost element as an amount per unit. Do not enter percentages.", False),
        ("4. Total unit price is calculated as the sum of the six cost elements.", False),
        ("", False),
        ("Cost elements", True),
        ("Material: purchased and raw material per unit.", False),
        ("Process: conversion cost per unit (labour, machine time).", False),
        ("Overhead: indirect cost and administration per unit.", False),
        ("Tooling: tooling cost amortised per unit over the quoted volume.", False),
        ("Logistics: packaging and freight per unit to the delivery plant.", False),
        ("Margin: profit per unit.", False),
    ]
    for row, (text, bold) in enumerate(lines, start=1):
        ws.cell(row=row, column=1, value=text).font = Font(bold=bold)
    ws.column_dimensions["A"].width = 110


def build_template() -> Workbook:
    wb = Workbook()
    ws = template_sheet(wb)
    # Three empty rows, each with the total formula in place.
    for row in range(FIRST_DATA_ROW, FIRST_DATA_ROW + 3):
        data_row(ws, row, None, None, [None] * 6, f"=SUM(C{row}:H{row})")
    instructions(wb)
    return wb


def build_clean() -> Workbook:
    """Sample 1: the template filled in correctly. 18.40 + 9.75 + 4.10 + 1.25 + 2.30 + 3.20 = 39.00 EUR."""
    wb = Workbook()
    ws = template_sheet(wb, supplier="Kestrel Castings GmbH", currency="EUR", rfq=RFQ_NUMBER)
    ws["B7"] = date(2026, 12, 14)
    data_row(ws, FIRST_DATA_ROW, PART_NUMBER, PART_NAME, [18.40, 9.75, 4.10, 1.25, 2.30, 3.20], f"=SUM(C{FIRST_DATA_ROW}:H{FIRST_DATA_ROW})")
    instructions(wb)
    return wb


def build_reordered() -> Workbook:
    """Sample 2: the supplier's own layout. Different sheet name, header on another row, columns renamed and
    re-ordered, the currency only in a header, a leading number column and a trailing remarks column.
    17.90 + 10.20 + 4.35 + 1.10 + 2.65 + 3.05 = 39.25 EUR."""
    wb = Workbook()
    ws = wb.active
    ws.title = "Quotation"
    ws["A1"] = "QUOTATION / 見積書"
    ws["A1"].font = Font(bold=True, size=14)
    ws["A2"] = "Nagara Precision Co., Ltd."
    ws["A3"] = f"Your reference: {RFQ_NUMBER}"
    ws["A4"] = "Date: 2026-12-15"
    headers = ["No.", "Item code", "Description", "Unit price (EUR)", "Raw material", "Conversion cost", "Tooling amortisation", "Freight & packaging", "Overheads", "Profit", "Remarks"]
    for column, header in enumerate(headers, start=1):
        cell = ws.cell(row=6, column=column, value=header)
        cell.font = BOLD
        cell.fill = HEAD_FILL
        cell.border = BOX
        cell.alignment = Alignment(horizontal="center", wrap_text=True)
    values = [1, PART_NUMBER, "Body and chassis assy", 39.25, 17.90, 10.20, 1.10, 2.65, 4.35, 3.05, "Tooling amortised over 36,000 units"]
    for column, value in enumerate(values, start=1):
        cell = ws.cell(row=7, column=column, value=value)
        cell.border = BOX
        if isinstance(value, float):
            cell.number_format = MONEY
    ws["A9"] = "Payment terms: 60 days net. Validity: 90 days."
    for column, width in zip("ABCDEFGHIJK", [6, 14, 26, 16, 14, 16, 20, 20, 12, 10, 36]):
        ws.column_dimensions[column].width = width
    return wb


def build_inconsistent() -> Workbook:
    """Sample 3: the template, partly filled and inconsistent.
    Overhead is "TBD", Logistics is empty, the total (41.00) does not match the components given
    (14.20 + 9.80 + 2.10 + 3.00 = 29.10), and the currency is USD on an RFQ issued in EUR."""
    wb = Workbook()
    ws = template_sheet(wb, supplier="Nagara Precision Co., Ltd.", currency="USD", rfq=RFQ_NUMBER)
    ws["B7"] = date(2026, 12, 16)
    data_row(ws, FIRST_DATA_ROW, PART_NUMBER, PART_NAME, [14.20, 9.80, "TBD", 2.10, None, 3.00], 41.00)
    instructions(wb)
    return wb


def recalculate_with_libreoffice(path: Path) -> bool:
    """Round-trips a workbook through LibreOffice so that formulas carry their calculated results."""
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return False
    with tempfile.TemporaryDirectory() as out:
        subprocess.run([soffice, "--headless", "--convert-to", "xlsx:Calc MS Excel 2007 XML", "--outdir", out, str(path)], check=True, capture_output=True, timeout=180)
        shutil.copyfile(Path(out) / path.name, path)
    return True


def main() -> None:
    build_template().save(HERE / "cost-breakdown-template.xlsx")

    clean = HERE / "sample-1-clean.xlsx"
    build_clean().save(clean)
    if recalculate_with_libreoffice(clean):
        cached = load_workbook(clean, data_only=True)["Cost Breakdown"].cell(row=FIRST_DATA_ROW, column=9).value
        assert cached is not None and abs(cached - 39.0) < 1e-9, f"total was not recalculated: {cached!r}"
    else:
        # Without a spreadsheet application the formula would have no stored result, so store the value itself.
        wb = build_clean()
        wb["Cost Breakdown"].cell(row=FIRST_DATA_ROW, column=9, value=39.00)
        wb.save(clean)
        print("LibreOffice not found: sample 1 stores its total as a value, not as a formula", file=sys.stderr)

    build_reordered().save(HERE / "sample-2-reordered-renamed.xlsx")
    build_inconsistent().save(HERE / "sample-3-missing-inconsistent.xlsx")

    # Two files for the "upload a broken workbook" check.
    (HERE / "broken-not-a-workbook.xlsx").write_text("This is a text file with an .xlsx name.\n", encoding="utf-8")
    (HERE / "broken-truncated.xlsx").write_bytes(clean.read_bytes()[:900])

    for path in sorted(HERE.glob("*.xlsx")):
        print(f"{path.name:40s} {path.stat().st_size:>7,d} bytes")


if __name__ == "__main__":
    main()

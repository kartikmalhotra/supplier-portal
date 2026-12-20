"""From workbook bytes to fields with a confidence and reasons for doubt.

The service never decides on the buyer's behalf. Where a cell is empty, unreadable or inconsistent it
returns no value (or the value as found) together with a reason, and the buyer settles it in the portal.

Steps:
    1. open the workbook safely                                  (workbook.py)
    2. find the header row: the row that names the most cost fields, on any sheet, at any position
    3. read the rows under it and map each cell to a template field  (mapping.py, numbers.py)
    4. line the rows up with the parts on the RFQ
    5. check each line: missing values, total against its components
    6. find the quote currency and compare it with the RFQ's
"""

from __future__ import annotations

import unicodedata
from dataclasses import dataclass

from .mapping import Match, cost_fields_found, map_header_row, match_header, normalise
from .models import (
    COMPONENT_FIELDS,
    MONEY_FIELDS,
    Engine,
    Extracted,
    ExtractionContext,
    ExtractionResult,
    Line,
    LineFields,
    Money,
    Reason,
    Source,
    Summary,
    Text,
)
from .numbers import CURRENCY_MARKS, ISO_CODES, Parsed, currency_from_number_format, currency_in, parse_amount
from .workbook import MAX_DATA_ROWS, MAX_SCAN_ROWS, Cell, ExtractionError, OpenedWorkbook, Sheet, open_workbook

ENGINE = Engine(name="workbook-rules", version="1.0.0")

#: Below this a field is treated as doubtful by the API (CONFIDENCE_THRESHOLD in api/src/domain/quoteMath.ts).
DOUBT_THRESHOLD = 0.8
MIN_COST_FIELDS_FOR_HEADER = 3
VALUE_SCORE = {"number": 1.0, "text_number": 0.92, "ambiguous_number": 0.6}
TOTAL_ROW_WORDS = frozenset({"total", "totals", "sum", "subtotal", "sub total", "grand total", "合計", "小計", "总计", "合计"})

FIELD_LABELS = {
    "material": "Material", "process": "Process", "overhead": "Overhead", "tooling": "Tooling",
    "logistics": "Logistics", "margin": "Margin", "total": "Total unit price",
}


@dataclass
class Table:
    sheet: Sheet
    header_index: int
    columns: dict[str, tuple[int, Match]]
    unmapped: list[str]
    duplicates: list[tuple[str, str, str]]


@dataclass
class RawLine:
    row_number: int
    part_number: str
    cells: dict[str, Cell]
    parsed: dict[str, Parsed]


def total_tolerance(total: float) -> float:
    """One cent, or 0.1 % of the total if that is larger. Same rule as the API applies after corrections."""
    return max(0.01, abs(total) * 0.001)


def extract(data: bytes, context: ExtractionContext) -> ExtractionResult:
    opened = open_workbook(data)
    table = _find_table(opened)
    if table is None:
        raise ExtractionError(
            "NO_COST_TABLE",
            "No cost breakdown table was found in this workbook. The header row must name at least three of: "
            "Material, Process, Overhead, Tooling, Logistics, Margin, Total unit price.",
        )

    document_flags: list[Reason] = []
    if opened.has_macros:
        document_flags.append(Reason(code="MACROS_IGNORED", message="The workbook contains macros. They were not run."))
    if table.sheet.hidden:
        document_flags.append(Reason(code="HIDDEN_SHEET_USED", message=f'The cost table was found on the hidden sheet "{table.sheet.name}".'))
    for field, kept, dropped in table.duplicates:
        document_flags.append(
            Reason(
                code="DUPLICATE_COLUMN",
                message=f'Two columns look like {FIELD_LABELS.get(field, field)}: "{kept}" was used and "{dropped}" was ignored.',
                params={"field": field, "used": kept, "ignored": dropped},
            )
        )

    raw_lines = _read_lines(table)
    aligned = _align_to_rfq(raw_lines, context, document_flags)
    lines = [_build_line(opened, table, part, raw) for part, raw in aligned]
    currency = _read_currency(table, raw_lines, context)

    all_fields: list[Extracted] = [currency, *(getattr(line.fields, name) for line in lines for name in MONEY_FIELDS)]
    flagged = sum(1 for f in all_fields if f.reasons or f.confidence < DOUBT_THRESHOLD)
    return ExtractionResult(
        engine=ENGINE,
        sheet=table.sheet.name,
        currency=currency,
        lines=lines,
        document_flags=document_flags,
        unmapped_columns=table.unmapped,
        summary=Summary(lines=len(lines), fields=len(all_fields), flagged=flagged),
    )


# ----------------------------------------------------------------------------- table


def _find_table(opened: OpenedWorkbook) -> Table | None:
    """The best header row in the workbook: most cost fields, then a part-number column, then first found."""
    best: tuple[tuple[int, int], Table] | None = None
    for sheet in opened.sheets:
        for index, row in enumerate(sheet.rows[:MAX_SCAN_ROWS]):
            columns, unmapped, duplicates = map_header_row([cell.value for cell in row])
            found = cost_fields_found(columns)
            if found < MIN_COST_FIELDS_FOR_HEADER:
                continue
            rank = (found, 1 if "part_number" in columns else 0)
            if best is None or rank > best[0]:
                best = (rank, Table(sheet, index, columns, unmapped, duplicates))
    return best[1] if best else None


def _read_lines(table: Table) -> list[RawLine]:
    part_column = table.columns.get("part_number")
    lines: list[RawLine] = []
    blank_run = 0
    for offset, row in enumerate(table.sheet.rows[table.header_index + 1 : table.header_index + 1 + MAX_DATA_ROWS]):
        row_number = table.header_index + 2 + offset
        cells = {field: row[column] for field, (column, _) in table.columns.items() if column < len(row)}
        if all(_is_blank(cell.value) for cell in cells.values()):
            blank_run += 1
            if blank_run >= 3:
                break
            continue
        blank_run = 0

        parsed = {field: parse_amount(cells[field].value) if field in cells else Parsed(None, "empty") for field in MONEY_FIELDS}
        amounts = sum(1 for p in parsed.values() if p.value is not None)
        part_text = _text(cells["part_number"].value) if part_column and "part_number" in cells else ""
        first_text = next((_text(cell.value) for cell in row if not _is_blank(cell.value)), "")
        if normalise(part_text) in TOTAL_ROW_WORDS or normalise(first_text) in TOTAL_ROW_WORDS:
            continue  # a totals row under the table, not a part
        # A part row names a part, or at least carries figures. Anything else is a note.
        if not part_text and amounts < 2:
            continue
        lines.append(RawLine(row_number, part_text, cells, parsed))
    return lines


def _align_to_rfq(lines: list[RawLine], context: ExtractionContext, flags: list[Reason]) -> list[tuple[str, RawLine | None]]:
    """One entry per part on the RFQ, in RFQ order. Parts the supplier left out come back as empty lines."""
    expected = context.expected_parts
    if not expected:
        return [(line.part_number or f"row {line.row_number}", line) for line in lines]

    by_part: dict[str, RawLine] = {}
    for line in lines:
        key = _part_key(line.part_number)
        if not key:
            continue
        if key in by_part:
            flags.append(Reason(code="DUPLICATE_PART", message=f"Part {line.part_number} appears twice; row {by_part[key].row_number} was used.", params={"partNumber": line.part_number, "row": line.row_number}))
            continue
        by_part[key] = line

    expected_keys = {_part_key(p) for p in expected}
    unnamed = [line for line in lines if not _part_key(line.part_number)]
    result: list[tuple[str, RawLine | None]] = []
    for part in expected:
        line = by_part.get(_part_key(part))
        if line is None and len(expected) == 1 and len(lines) == 1 and unnamed:
            # One part asked for, one row quoted, no part number written: it can only be that part.
            line = unnamed[0]
            flags.append(Reason(code="PART_NUMBER_ASSUMED", message=f"The row has no part number. It was read as {part}, the only part on the RFQ.", params={"partNumber": part, "row": line.row_number}))
        if line is None:
            flags.append(Reason(code="PART_NOT_QUOTED", message=f"No row was found for part {part}.", params={"partNumber": part}))
        result.append((part, line))
    for key, line in by_part.items():
        if key not in expected_keys:
            flags.append(Reason(code="UNEXPECTED_PART", message=f"Row {line.row_number} quotes part {line.part_number}, which is not on this RFQ. It was ignored.", params={"partNumber": line.part_number, "row": line.row_number}))
    return result


# ----------------------------------------------------------------------------- fields


def _build_line(opened: OpenedWorkbook, table: Table, part: str, raw: RawLine | None) -> Line:
    fields = {name: _build_field(opened, table, name, raw) for name in MONEY_FIELDS}
    _check_total(fields)
    return Line(part_number=part, row=raw.row_number if raw else 0, fields=LineFields(**fields))


def _build_field(opened: OpenedWorkbook, table: Table, name: str, raw: RawLine | None) -> Money:
    label = FIELD_LABELS[name]
    if raw is None:
        return Money(value=None, confidence=0.0, reasons=[Reason(code="MISSING_VALUE", message=f"{label}: no row was found for this part.")])
    column = table.columns.get(name)
    if column is None or name not in raw.cells:
        return Money(value=None, confidence=0.0, reasons=[Reason(code="COLUMN_NOT_FOUND", message=f"No {label} column was found in the header row.")])

    _, match = column
    cell = raw.cells[name]
    parsed = raw.parsed[name]
    source = Source(sheet=table.sheet.name, cell=cell.coordinate, header=match.header)
    reasons: list[Reason] = []

    if parsed.kind == "empty":
        if cell.coordinate and opened.is_formula(table.sheet.name, cell.coordinate):
            reasons.append(Reason(code="FORMULA_NOT_CALCULATED", message=f"{label} is a formula without a calculated result. Open the file in Excel, save it, and upload it again."))
        else:
            reasons.append(Reason(code="MISSING_VALUE", message=f"{label} is empty."))
        return Money(value=None, confidence=0.0, reasons=reasons, source=source)
    if parsed.kind == "percent":
        reasons.append(Reason(code="PERCENT_VALUE", message=f'{label} is given as a percentage ("{parsed.raw}"). The template asks for an amount per unit.'))
        return Money(value=None, raw=parsed.raw, confidence=0.0, reasons=reasons, source=source)
    if parsed.kind == "not_a_number" or parsed.value is None:
        reasons.append(Reason(code="NOT_A_NUMBER", message=f'{label} contains "{parsed.raw}", which is not an amount.'))
        return Money(value=None, raw=parsed.raw, confidence=0.0, reasons=reasons, source=source)

    confidence = match.score * VALUE_SCORE[parsed.kind]
    if match.kind in ("contains", "fuzzy") and match.score < 0.85:
        reasons.append(Reason(code="HEADER_UNCERTAIN", message=f'The column "{match.header}" was read as {label}. Check that this is right.', params={"header": match.header}))
    if parsed.kind == "ambiguous_number":
        reasons.append(Reason(code="AMBIGUOUS_NUMBER_FORMAT", message=f'{label} is typed as "{parsed.raw}", which can be read in two ways. It was read as {parsed.value:g}.', params={"readAs": parsed.value}))
    if parsed.value < 0:
        reasons.append(Reason(code="NEGATIVE_VALUE", message=f"{label} is negative."))
        confidence = min(confidence, 0.3)
    return Money(
        value=round(parsed.value, 4),
        raw=parsed.raw if parsed.kind != "number" else None,
        confidence=round(confidence, 2),
        reasons=reasons,
        source=source,
    )


def _check_total(fields: dict[str, Money]) -> None:
    """Total unit price must equal the sum of the six components."""
    known = [fields[name].value for name in COMPONENT_FIELDS if fields[name].value is not None]
    missing = [name for name in COMPONENT_FIELDS if fields[name].value is None]
    components_sum = round(sum(known), 4)
    total = fields["total"]
    if total.value is None:
        # Not invented: the buyer sees what the components add up to and decides.
        if total.reasons and not missing:
            total.reasons[0].params = {**(total.reasons[0].params or {}), "componentsSum": components_sum}
        return
    delta = round(total.value - components_sum, 4)
    if not missing and abs(delta) <= total_tolerance(total.value):
        return
    if missing:
        names = ", ".join(FIELD_LABELS[name] for name in missing)
        message = f"Total {total.value:g} cannot be checked: {names} missing. The components given add up to {components_sum:g}."
    else:
        message = f"Total {total.value:g} differs from the sum of its components {components_sum:g} by {delta:g}."
    total.reasons.append(Reason(code="TOTAL_MISMATCH", message=message, params={"total": total.value, "sum": components_sum, "delta": delta, "missing": missing}))
    total.confidence = min(total.confidence, 0.3)


# ----------------------------------------------------------------------------- currency


def _read_currency(table: Table, lines: list[RawLine], context: ExtractionContext) -> Text:
    """Looks for the quote currency where suppliers put it, most explicit place first."""
    candidates: list[tuple[str, float, Source | None]] = []
    sheet = table.sheet

    # 1. A labelled cell above the table: "Currency | EUR", or "Currency: EUR" in one cell.
    for row in sheet.rows[: table.header_index]:
        for index, cell in enumerate(row):
            if not isinstance(cell.value, str):
                continue
            label, _, inline = cell.value.partition(":")
            match = match_header(label)
            if match is None or match.field != "currency":
                continue
            neighbour = next((c for c in row[index + 1 : index + 4] if not _is_blank(c.value)), None)
            text = inline.strip() or (_text(neighbour.value) if neighbour else "")
            source = Source(sheet=sheet.name, cell=(neighbour or cell).coordinate, header=match.header)
            code = _currency_code(text)
            if code:
                candidates.append((code, 0.99 if code in ISO_CODES else 0.5, source))

    # 2. A currency column in the table.
    column = table.columns.get("currency")
    if column:
        for line in lines:
            cell = line.cells.get("currency")
            code = _currency_code(_text(cell.value)) if cell else None
            if code and cell:
                candidates.append((code, 0.95 if code in ISO_CODES else 0.5, Source(sheet=sheet.name, cell=cell.coordinate, header=column[1].header)))
                break

    # 3. A code in a cost header: "Unit price (EUR)".
    for field in MONEY_FIELDS:
        mapped = table.columns.get(field)
        if mapped and mapped[1].currency_hint:
            header_cell = sheet.rows[table.header_index][mapped[0]]
            candidates.append((mapped[1].currency_hint, 0.9, Source(sheet=sheet.name, cell=header_cell.coordinate, header=mapped[1].header)))
            break

    # 4. A currency number format or a sign typed next to an amount.
    for line in lines:
        for field in MONEY_FIELDS:
            cell = line.cells.get(field)
            if cell is None:
                continue
            hint = currency_from_number_format(cell.number_format) or line.parsed[field].currency_hint
            if hint:
                candidates.append((hint, 0.8, Source(sheet=sheet.name, cell=cell.coordinate)))
                break

    if not candidates:
        return Text(value=None, confidence=0.0, reasons=[Reason(code="CURRENCY_MISSING", message="No quote currency was found in the workbook.")])

    code, confidence, source = max(candidates, key=lambda c: c[1])
    reasons: list[Reason] = []
    found = sorted({c[0] for c in candidates})
    if len(found) > 1:
        reasons.append(Reason(code="CURRENCY_AMBIGUOUS", message=f"The workbook mentions more than one currency: {', '.join(found)}. {code} was used.", params={"found": found}))
        confidence = min(confidence, 0.4)
    if code not in ISO_CODES:
        reasons.append(Reason(code="CURRENCY_UNKNOWN", message=f'"{code}" is not a currency code the portal knows.'))
    expected = context.rfq_currency.upper()
    if code != expected:
        reasons.append(Reason(code="CURRENCY_MISMATCH", message=f"The quote is in {code}. The RFQ asks for {expected}.", params={"quoted": code, "expected": expected}))
    return Text(value=code, confidence=round(confidence, 2), reasons=reasons, source=source)


def _currency_code(text: str) -> str | None:
    text = unicodedata.normalize("NFKC", text).strip()
    if not text:
        return None
    upper = text.upper()
    if upper in ISO_CODES:
        return upper
    hinted = currency_in(upper)
    if hinted:
        return hinted
    for mark, code in CURRENCY_MARKS.items():
        if mark in text and code:
            return code
    return upper if len(upper) == 3 and upper.isalpha() else None


# ----------------------------------------------------------------------------- helpers


def _is_blank(value: object) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _text(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return unicodedata.normalize("NFKC", str(value)).strip()


def _part_key(part_number: str) -> str:
    return "".join(unicodedata.normalize("NFKC", part_number).upper().split())

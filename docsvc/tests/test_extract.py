"""Edge cases, each built as a small workbook in memory so the test shows exactly what the supplier sent."""

from __future__ import annotations

import io
import zipfile

import pytest
from openpyxl import Workbook

from app.extract import extract, total_tolerance
from app.models import MONEY_FIELDS, ExtractionContext, ExtractionResult
from app.workbook import ExtractionError

HEADERS = ["Part number", "Material", "Process", "Overhead", "Tooling", "Logistics", "Margin", "Total unit price"]
GOOD_ROW = ["P-1", 10, 5, 3, 2, 1, 4, 25]


def context(currency: str = "EUR", parts: list[str] | None = None) -> ExtractionContext:
    return ExtractionContext(job_id="t", rfq_number="RFQ-T", rfq_currency=currency, expected_parts=["P-1"] if parts is None else parts)


def book(*rows: list[object], currency: object = "EUR", sheet: str = "Quote", before: int = 0) -> Workbook:
    """A workbook with an optional currency label, `before` empty rows, then the given rows."""
    wb = Workbook()
    ws = wb.active
    ws.title = sheet
    if currency is not None:
        ws.append(["Currency", currency])
    for _ in range(before):
        ws.append([])
    for row in rows:
        ws.append(row)
    return wb


def to_bytes(wb: Workbook) -> bytes:
    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()


def run(wb: Workbook, ctx: ExtractionContext | None = None) -> ExtractionResult:
    return extract(to_bytes(wb), ctx or context())


def codes(result: ExtractionResult, field: str, line: int = 0) -> list[str]:
    return [r.code for r in getattr(result.lines[line].fields, field).reasons]


def value(result: ExtractionResult, field: str, line: int = 0):
    return getattr(result.lines[line].fields, field).value


# ----------------------------------------------------------------------------- finding the table


def test_header_row_is_found_wherever_it_is():
    result = run(book(["Some title"], [], HEADERS, GOOD_ROW, before=12))
    assert value(result, "total") == 25
    assert result.lines[0].fields.total.source.cell == "H17"
    assert result.summary.flagged == 0


def test_the_sheet_with_the_table_is_chosen_over_other_sheets():
    wb = Workbook()
    wb.active.title = "Cover"
    wb.active.append(["Quotation for RFQ-T", "Material prices are firm for 90 days"])
    notes = wb.create_sheet("Notes")
    notes.append(["Total", "Price"])  # two cost words are not a cost table
    data = wb.create_sheet("Costs")
    data.append(["Currency", "EUR"])
    data.append(HEADERS)
    data.append(GOOD_ROW)
    assert run(wb).sheet == "Costs"


def test_a_workbook_without_a_cost_table_is_refused_with_a_reason():
    with pytest.raises(ExtractionError) as error:
        run(book(["Name", "Phone"], ["Ana", "123"]))
    assert error.value.code == "NO_COST_TABLE"
    assert "at least three of" in error.value.message


def test_a_hidden_sheet_is_used_only_as_a_last_resort_and_says_so():
    wb = book(HEADERS, GOOD_ROW)
    wb.active.sheet_state = "hidden"
    wb.create_sheet("Visible").append(["Nothing here"])
    result = run(wb)
    assert [f.code for f in result.document_flags] == ["HIDDEN_SHEET_USED"]


def test_rows_under_the_table_that_are_not_parts_are_ignored():
    result = run(book(HEADERS, GOOD_ROW, ["Total", 10, 5, 3, 2, 1, 4, 25], [], ["Prices valid for 90 days"]))
    assert len(result.lines) == 1


# ----------------------------------------------------------------------------- reading values


def test_amounts_typed_as_text_are_read_and_plain_ones_are_not_flagged():
    result = run(book(HEADERS, ["P-1", "10.00", "5", "3", "2", "1", "4", "25.00"]))
    assert value(result, "material") == 10.0
    assert result.lines[0].fields.material.confidence == pytest.approx(0.91)
    assert result.lines[0].fields.material.raw == "10.00"
    assert result.summary.flagged == 0


def test_decimal_comma_and_currency_signs_are_understood():
    result = run(book(HEADERS, ["P-1", "10,50", "€ 5,00", "3,00 EUR", "2", "1", "4", "25,50"], currency=None))
    assert [value(result, f) for f in ("material", "process", "overhead", "total")] == [10.5, 5.0, 3.0, 25.5]
    assert result.currency.value == "EUR"  # taken from the sign next to an amount
    assert result.currency.confidence == 0.8


def test_a_number_that_can_be_read_two_ways_is_flagged_not_guessed_silently():
    result = run(book(HEADERS, ["P-1", "1,234", 5, 3, 2, 1, 4, 1249]))
    assert value(result, "material") == 1234.0
    assert codes(result, "material") == ["AMBIGUOUS_NUMBER_FORMAT"]
    assert result.lines[0].fields.material.confidence < 0.8


def test_full_width_digits_from_a_japanese_keyboard_are_read():
    result = run(book(HEADERS, ["P-1", "１０．５", 5, 3, 2, 1, 4, 25.5]))
    assert value(result, "material") == 10.5


@pytest.mark.parametrize("placeholder", ["TBD", "n/a", "-", "see remarks", "?"])
def test_placeholders_are_reported_as_found(placeholder: str):
    result = run(book(HEADERS, ["P-1", 10, 5, placeholder, 2, 1, 4, 25]))
    field = result.lines[0].fields.overhead
    assert (field.value, field.raw, [r.code for r in field.reasons]) == (None, placeholder, ["NOT_A_NUMBER"])


def test_a_percentage_where_an_amount_is_asked_for_is_flagged():
    result = run(book(HEADERS, ["P-1", 10, 5, 3, 2, 1, "8%", 25]))
    assert value(result, "margin") is None
    assert codes(result, "margin") == ["PERCENT_VALUE"]
    assert result.lines[0].fields.margin.raw == "8%"


def test_a_negative_amount_is_kept_and_flagged():
    result = run(book(HEADERS, ["P-1", 10, 5, 3, 2, 1, -4, 17]))
    assert value(result, "margin") == -4
    assert codes(result, "margin") == ["NEGATIVE_VALUE"]


def test_a_formula_without_a_stored_result_is_explained():
    """Files written by scripts, or saved with calculation off, carry formulas with no cached value."""
    result = run(book(HEADERS, ["P-1", 10, 5, 3, 2, 1, 4, "=SUM(B3:G3)"]))
    assert value(result, "total") is None
    assert codes(result, "total") == ["FORMULA_NOT_CALCULATED"]
    # The service does not invent the total, but tells the buyer what the components add up to.
    assert result.lines[0].fields.total.reasons[0].params == {"componentsSum": 25.0}


# ----------------------------------------------------------------------------- headers


def test_headers_in_japanese_and_chinese_map_to_the_template():
    japanese = ["品番", "材料費", "加工費", "間接費", "金型費", "物流費", "利益", "単価"]
    chinese = ["零件号", "材料成本", "加工费", "管理费", "模具费", "物流费", "利润", "单价"]
    for headers in (japanese, chinese):
        result = run(book(headers, GOOD_ROW, currency="JPY"), context("JPY"))
        assert [value(result, f) for f in MONEY_FIELDS] == [10, 5, 3, 2, 1, 4, 25]
        assert result.summary.flagged == 0


def test_units_in_brackets_case_and_punctuation_do_not_matter():
    headers = ["PART NO.", "material (EUR/pc)", "Process [€]", "Overhead:", "Tooling (amortised per unit)", "LOGISTICS", "Margin", "Total Unit Price"]
    result = run(book(headers, GOOD_ROW))
    assert result.summary.flagged == 0
    assert result.unmapped_columns == []


def test_a_misspelled_header_is_matched_but_flagged_for_a_human_to_check():
    headers = ["Part number", "Materail", "Process", "Overhead", "Tooling", "Logisitcs", "Margin", "Total unit price"]
    result = run(book(headers, GOOD_ROW))
    assert value(result, "material") == 10
    assert codes(result, "material") == ["HEADER_UNCERTAIN"]
    assert codes(result, "logistics") == ["HEADER_UNCERTAIN"]
    assert result.lines[0].fields.material.confidence < 0.8
    assert codes(result, "process") == []


def test_a_longer_header_goes_to_the_most_specific_field():
    headers = ["Part number", "Total material cost", "Process", "Overhead", "Tooling", "Logistics", "Margin", "Total unit price"]
    result = run(book(headers, GOOD_ROW))
    assert result.lines[0].fields.material.source.header == "Total material cost"
    assert result.lines[0].fields.total.source.header == "Total unit price"
    assert codes(result, "material") == ["HEADER_UNCERTAIN"]


def test_a_missing_column_is_reported_per_field():
    headers = ["Part number", "Material", "Process", "Overhead", "Logistics", "Margin", "Total unit price"]
    result = run(book(headers, ["P-1", 10, 5, 3, 1, 4, 23]))
    assert codes(result, "tooling") == ["COLUMN_NOT_FOUND"]
    assert codes(result, "total") == ["TOTAL_MISMATCH"]


def test_two_columns_for_one_field_use_the_better_match_and_report_the_other():
    headers = ["Part number", "Material", "Raw material", "Process", "Overhead", "Tooling", "Logistics", "Margin", "Total unit price"]
    result = run(book(headers, ["P-1", 10, 99, 5, 3, 2, 1, 4, 25]))
    assert value(result, "material") == 10
    flag = result.document_flags[0]
    assert (flag.code, flag.params) == ("DUPLICATE_COLUMN", {"field": "material", "used": "Material", "ignored": "Raw material"})


def test_unknown_columns_are_reported_and_never_forced_onto_a_field():
    headers = [*HEADERS, "Lead time", "Incoterm"]
    result = run(book(headers, [*GOOD_ROW, "6 weeks", "FCA"]))
    assert result.unmapped_columns == ["Lead time", "Incoterm"]
    assert result.summary.flagged == 0


# ----------------------------------------------------------------------------- totals


@pytest.mark.parametrize(("total", "ok"), [(25, True), (25.02, True), (25.03, False), (24.9, False), (30, False)])
def test_total_must_equal_the_sum_of_its_components_within_tolerance(total: float, ok: bool):
    result = run(book(HEADERS, ["P-1", 10, 5, 3, 2, 1, 4, total]))
    assert (codes(result, "total") == []) is ok


def test_tolerance_is_one_cent_or_a_tenth_of_a_percent():
    assert total_tolerance(5) == 0.01
    assert total_tolerance(25) == 0.025
    assert total_tolerance(50_000) == 50


def test_a_missing_total_with_complete_components_reports_their_sum():
    result = run(book(HEADERS, ["P-1", 10, 5, 3, 2, 1, 4, None]))
    reason = result.lines[0].fields.total.reasons[0]
    assert (reason.code, reason.params) == ("MISSING_VALUE", {"componentsSum": 25.0})


# ----------------------------------------------------------------------------- parts


def test_lines_follow_the_rfq_parts_and_report_what_does_not_fit():
    result = run(
        book(HEADERS, ["P-2", 20, 5, 3, 2, 1, 4, 35], ["X-9", 1, 1, 1, 1, 1, 1, 6], ["P-1", 10, 5, 3, 2, 1, 4, 25], ["P-1", 11, 5, 3, 2, 1, 4, 26]),
        context(parts=["P-1", "P-2", "P-3"]),
    )
    assert [line.part_number for line in result.lines] == ["P-1", "P-2", "P-3"]
    assert [value(result, "total", i) for i in range(3)] == [25, 35, None]
    assert sorted(f.code for f in result.document_flags) == ["DUPLICATE_PART", "PART_NOT_QUOTED", "UNEXPECTED_PART"]
    assert codes(result, "material", 2) == ["MISSING_VALUE"]


def test_part_numbers_match_regardless_of_case_and_spacing():
    result = run(book(HEADERS, [" p-1 ", 10, 5, 3, 2, 1, 4, 25]))
    assert result.document_flags == []
    assert result.lines[0].part_number == "P-1"


def test_one_unnamed_row_on_a_one_part_rfq_is_read_as_that_part_and_says_so():
    result = run(book(HEADERS[1:], GOOD_ROW[1:]))
    assert value(result, "total") == 25
    assert [f.code for f in result.document_flags] == ["PART_NUMBER_ASSUMED"]


# ----------------------------------------------------------------------------- currency


def test_currency_is_read_from_a_label_a_column_a_header_or_a_number_format():
    labelled = run(book(HEADERS, GOOD_ROW, currency="EUR"))
    assert (labelled.currency.value, labelled.currency.confidence, labelled.currency.source.cell) == ("EUR", 0.99, "B1")

    inline = run(book(["Currency: EUR"], HEADERS, GOOD_ROW, currency=None))
    assert inline.currency.value == "EUR"

    column = run(book([*HEADERS, "Currency"], [*GOOD_ROW, "EUR"], currency=None))
    assert (column.currency.value, column.currency.confidence) == ("EUR", 0.95)

    wb = book(HEADERS, GOOD_ROW, currency=None)
    wb.active["H2"].number_format = '[$€-407] #,##0.00'
    formatted = run(wb)
    assert (formatted.currency.value, formatted.currency.confidence) == ("EUR", 0.8)


def test_missing_ambiguous_and_unknown_currencies_are_flagged():
    missing = run(book(HEADERS, GOOD_ROW, currency=None))
    assert (missing.currency.value, [r.code for r in missing.currency.reasons]) == (None, ["CURRENCY_MISSING"])

    headers = ["Part number", "Material", "Process", "Overhead", "Tooling", "Logistics", "Margin", "Total unit price (USD)"]
    two = run(book(headers, GOOD_ROW, currency="EUR"))
    assert two.currency.value == "EUR"
    assert [r.code for r in two.currency.reasons] == ["CURRENCY_AMBIGUOUS"]
    assert two.currency.reasons[0].params == {"found": ["EUR", "USD"]}

    unknown = run(book(HEADERS, GOOD_ROW, currency="XYZ"), context("EUR"))
    assert [r.code for r in unknown.currency.reasons] == ["CURRENCY_UNKNOWN", "CURRENCY_MISMATCH"]


def test_a_symbol_is_turned_into_its_code():
    result = run(book(HEADERS, GOOD_ROW, currency="€"))
    assert result.currency.value == "EUR"


# ----------------------------------------------------------------------------- hostile and broken files


def test_text_with_an_xlsx_name_is_refused():
    with pytest.raises(ExtractionError) as error:
        extract(b"This is not a workbook", context())
    assert error.value.code == "NOT_A_WORKBOOK"


def test_an_old_xls_or_password_protected_file_gets_a_message_that_says_what_to_do():
    with pytest.raises(ExtractionError) as error:
        extract(bytes.fromhex("d0cf11e0a1b11ae1") + b"\x00" * 600, context())
    assert error.value.code == "NOT_A_WORKBOOK"
    assert "password-protected" in error.value.message


def test_a_truncated_upload_is_refused_as_damaged():
    data = to_bytes(book(HEADERS, GOOD_ROW))
    with pytest.raises(ExtractionError) as error:
        extract(data[: len(data) // 2], context())
    assert error.value.code == "UNREADABLE_WORKBOOK"


def test_a_zip_that_is_not_a_workbook_is_refused():
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("readme.txt", "hello")
    with pytest.raises(ExtractionError) as error:
        extract(buffer.getvalue(), context())
    assert error.value.code == "NOT_A_WORKBOOK"


def test_a_workbook_with_corrupt_sheet_xml_is_refused_as_damaged():
    source = io.BytesIO(to_bytes(book(HEADERS, GOOD_ROW)))
    broken = io.BytesIO()
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(broken, "w", zipfile.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            content = src.read(item.filename)
            if item.filename == "xl/worksheets/sheet1.xml":
                content = content[: len(content) // 2]  # cut the XML in half
            dst.writestr(item, content)
    with pytest.raises(ExtractionError) as error:
        extract(broken.getvalue(), context())
    assert error.value.code == "UNREADABLE_WORKBOOK"


def test_a_zip_bomb_is_refused_before_it_is_unpacked():
    source = io.BytesIO(to_bytes(book(HEADERS, GOOD_ROW)))
    bomb = io.BytesIO()
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            dst.writestr(item, src.read(item.filename))
        dst.writestr("xl/media/padding.bin", b"\x00" * (40 * 1024 * 1024))  # 40 MB of zeros, a few kB on the wire
    assert len(bomb.getvalue()) < 200 * 1024
    with pytest.raises(ExtractionError) as error:
        extract(bomb.getvalue(), context())
    assert error.value.code == "WORKBOOK_TOO_LARGE"


def test_an_xml_entity_attack_is_not_expanded():
    """A 'billion laughs' payload in the sheet XML: defusedxml refuses it, and the file is reported as damaged."""
    source = io.BytesIO(to_bytes(book(HEADERS, ["P-1", "x", 5, 3, 2, 1, 4, 25])))
    evil = io.BytesIO()
    doctype = '<!DOCTYPE lolz [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>'
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(evil, "w", zipfile.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            content = src.read(item.filename)
            if item.filename == "xl/worksheets/sheet1.xml":
                xml = content.decode("utf-8")
                assert "<t>x</t>" in xml, "the fixture no longer writes the cell the way this test expects"
                content = (doctype + xml.replace("<t>x</t>", "<t>&b;</t>")).encode("utf-8")
            dst.writestr(item, content)
    with pytest.raises(ExtractionError) as error:
        extract(evil.getvalue(), context())
    assert error.value.code == "UNREADABLE_WORKBOOK"


def test_macros_are_reported_and_never_run():
    source = io.BytesIO(to_bytes(book(HEADERS, GOOD_ROW)))
    with_macros = io.BytesIO()
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(with_macros, "w", zipfile.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            dst.writestr(item, src.read(item.filename))
        dst.writestr("xl/vbaProject.bin", b"not really a macro")
    result = extract(with_macros.getvalue(), context())
    assert [f.code for f in result.document_flags] == ["MACROS_IGNORED"]
    assert result.summary.flagged == 0

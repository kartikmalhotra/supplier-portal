"""The two small building blocks: reading one amount, and matching one header."""

from __future__ import annotations

import pytest

from app.mapping import map_header_row, match_header, normalise
from app.numbers import currency_from_number_format, currency_in, parse_amount


@pytest.mark.parametrize(
    ("cell", "value", "kind"),
    [
        (12.5, 12.5, "number"),
        (12, 12.0, "number"),
        ("12.50", 12.5, "text_number"),
        (" 12.50 ", 12.5, "text_number"),
        ("12,50", 12.5, "text_number"),
        ("1,234.56", 1234.56, "text_number"),
        ("1.234,56", 1234.56, "text_number"),
        ("1,234,567", 1234567.0, "text_number"),
        ("1 234,56", 1234.56, "text_number"),
        ("€12.50", 12.5, "text_number"),
        ("12.50 EUR", 12.5, "text_number"),
        ("EUR12.50", 12.5, "text_number"),
        ("¥1,200", 1200.0, "ambiguous_number"),
        ("(3.20)", -3.2, "text_number"),
        ("-3.2", -3.2, "text_number"),
        ("１２．５", 12.5, "text_number"),
        ("1,234", 1234.0, "ambiguous_number"),
        ("12.345", 12.345, "ambiguous_number"),
        ("8%", None, "percent"),
        ("TBD", None, "not_a_number"),
        ("12.5.3", None, "not_a_number"),
        ("twelve", None, "not_a_number"),
        ("", None, "empty"),
        ("   ", None, "empty"),
        (None, None, "empty"),
        (True, None, "not_a_number"),
        (float("nan"), None, "not_a_number"),
        (float("inf"), None, "not_a_number"),
    ],
)
def test_parse_amount(cell, value, kind):
    parsed = parse_amount(cell)
    assert parsed.kind == kind
    assert parsed.value == value


def test_a_numeric_cell_carries_no_raw_text_and_a_text_cell_keeps_what_was_typed():
    assert parse_amount(12.5).raw is None
    assert parse_amount(" 12,50 ").raw == "12,50"
    assert parse_amount("TBD").raw == "TBD"


@pytest.mark.parametrize(
    ("text", "code"),
    [("12.50 EUR", "EUR"), ("€ 12.50", "EUR"), ("Unit price (USD)", "USD"), ("£3", "GBP"), ("1200円", "JPY"), ("$5", None), ("per unit", None), ("EUR or USD", None), ("12.5", None)],
)
def test_currency_in_text(text, code):
    assert currency_in(text) == code


def test_currency_from_excel_number_format():
    assert currency_from_number_format('[$€-407] #,##0.00') == "EUR"
    assert currency_from_number_format('#,##0.00 "EUR"') == "EUR"
    assert currency_from_number_format("General") is None
    assert currency_from_number_format("#,##0.00") is None


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("Material", "material"),
        ("Tooling (amortised per unit)", "tooling"),
        ("Freight & Packaging", "freight and packaging"),
        ("  TOTAL   Unit-Price ", "total unit price"),
        ("Part No.", "part no"),
        ("材料費（円）", "材料費"),
        ("Ｍａｔｅｒｉａｌ", "material"),
    ],
)
def test_normalise(header, expected):
    assert normalise(header) == expected


@pytest.mark.parametrize(
    ("header", "field", "kind"),
    [
        ("Material", "material", "exact"),
        ("Total unit price", "total", "exact"),
        ("Raw material", "material", "synonym"),
        ("Conversion cost", "process", "synonym"),
        ("SG&A", "overhead", "synonym"),
        ("Freight & packaging", "logistics", "synonym"),
        ("Profit", "margin", "synonym"),
        ("Unit price (EUR)", "total", "synonym"),
        ("Item code", "part_number", "synonym"),
        ("金型費", "tooling", "synonym"),
        ("Material cost per unit", "material", "contains"),
        ("Total material cost", "material", "contains"),
        ("Materail", "material", "fuzzy"),
        ("Logisitcs", "logistics", "fuzzy"),
        ("Overhaed", "overhead", "fuzzy"),
    ],
)
def test_match_header(header, field, kind):
    match = match_header(header)
    assert match is not None
    assert (match.field, match.kind) == (field, kind)


@pytest.mark.parametrize("header", ["Remarks", "No.", "Lead time", "Incoterm", "Payment terms: 60 days net", "", None, 42, "Cost Breakdown", "x" * 80])
def test_unrelated_text_matches_nothing(header):
    assert match_header(header) is None


def test_scores_order_exact_above_synonym_above_contains_above_fuzzy():
    scores = [match_header(h).score for h in ("Material", "Raw material", "Material cost per unit", "Materail")]
    assert scores == sorted(scores, reverse=True)
    assert scores[0] == 0.99 and scores[1] == 0.95 and scores[2] == 0.80 and scores[3] < 0.80


def test_a_header_row_is_mapped_with_unknowns_and_duplicates_reported():
    mapped, unmapped, duplicates = map_header_row(["No.", "Item code", "Raw material", "Material", "Profit", None, "  ", "Remarks"])
    assert {field: column for field, (column, _) in mapped.items()} == {"part_number": 1, "material": 3, "margin": 4}
    assert unmapped == ["No.", "Remarks"]
    assert duplicates == [("material", "Material", "Raw material")]

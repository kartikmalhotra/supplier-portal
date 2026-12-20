"""The three sample workbooks in /samples, with the flags each one must raise.

The same responses are stored in /contracts as the wire contract. The API's tests read those files,
so a change in what this service returns shows up as a failing test on one side or the other.
Regenerate them on purpose with:  UPDATE_CONTRACTS=1 pytest
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from app.extract import extract
from app.models import MONEY_FIELDS, ExtractionContext, ExtractionResult

REPO = Path(__file__).resolve().parents[2]
SAMPLES = REPO / "samples"
CONTRACTS = REPO / "contracts"
CONTEXT = ExtractionContext(job_id="contract", rfq_number="RFQ-2026-0001", rfq_currency="EUR", expected_parts=["CV-100-A"])


def run(sample: str, context: ExtractionContext = CONTEXT) -> ExtractionResult:
    return extract((SAMPLES / sample).read_bytes(), context)


def values(result: ExtractionResult) -> dict[str, float | None]:
    line = result.lines[0]
    return {name: getattr(line.fields, name).value for name in MONEY_FIELDS}


def flags(result: ExtractionResult) -> dict[str, list[str]]:
    """Field name -> reason codes, for the fields that have any. Currency included."""
    line = result.lines[0]
    found = {name: [r.code for r in getattr(line.fields, name).reasons] for name in MONEY_FIELDS}
    found["currency"] = [r.code for r in result.currency.reasons]
    return {name: codes for name, codes in found.items() if codes}


def test_clean_sample_has_every_field_and_no_flag():
    result = run("sample-1-clean.xlsx")
    assert result.sheet == "Cost Breakdown"
    assert [line.part_number for line in result.lines] == ["CV-100-A"]
    assert values(result) == {"material": 18.4, "process": 9.75, "overhead": 4.1, "tooling": 1.25, "logistics": 2.3, "margin": 3.2, "total": 39.0}
    assert result.currency.value == "EUR"
    assert flags(result) == {}
    assert result.document_flags == []
    assert result.unmapped_columns == []
    assert result.summary.model_dump() == {"lines": 1, "fields": 8, "flagged": 0}
    # Template headers and plain numeric cells: the highest confidence the service gives.
    assert all(getattr(result.lines[0].fields, name).confidence == 0.99 for name in MONEY_FIELDS)
    assert result.lines[0].fields.total.source.model_dump() == {"sheet": "Cost Breakdown", "cell": "I10", "header": "Total unit price"}


def test_clean_sample_total_is_a_formula_with_a_stored_result():
    """Sample 1 is what a supplier sends back from Excel: the total cell holds the template's formula."""
    from openpyxl import load_workbook

    formula = load_workbook(SAMPLES / "sample-1-clean.xlsx")["Cost Breakdown"]["I10"].value
    assert isinstance(formula, str) and formula.upper().startswith("=SUM(")


def test_reordered_and_renamed_columns_are_mapped_to_the_template():
    result = run("sample-2-reordered-renamed.xlsx")
    assert result.sheet == "Quotation"
    assert values(result) == {"material": 17.9, "process": 10.2, "overhead": 4.35, "tooling": 1.1, "logistics": 2.65, "margin": 3.05, "total": 39.25}
    fields = result.lines[0].fields
    # Which supplier header ended up on which template field, and where the value was read.
    assert {name: (getattr(fields, name).source.header, getattr(fields, name).source.cell) for name in MONEY_FIELDS} == {
        "material": ("Raw material", "E7"),
        "process": ("Conversion cost", "F7"),
        "overhead": ("Overheads", "I7"),
        "tooling": ("Tooling amortisation", "G7"),
        "logistics": ("Freight & packaging", "H7"),
        "margin": ("Profit", "J7"),
        "total": ("Unit price (EUR)", "D7"),
    }
    # The currency is only in a column header; it is found, with slightly less confidence than a labelled cell.
    assert (result.currency.value, result.currency.confidence, result.currency.source.cell) == ("EUR", 0.9, "D6")
    assert flags(result) == {}
    assert result.unmapped_columns == ["No.", "Remarks"]
    assert result.summary.flagged == 0
    # Renamed headers score below template headers, and above the doubt threshold.
    assert all(getattr(fields, name).confidence == 0.95 for name in MONEY_FIELDS)


def test_missing_and_inconsistent_sample_raises_exactly_the_expected_flags():
    result = run("sample-3-missing-inconsistent.xlsx")
    assert values(result) == {"material": 14.2, "process": 9.8, "overhead": None, "tooling": 2.1, "logistics": None, "margin": 3.0, "total": 41.0}
    assert flags(result) == {
        "overhead": ["NOT_A_NUMBER"],
        "logistics": ["MISSING_VALUE"],
        "total": ["TOTAL_MISMATCH"],
        "currency": ["CURRENCY_MISMATCH"],
    }
    assert result.summary.flagged == 4

    fields = result.lines[0].fields
    # What the supplier typed is kept, so the buyer sees why there is no number.
    assert fields.overhead.raw == "TBD"
    assert fields.overhead.confidence == 0.0
    # The total is reported as found, never replaced by a computed one.
    mismatch = fields.total.reasons[0]
    assert mismatch.params == {"total": 41.0, "sum": 29.1, "delta": 11.9, "missing": ["overhead", "logistics"]}
    assert "Overhead, Logistics missing" in mismatch.message
    assert fields.total.confidence == 0.3
    # The currency is read correctly and with confidence; what is flagged is that it is not the RFQ's.
    assert (result.currency.value, result.currency.confidence) == ("USD", 0.99)
    assert result.currency.reasons[0].params == {"quoted": "USD", "expected": "EUR"}


def test_the_same_workbook_is_clean_when_the_rfq_is_in_its_currency():
    result = run("sample-3-missing-inconsistent.xlsx", CONTEXT.model_copy(update={"rfq_currency": "USD"}))
    assert "currency" not in flags(result)


@pytest.mark.parametrize(
    ("sample", "contract"),
    [
        ("sample-1-clean.xlsx", "extraction.sample-1-clean.json"),
        ("sample-2-reordered-renamed.xlsx", "extraction.sample-2-reordered-renamed.json"),
        ("sample-3-missing-inconsistent.xlsx", "extraction.sample-3-missing-inconsistent.json"),
    ],
)
def test_response_matches_the_stored_contract(sample: str, contract: str):
    actual = json.loads(run(sample).model_dump_json(by_alias=True))
    path = CONTRACTS / contract
    if os.environ.get("UPDATE_CONTRACTS"):
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(actual, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    assert path.exists(), f"{path} is missing; run UPDATE_CONTRACTS=1 pytest"
    assert actual == json.loads(path.read_text(encoding="utf-8"))

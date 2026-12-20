"""Mapping the headers a supplier wrote to the fields of the template.

The mapping is a table, not code: one list of accepted names per field. Adding a name a supplier
actually used is a one-line change with a test, and nothing else moves. Names are compared after
normalisation, so case, punctuation, units in brackets and full-width characters do not matter.

Three levels of match, each with its own score:

    exact      the template's own name for the field           0.99
    synonym    another name from the table                     0.95
    contains   a table name inside a longer header             0.80  (flagged)
    fuzzy      close to a table name, for typing mistakes      ratio x 0.9, accepted from 0.84  (flagged below 0.85)

A header that matches nothing is reported back as unmapped. It is never forced onto a field.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from difflib import SequenceMatcher

from .models import MONEY_FIELDS
from .numbers import currency_in

#: field -> accepted header names. The first name is the template's own.
SYNONYMS: dict[str, tuple[str, ...]] = {
    "part_number": (
        "part number", "part no", "part", "partnumber", "item code", "item number", "item no", "article number",
        "article no", "material number", "p/n", "pn", "品番", "部品番号", "品目コード", "零件号", "物料号",
    ),
    "material": (
        "material", "material cost", "materials", "raw material", "raw materials", "raw material cost",
        "材料費", "材料", "原材料費", "材料成本", "原材料",
    ),
    "process": (
        "process", "process cost", "processing", "processing cost", "conversion", "conversion cost",
        "manufacturing", "manufacturing cost", "labour", "labor", "labour cost", "labor cost", "machining",
        "加工費", "加工", "製造費", "加工费", "制造费",
    ),
    "overhead": (
        "overhead", "overheads", "overhead cost", "sg and a", "sga", "indirect cost", "indirect costs", "burden",
        "間接費", "経費", "管理費", "管理费", "间接费",
    ),
    "tooling": (
        "tooling", "tooling cost", "tooling amortisation", "tooling amortization", "tooling amort", "tool cost",
        "tools", "die cost", "mould cost", "mold cost", "金型費", "金型", "型費", "模具费", "模具",
    ),
    "logistics": (
        "logistics", "logistics cost", "freight", "freight and packaging", "packaging and freight", "packaging",
        "logistics and packaging", "packaging and logistics", "transport", "transport cost", "shipping", "delivery",
        "物流費", "輸送費", "運賃", "梱包費", "物流费", "运费", "包装费",
    ),
    "margin": ("margin", "profit", "profit margin", "markup", "mark up", "利益", "マージン", "利润"),
    "total": (
        "total unit price", "total", "unit price", "total price", "price", "price per unit", "quoted price",
        "total cost", "piece price", "単価", "合計", "合計単価", "单价", "总价", "合计",
    ),
    "currency": ("currency", "curr", "ccy", "quote currency", "通貨", "货币", "币种"),
    # Recognised so that it is not reported as an unknown column. Its content is not used.
    "part_name": ("part name", "description", "designation", "item name", "item description", "name", "品名", "名称", "零件名称"),
}

#: The template's own name for each field scores highest.
CANONICAL = {
    "part_number": "part number", "material": "material", "process": "process", "overhead": "overhead",
    "tooling": "tooling", "logistics": "logistics", "margin": "margin", "total": "total unit price", "currency": "currency",
    "part_name": "part name",
}

EXACT, SYNONYM, CONTAINS, FUZZY_FLOOR = 0.99, 0.95, 0.80, 0.84

_BRACKETS = re.compile(r"[\(\[（【].*?[\)\]）】]")
_PUNCT = re.compile(r"[^\w\s/]|_", re.UNICODE)


def normalise(header: str) -> str:
    """Lower case, units in brackets removed, '&' spelled out, punctuation dropped, spaces collapsed."""
    text = unicodedata.normalize("NFKC", header).lower()
    text = _BRACKETS.sub(" ", text)
    text = text.replace("&", " and ").replace("no.", "no ")
    text = _PUNCT.sub(" ", text)
    return " ".join(text.split())


@dataclass(frozen=True)
class Match:
    field: str
    score: float
    kind: str  # exact | synonym | contains | fuzzy
    header: str
    #: A currency code found in the header's brackets, as in "Unit price (EUR)".
    currency_hint: str | None = None


_LOOKUP: dict[str, str] = {normalise(name): field for field, names in SYNONYMS.items() for name in names}


def match_header(header: object) -> Match | None:
    if not isinstance(header, str) or not header.strip():
        return None
    text = normalise(header)
    if not text or len(text) > 60:
        return None
    hint = currency_in(header)

    field = _LOOKUP.get(text)
    if field:
        exact = text == CANONICAL[field]
        return Match(field, EXACT if exact else SYNONYM, "exact" if exact else "synonym", header.strip(), hint)

    # A known name inside a longer header: "material cost per unit", "total material cost".
    # The longest contained name wins, so "total material cost" goes to material, not to total.
    contained = [(name, f) for name, f in _LOOKUP.items() if len(name) >= 4 and re.search(rf"(?<!\w){re.escape(name)}(?!\w)", text)]
    if contained:
        name, field = max(contained, key=lambda pair: len(pair[0]))
        return Match(field, CONTAINS, "contains", header.strip(), hint)

    # Typing mistakes: "materail", "logisitcs". Only against single-script Latin names of some length.
    best_ratio, best_field = 0.0, None
    for name, f in _LOOKUP.items():
        if len(name) < 5 or not name.isascii():
            continue
        ratio = SequenceMatcher(None, text, name).ratio()
        if ratio > best_ratio:
            best_ratio, best_field = ratio, f
    if best_field and best_ratio >= FUZZY_FLOOR:
        return Match(best_field, round(best_ratio * 0.9, 2), "fuzzy", header.strip(), hint)
    return None


def map_header_row(cells: list[object]) -> tuple[dict[str, tuple[int, Match]], list[str], list[tuple[str, str, str]]]:
    """Maps one candidate header row.

    Returns (field -> (column index, match), unmapped header texts, duplicates as (field, kept, dropped)).
    When two columns claim the same field the better match keeps it and the other is reported.
    """
    mapped: dict[str, tuple[int, Match]] = {}
    unmapped: list[str] = []
    duplicates: list[tuple[str, str, str]] = []
    for index, cell in enumerate(cells):
        if not isinstance(cell, str) or not cell.strip():
            continue
        match = match_header(cell)
        if match is None:
            unmapped.append(cell.strip())
            continue
        current = mapped.get(match.field)
        if current is None:
            mapped[match.field] = (index, match)
        elif match.score > current[1].score:
            duplicates.append((match.field, match.header, current[1].header))
            mapped[match.field] = (index, match)
        else:
            duplicates.append((match.field, current[1].header, match.header))
    return mapped, unmapped, duplicates


def cost_fields_found(mapped: dict[str, tuple[int, Match]]) -> int:
    return sum(1 for field in MONEY_FIELDS if field in mapped)

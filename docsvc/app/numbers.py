"""Reading an amount out of a spreadsheet cell.

Suppliers type amounts in many ways: as numbers, as text, with a currency sign, with a decimal comma,
with full-width digits, as "TBD". This module turns a cell value into a number when that can be done
without guessing, and says how sure it is when it cannot be fully sure.
"""

from __future__ import annotations

import math
import re
import unicodedata
from dataclasses import dataclass
from typing import Literal

Kind = Literal["number", "text_number", "ambiguous_number", "percent", "empty", "not_a_number"]

#: Currency signs and words that may sit next to an amount, and the ISO code each one suggests.
#: A value of None means the sign is ambiguous on its own ($ is used by more than twenty currencies).
CURRENCY_MARKS: dict[str, str | None] = {
    "€": "EUR",
    "£": "GBP",
    "₹": "INR",
    "₩": "KRW",
    "$": None,
    "¥": None,  # JPY or CNY
    "円": "JPY",
    "元": "CNY",
}

ISO_CODES = frozenset(
    "AED AUD BRL CAD CHF CNY CZK DKK EUR GBP HKD HUF IDR INR JPY KRW MXN MYR NOK NZD PLN RON "
    "SEK SGD THB TRY TWD USD VND ZAR".split()
)

#: A three-letter group that is not part of a longer word. Digits may touch it: "EUR12.50".
_CODE = re.compile(r"(?<![A-Za-z])([A-Za-z]{3})(?![A-Za-z])")
_PLAIN = re.compile(r"^[+-]?\d+(\.\d+)?$")
_GROUPED_COMMA = re.compile(r"^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$")
_GROUPED_DOT = re.compile(r"^[+-]?\d{1,3}(\.\d{3})+(,\d+)?$")
_DECIMAL_COMMA = re.compile(r"^[+-]?\d+,\d+$")


@dataclass(frozen=True)
class Parsed:
    value: float | None
    kind: Kind
    #: The original text when it adds something to `value`; None for a plain numeric cell.
    raw: str | None = None
    #: ISO code suggested by a sign or code inside the cell, for example "EUR" from "€ 12.50".
    currency_hint: str | None = None


def parse_amount(cell: object) -> Parsed:
    if cell is None:
        return Parsed(None, "empty")
    if isinstance(cell, bool):
        return Parsed(None, "not_a_number", raw=str(cell))
    if isinstance(cell, (int, float)):
        if isinstance(cell, float) and not math.isfinite(cell):
            return Parsed(None, "not_a_number", raw=str(cell))
        return Parsed(float(cell), "number")

    raw = str(cell)
    text = unicodedata.normalize("NFKC", raw).replace("\u00a0", " ").strip()
    if not text:
        return Parsed(None, "empty")

    hint = currency_in(text)
    stripped = _strip_currency(text)
    if stripped.endswith("%"):
        return Parsed(None, "percent", raw=raw.strip(), currency_hint=hint)

    negative = stripped.startswith("(") and stripped.endswith(")")
    if negative:
        stripped = stripped[1:-1].strip()
    stripped = stripped.replace(" ", "").replace("'", "")

    value, kind = _number(stripped)
    if value is None:
        return Parsed(None, "not_a_number", raw=raw.strip(), currency_hint=hint)
    return Parsed(-value if negative else value, kind, raw=raw.strip(), currency_hint=hint)


def _number(text: str) -> tuple[float | None, Kind]:
    if _PLAIN.match(text):
        # Typed as text, "12.345" may be twelve point three or twelve thousand (German style).
        thousands_like = re.fullmatch(r"[+-]?\d{1,3}\.\d{3}", text) is not None
        return float(text), "ambiguous_number" if thousands_like else "text_number"
    if _GROUPED_COMMA.match(text):
        # "1,234" could be one thousand or 1.234 with a decimal comma. With a decimal part it is clear.
        clear = "." in text or text.count(",") > 1
        return float(text.replace(",", "")), "text_number" if clear else "ambiguous_number"
    if _GROUPED_DOT.match(text):
        # "1.234,56" is clear. "1.234" alone was caught by _PLAIN as a decimal.
        return float(text.replace(".", "").replace(",", ".")), "text_number"
    if _DECIMAL_COMMA.match(text):
        return float(text.replace(",", ".")), "text_number"
    return None, "not_a_number"


def _strip_currency(text: str) -> str:
    for mark in CURRENCY_MARKS:
        text = text.replace(mark, " ")
    text = _CODE.sub(lambda m: " " if m.group(1).upper() in ISO_CODES else m.group(0), text)
    return text.strip()


def currency_in(text: str) -> str | None:
    """The ISO code a piece of text points to, if it points to exactly one."""
    normalised = unicodedata.normalize("NFKC", text)
    found: set[str] = set()
    for match in _CODE.finditer(normalised):
        code = match.group(1).upper()
        # Lower-case three-letter words are ordinary words ("per", "all"), not currency codes.
        if code in ISO_CODES and match.group(1).isupper():
            found.add(code)
    for mark, code in CURRENCY_MARKS.items():
        if mark in normalised and code:
            found.add(code)
    return next(iter(found)) if len(found) == 1 else None


def currency_from_number_format(number_format: str | None) -> str | None:
    """Excel stores "€ 12.50" as the number 12.5 plus a format such as `[$€-407] #,##0.00`."""
    if not number_format or number_format == "General":
        return None
    return currency_in(number_format)

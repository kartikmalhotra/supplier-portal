"""The wire contract of the document service.

JSON is camelCase on the wire and snake_case in Python. The Express API validates every response
against the same shape (api/src/services/documentService.ts), and `contracts/*.json` holds real
responses that both test suites check.
"""

from __future__ import annotations

from typing import Any, Generic, TypeVar

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

COMPONENT_FIELDS = ("material", "process", "overhead", "tooling", "logistics", "margin")
MONEY_FIELDS = (*COMPONENT_FIELDS, "total")

T = TypeVar("T")


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class Reason(Wire):
    """Why a value is in doubt. `code` is stable and is what the front end localises."""

    code: str
    message: str
    params: dict[str, Any] | None = None


class Source(Wire):
    sheet: str
    cell: str
    header: str | None = None


class Extracted(Wire, Generic[T]):
    value: T | None
    #: The cell content as found, when it is not simply the value ("TBD", "12,50").
    raw: str | None = None
    #: 0 to 1. A heuristic, not a calibrated probability: see README "How confidence is computed".
    confidence: float = Field(ge=0, le=1)
    reasons: list[Reason] = Field(default_factory=list)
    source: Source | None = None


Money = Extracted[float]
Text = Extracted[str]


class LineFields(Wire):
    material: Money
    process: Money
    overhead: Money
    tooling: Money
    logistics: Money
    margin: Money
    total: Money


class Line(Wire):
    part_number: str
    row: int
    fields: LineFields


class Engine(Wire):
    name: str
    version: str


class Summary(Wire):
    lines: int
    fields: int
    flagged: int


class ExtractionResult(Wire):
    engine: Engine
    sheet: str | None
    currency: Text
    lines: list[Line]
    document_flags: list[Reason]
    unmapped_columns: list[str]
    summary: Summary


class ExtractionContext(Wire):
    """What the API knows about the RFQ and the service needs in order to validate."""

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")

    job_id: str = Field(min_length=1, max_length=64)
    rfq_number: str = Field(default="", max_length=64)
    rfq_currency: str = Field(min_length=3, max_length=3)
    expected_parts: list[str] = Field(default_factory=list, max_length=100)


class ErrorBody(Wire):
    code: str
    message: str


class ErrorResponse(Wire):
    error: ErrorBody

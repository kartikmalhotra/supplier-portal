"""The HTTP contract the Express API relies on: status codes, error shape, and the service token."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import main

SAMPLES = Path(__file__).resolve().parents[2] / "samples"
TOKEN = "test-service-token-0123456789"
CONTEXT = json.dumps({"jobId": "job-1", "rfqNumber": "RFQ-2026-0001", "rfqCurrency": "EUR", "expectedParts": ["CV-100-A"]})


@pytest.fixture()
def client(monkeypatch: pytest.MonkeyPatch) -> TestClient:
    monkeypatch.setattr(main, "SERVICE_TOKEN", TOKEN)
    return TestClient(main.app)


def post(client: TestClient, sample: str, *, token: str | None = TOKEN, context: str = CONTEXT, content: bytes | None = None):
    data = content if content is not None else (SAMPLES / sample).read_bytes()
    headers = {"x-service-token": token} if token is not None else {}
    return client.post("/v1/extract", headers=headers, data={"context": context}, files={"file": (sample, data)})


def test_health_needs_no_token(client: TestClient):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "engine": {"name": "workbook-rules", "version": "1.0.0"}}


def test_extract_returns_camel_case_fields_with_confidence_and_reasons(client: TestClient):
    response = post(client, "sample-3-missing-inconsistent.xlsx")
    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"engine", "sheet", "currency", "lines", "documentFlags", "unmappedColumns", "summary"}
    line = body["lines"][0]
    assert line["partNumber"] == "CV-100-A"
    assert set(line["fields"]) == {"material", "process", "overhead", "tooling", "logistics", "margin", "total"}
    assert line["fields"]["overhead"] == {
        "value": None,
        "raw": "TBD",
        "confidence": 0.0,
        "reasons": [{"code": "NOT_A_NUMBER", "message": 'Overhead contains "TBD", which is not an amount.', "params": None}],
        "source": {"sheet": "Cost Breakdown", "cell": "E10", "header": "Overhead"},
    }
    assert body["summary"] == {"lines": 1, "fields": 8, "flagged": 4}


@pytest.mark.parametrize("token", [None, "", "wrong-token"])
def test_a_missing_or_wrong_service_token_is_refused(client: TestClient, token):
    response = post(client, "sample-1-clean.xlsx", token=token)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "UNAUTHORIZED"


def test_an_unset_service_token_refuses_everything(monkeypatch: pytest.MonkeyPatch):
    """A deployment that forgot to configure the token must fail closed, not open."""
    monkeypatch.setattr(main, "SERVICE_TOKEN", "")
    response = post(TestClient(main.app), "sample-1-clean.xlsx", token="")
    assert response.status_code == 401


@pytest.mark.parametrize(
    ("sample", "code"),
    [("broken-not-a-workbook.xlsx", "NOT_A_WORKBOOK"), ("broken-truncated.xlsx", "UNREADABLE_WORKBOOK")],
)
def test_an_unreadable_file_is_a_422_with_a_code_and_a_message_for_the_supplier(client: TestClient, sample: str, code: str):
    response = post(client, sample)
    assert response.status_code == 422
    error = response.json()["error"]
    assert error["code"] == code
    assert len(error["message"]) > 20


def test_a_malformed_context_is_the_callers_fault(client: TestClient):
    assert post(client, "sample-1-clean.xlsx", context="not json").status_code == 400
    assert post(client, "sample-1-clean.xlsx", context=json.dumps({"jobId": "j"})).status_code == 400
    assert post(client, "sample-1-clean.xlsx", context=json.dumps({"jobId": "j", "rfqCurrency": "EURO"})).json()["error"]["code"] == "INVALID_CONTEXT"


def test_a_file_over_the_limit_is_refused(client: TestClient, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(main, "MAX_UPLOAD_BYTES", 1_000)
    response = post(client, "big.xlsx", content=b"PK\x03\x04" + b"0" * 2_000)
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "FILE_TOO_LARGE"


def test_the_interactive_docs_page_is_off_and_the_schema_is_on(client: TestClient):
    assert client.get("/docs").status_code == 404
    schema = client.get("/openapi.json").json()
    assert "/v1/extract" in schema["paths"]

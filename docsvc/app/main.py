"""HTTP face of the document service.

One endpoint does the work: POST /v1/extract takes a workbook and the RFQ facts needed to validate
it, and returns fields with a confidence and reasons for doubt.

The service is stateless. It keeps no file, no queue and no result: the API owns all three, so this
process can be restarted or scaled out at any moment without losing anything.

Status codes are part of the contract with the API's job runner:
    200  extraction result
    400  the request itself is malformed                     -> a bug in the caller
    401  wrong service token
    413  file larger than the limit
    422  the file can never be read ({"error": {code, message}}) -> the upload is marked failed
    5xx  anything else                                        -> the job is retried
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import time

from fastapi import FastAPI, File, Form, Header, UploadFile
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from .extract import ENGINE, extract
from .models import ErrorBody, ErrorResponse, ExtractionContext, ExtractionResult
from .workbook import ExtractionError

MAX_UPLOAD_BYTES = int(os.environ.get("MAX_UPLOAD_MB", "30")) * 1024 * 1024
SERVICE_TOKEN = os.environ.get("DOCSVC_TOKEN", "")

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format='{"service":"docsvc","level":"%(levelname)s","msg":%(message)s}')
log = logging.getLogger("docsvc")

# The interactive docs page loads scripts from a public CDN, which a closed network cannot reach.
# The machine-readable contract stays available at /openapi.json.
app = FastAPI(title="Supplier portal document service", version=ENGINE.version, docs_url=None, redoc_url=None)


def _error(status: int, code: str, message: str) -> JSONResponse:
    body = ErrorResponse(error=ErrorBody(code=code, message=message))
    return JSONResponse(status_code=status, content=body.model_dump(by_alias=True))


@app.get("/health")
def health() -> dict[str, object]:
    return {"status": "ok", "engine": ENGINE.model_dump(by_alias=True)}


# A plain `def`: FastAPI runs it in a worker thread, so parsing a large workbook does not block the event loop.
@app.post("/v1/extract", response_model=ExtractionResult, response_model_by_alias=True)
def extract_workbook(
    file: UploadFile = File(...),
    context: str = Form(...),
    x_service_token: str = Header(default=""),
):
    if not SERVICE_TOKEN or not hmac.compare_digest(x_service_token, SERVICE_TOKEN):
        return _error(401, "UNAUTHORIZED", "Missing or wrong service token.")
    try:
        ctx = ExtractionContext.model_validate(json.loads(context))
    except (json.JSONDecodeError, ValidationError):
        return _error(400, "INVALID_CONTEXT", "The context field is not valid.")

    data = file.file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        return _error(413, "FILE_TOO_LARGE", "The file is larger than the document service accepts.")

    started = time.perf_counter()
    try:
        result = extract(data, ctx)
    except ExtractionError as exc:
        _log(ctx, started, outcome=exc.code, bytes=len(data))
        return _error(422, exc.code, exc.message)
    _log(ctx, started, outcome="ok", bytes=len(data), sheet=result.sheet, lines=result.summary.lines, flagged=result.summary.flagged)
    return result


def _log(ctx: ExtractionContext, started: float, **fields: object) -> None:
    # Identifiers, sizes and counts only. Cell contents are commercially sensitive and are never logged.
    log.info(json.dumps({"event": "extract", "jobId": ctx.job_id, "rfq": ctx.rfq_number, "ms": round((time.perf_counter() - started) * 1000), **fields}))

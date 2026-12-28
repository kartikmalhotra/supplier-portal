# Build context is the repository root (see docker-compose.yml).

FROM python:3.14-slim AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app
COPY docsvc/requirements.txt docsvc/constraints.txt ./
RUN pip install --no-cache-dir -r requirements.txt -c constraints.txt
COPY docsvc/app ./app
RUN useradd --system --uid 10001 --no-create-home docsvc
USER docsvc
EXPOSE 8000
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2)" || exit 1
# Two worker processes: parsing a workbook is CPU work, and one slow file must not hold up the next.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2"]

# docker compose --profile test run --rm docsvc-test
FROM runtime AS test
USER root
COPY docsvc/requirements-dev.txt docsvc/pyproject.toml ./
RUN pip install --no-cache-dir -r requirements-dev.txt -c constraints.txt
COPY docsvc/tests ./tests
COPY samples /samples
COPY contracts /contracts
CMD ["python", "-m", "pytest"]

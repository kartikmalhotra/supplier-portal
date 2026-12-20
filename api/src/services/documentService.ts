import { z } from 'zod';

/**
 * Client for the Python document service.
 *
 * The contract is deliberately small: the API posts one file and the RFQ facts needed to validate it,
 * and gets back fields with a confidence and reasons for doubt. The service keeps no state, so the
 * API owns the queue, the retries and every record.
 *
 * `contracts/extraction.clean.json` is a real response checked by both test suites.
 */
const reasonSchema = z.object({
  code: z.string(),
  message: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

const sourceSchema = z.object({ sheet: z.string(), cell: z.string(), header: z.string().nullish() }).nullish();

const fieldSchema = <T extends z.ZodType>(value: T) =>
  z.object({
    value: value.nullable(),
    raw: z.string().nullish(),
    confidence: z.number().min(0).max(1),
    reasons: z.array(reasonSchema),
    source: sourceSchema,
  });

const moneyField = fieldSchema(z.number());

export const extractionResultSchema = z.object({
  engine: z.object({ name: z.string(), version: z.string() }),
  sheet: z.string().nullable(),
  currency: fieldSchema(z.string()),
  lines: z.array(
    z.object({
      partNumber: z.string(),
      row: z.number().int(),
      fields: z.object({
        material: moneyField,
        process: moneyField,
        overhead: moneyField,
        tooling: moneyField,
        logistics: moneyField,
        margin: moneyField,
        total: moneyField,
      }),
    }),
  ),
  documentFlags: z.array(reasonSchema),
  unmappedColumns: z.array(z.string()),
  summary: z.object({ lines: z.number().int(), fields: z.number().int(), flagged: z.number().int() }),
});

export type ExtractionResult = z.infer<typeof extractionResultSchema>;

export interface ExtractionRequest {
  jobId: string;
  fileName: string;
  /** Opened lazily; the bytes stream from disk to the document service. */
  file: () => Promise<Blob>;
  context: { rfqNumber: string; rfqCurrency: string; expectedParts: string[] };
}

/** The file itself is the problem. Retrying cannot help; the supplier must upload another one. */
export class PermanentExtractionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PermanentExtractionError';
  }
}

/** The service is down, slow or misbehaving. The job goes back on the queue. */
export class TransientExtractionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TransientExtractionError';
  }
}

export interface DocumentService {
  extract(request: ExtractionRequest): Promise<ExtractionResult>;
  healthy(): Promise<boolean>;
}

const errorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export class HttpDocumentService implements DocumentService {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
  ) {}

  async extract(request: ExtractionRequest): Promise<ExtractionResult> {
    const form = new FormData();
    form.append('context', JSON.stringify({ jobId: request.jobId, ...request.context }));
    form.append('file', await request.file(), request.fileName);

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/extract`, {
        method: 'POST',
        headers: { 'x-service-token': this.token },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new TransientExtractionError(
        timedOut ? 'DOCSVC_TIMEOUT' : 'DOCSVC_UNREACHABLE',
        timedOut ? `The document service did not answer within ${this.timeoutMs} ms.` : 'The document service cannot be reached.',
      );
    }

    if (response.ok) {
      const parsed = extractionResultSchema.safeParse(await response.json().catch(() => null));
      // A 200 that breaks the contract is a deployment fault, not a bad file: keep the job and retry.
      if (!parsed.success) throw new TransientExtractionError('DOCSVC_CONTRACT', 'The document service answered in an unexpected shape.');
      return parsed.data;
    }

    const body = errorBodySchema.safeParse(await response.json().catch(() => null));
    if (response.status === 422 && body.success) {
      throw new PermanentExtractionError(body.data.error.code, body.data.error.message);
    }
    throw new TransientExtractionError(
      body.success ? body.data.error.code : `DOCSVC_HTTP_${response.status}`,
      body.success ? body.data.error.message : `The document service answered ${response.status}.`,
    );
  }

  async healthy(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/health`, { signal: AbortSignal.timeout(2_000) });
      return response.ok;
    } catch {
      return false;
    }
  }
}

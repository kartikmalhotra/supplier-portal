/**
 * Every failure the API reports on purpose is an AppError with a stable `code`.
 * The front end localises by code; `message` is the English fallback.
 */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(400, code, message, details);

export const unauthorized = (message = 'Sign in to continue.') => new AppError(401, 'UNAUTHENTICATED', message);

export const forbidden = (code = 'FORBIDDEN', message = 'Your role does not allow this action.') =>
  new AppError(403, code, message);

/**
 * Also used when a supplier asks for something that exists but belongs to another supplier,
 * so the response never confirms that a foreign record exists.
 */
export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found.`);

export const conflict = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(409, code, message, details);

export const unprocessable = (code: string, message: string, details?: Record<string, unknown>) =>
  new AppError(422, code, message, details);

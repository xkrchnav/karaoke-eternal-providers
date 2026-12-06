/**
 * Errors that carry an HTTP status.
 *
 * Services throw these; the HTTP layer maps them to `{ "error": message }`
 * responses. Messages are safe to show to an admin: they never include SQL or
 * stack traces.
 */

export class AppError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

export function badRequest(message: string): AppError {
  return new AppError(400, message);
}

export function unauthorized(message = 'authentication required'): AppError {
  return new AppError(401, message);
}

export function forbidden(message = 'forbidden'): AppError {
  return new AppError(403, message);
}

export function notFound(message = 'not found'): AppError {
  return new AppError(404, message);
}

export function conflict(message: string): AppError {
  return new AppError(409, message);
}

/** True when the error is an `ENOENT`-style "file does not exist" failure. */
export function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

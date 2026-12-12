export class AppError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    opts: { details?: unknown; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    if (opts.details !== undefined) this.details = opts.details;
    if (opts.retryAfterSeconds !== undefined) this.retryAfterSeconds = opts.retryAfterSeconds;
  }

  static validation(message = "Validation failed", details?: unknown): AppError {
    return new AppError(400, "VALIDATION_ERROR", message, details !== undefined ? { details } : {});
  }
  static unauthorized(message = "Authentication required"): AppError {
    return new AppError(401, "UNAUTHORIZED", message);
  }
  static forbidden(message = "Forbidden"): AppError {
    return new AppError(403, "FORBIDDEN", message);
  }
  static notFound(message = "Resource not found"): AppError {
    return new AppError(404, "NOT_FOUND", message);
  }
  static conflict(code: string, message: string): AppError {
    return new AppError(409, code, message);
  }
  static unavailable(message = "Database busy, please retry"): AppError {
    return new AppError(503, "DB_UNAVAILABLE", message, { retryAfterSeconds: 1 });
  }
}

export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: string; constraint?: string };
  return e.code === "23505" && (constraint === undefined || e.constraint === constraint);
}

export function isLockTimeout(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: string };
  return e.code === "55P03"; // lock_not_available
}

/** Transient DB conditions clients may retry: lock wait (55P03),
 *  statement timeout (57014), too many connections (53300), and local
 *  pool-acquisition timeouts from node-postgres. */
export function isTransientDbError(err: unknown): boolean {
  if (
    err instanceof Error &&
    /timeout expired|^timeout exceeded when trying to connect$|query read timeout|^connection terminated(?: unexpectedly)?$/i.test(
      err.message,
    )
  )
    return true;
  if (typeof err !== "object" || err === null) return false;
  const { code } = err as { code?: string };
  if (!code) return false;
  return (
    [
      "55P03",
      "57014",
      "53300",
      "57P01",
      "57P02",
      "57P03",
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "EPIPE",
      "EAI_AGAIN",
    ].includes(code) || /^08[A-Z0-9]{3}$/.test(code)
  );
}

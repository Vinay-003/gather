import type { NextFunction, Request, Response } from "express";
import type { Logger } from "pino";
import { ZodError } from "zod";
import { AppError, isTransientDbError } from "./errors.js";

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      log: Logger;
    }
  }
}

export function errorMiddleware(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const requestId = req.requestId || res.getHeader("x-request-id")?.toString() || "unknown";

  let appError: AppError;
  if (err instanceof AppError) {
    appError = err;
  } else if (err instanceof ZodError) {
    appError = AppError.validation(
      "Validation failed",
      err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  } else if (err instanceof SyntaxError && "body" in err) {
    appError = AppError.validation("Malformed JSON body");
  } else if (typeof err === "object" && err !== null && "type" in err && err.type === "entity.too.large") {
    appError = new AppError(413, "PAYLOAD_TOO_LARGE", "Request body is too large");
  } else if (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    err.type === "encoding.unsupported"
  ) {
    appError = new AppError(415, "UNSUPPORTED_ENCODING", "Request encoding is not supported");
  } else if (isTransientDbError(err)) {
    appError = AppError.unavailable("Database is busy, please retry");
    req.log?.warn({ err, requestId }, "transient database error mapped to 503");
  } else {
    appError = new AppError(500, "INTERNAL_ERROR", "Unexpected server error");
  }

  if (appError.status >= 500) {
    req.log?.error({ err, requestId }, "request failed");
  }
  if (appError.retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(appError.retryAfterSeconds));
  }
  const body: Record<string, unknown> = {
    error: {
      code: appError.code,
      message: appError.message,
      requestId,
      ...(appError.details !== undefined ? { details: appError.details } : {}),
    },
  };
  res.status(appError.status).json(body);
}

export function notFoundMiddleware(req: Request, res: Response): void {
  res.status(404).json({
    error: { code: "NOT_FOUND", message: "Route not found", requestId: req.requestId },
  });
}

export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

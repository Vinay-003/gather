import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { Config } from "../config/env.js";
import { AppError } from "./errors.js";
import type { AuthRepository } from "../modules/auth/repository.js";
import { toUserDto, type AuthService } from "../modules/auth/service.js";

declare global {
  namespace Express {
    interface Request {
      user?: { id: string; email: string; displayName: string; role: "CUSTOMER" | "ADMIN" } | undefined;
    }
  }
}

/**
 * Authenticate from the Bearer JWT, then load the *current* user row.
 * The role in the token is never trusted; the database role is.
 */
export function authenticate(config: Config, authRepo: AuthRepository) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const header = req.header("authorization") ?? "";
      const [scheme, token] = header.split(" ");
      if (scheme !== "Bearer" || !token) throw AppError.unauthorized();
      let payload: jwt.JwtPayload;
      try {
        payload = jwt.verify(token, config.jwtSecret, {
          algorithms: ["HS256"],
          issuer: config.jwtIssuer,
          audience: config.jwtAudience,
        }) as jwt.JwtPayload;
      } catch {
        throw AppError.unauthorized("Invalid or expired token");
      }
      const subject = payload.sub;
      if (!subject || typeof subject !== "string") throw AppError.unauthorized("Invalid token");
      const user = await authRepo.findById(subject);
      if (!user) throw AppError.unauthorized("Invalid or expired token");
      req.user = toUserDto(user) as Request["user"];
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireRole(...roles: Array<"CUSTOMER" | "ADMIN">) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(AppError.unauthorized());
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(AppError.forbidden("Insufficient permissions"));
      return;
    }
    next();
  };
}

/** Bounded in-process attempt limiter (per IP + normalized email).
 *  Multi-instance deployments need a shared store — documented limitation. */
export function authAttemptLimiter(maxAttempts = 20, windowMs = 15 * 60 * 1000) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, _res: Response, next: NextFunction): void => {
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const key = `${req.ip ?? "unknown"}|${email}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }
    entry.count += 1;
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    if (entry.count > maxAttempts) {
      next(
        new AppError(429, "RATE_LIMITED", "Too many authentication attempts, try again later", {
          retryAfterSeconds: 60,
        }),
      );
      return;
    }
    next();
  };
}

export type { AuthService };

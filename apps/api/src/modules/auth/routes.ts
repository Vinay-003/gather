import { Router } from "express";
import { loginSchema, registerSchema } from "@gather/contracts";
import { AppError } from "../../shared/errors.js";
import { asyncHandler } from "../../shared/http.js";
import { authenticate, authAttemptLimiter } from "../../shared/auth.js";
import type { Logger } from "pino";
import type { Config } from "../../config/env.js";
import type { AuthRepository } from "./repository.js";
import type { AuthService } from "./service.js";

export interface AuthRouterDeps {
  authService: AuthService;
  authRepo: AuthRepository;
  config: Config;
  logger: Logger;
}

function parseBody<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: unknown } },
  body: unknown,
): T {
  const result = schema.safeParse(body);
  if (!result.success) throw result.error;
  return result.data;
}

export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();
  const { authService, authRepo, config } = deps;
  const limiter = authAttemptLimiter();

  router.post(
    "/register",
    limiter,
    asyncHandler(async (req, res) => {
      const input = parseBody(registerSchema, req.body);
      const result = await authService.register(input);
      res.status(201).json(result);
    }),
  );

  router.post(
    "/login",
    limiter,
    asyncHandler(async (req, res) => {
      const input = parseBody(loginSchema, req.body);
      const result = await authService.login(input);
      res.status(200).json(result);
    }),
  );

  router.get(
    "/me",
    authenticate(config, authRepo),
    asyncHandler(async (req, res) => {
      if (!req.user) throw AppError.unauthorized();
      res.status(200).json(req.user);
    }),
  );

  return router;
}

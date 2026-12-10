import { Router } from "express";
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

export function createAuthRouter(_deps: AuthRouterDeps): Router {
  return Router();
}

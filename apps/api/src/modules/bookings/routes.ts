import { Router } from "express";
import type { Config } from "../../config/env.js";
import type { AuthRepository } from "../auth/repository.js";
import type { AuthService } from "../auth/service.js";
import type { BookingsService } from "./service.js";

export interface BookingsRouterDeps {
  bookingsService: BookingsService;
  authService: AuthService;
  authRepo: AuthRepository;
  config: Config;
}

export function createBookingsRouter(_deps: BookingsRouterDeps): Router {
  return Router();
}

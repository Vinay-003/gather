import { Router } from "express";
import { paginationQuerySchema } from "@gather/contracts";
import { AppError } from "../../shared/errors.js";
import { asyncHandler } from "../../shared/http.js";
import { authenticate } from "../../shared/auth.js";
import { parseQuery, parseUuidParam } from "../../shared/validate.js";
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

export function createBookingsRouter(deps: BookingsRouterDeps): Router {
  const router = Router();
  const { bookingsService, authRepo, config } = deps;
  const auth = authenticate(config, authRepo);

  router.get(
    "/bookings/me",
    auth,
    asyncHandler(async (req, res) => {
      if (!req.user) throw AppError.unauthorized();
      const { page, pageSize } = parseQuery(paginationQuerySchema, req.query);
      res.status(200).json(await bookingsService.listMine(req.user.id, page, pageSize));
    }),
  );

  router.post(
    "/bookings/:id/cancel",
    auth,
    asyncHandler(async (req, res) => {
      if (!req.user) throw AppError.unauthorized();
      const id = parseUuidParam(req.params.id, "booking id");
      if (
        req.body !== undefined &&
        typeof req.body === "object" &&
        req.body !== null &&
        Object.keys(req.body).length > 0
      ) {
        throw AppError.validation("Cancel expects an empty body");
      }
      res.status(200).json(await bookingsService.cancel(req.user.id, id));
    }),
  );

  return router;
}

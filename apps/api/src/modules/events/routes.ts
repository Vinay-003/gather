import { Router } from "express";
import type { Config } from "../../config/env.js";
import type { AuthRepository } from "../auth/repository.js";
import type { AuthService } from "../auth/service.js";
import type { BookingsService } from "../bookings/service.js";
import type { EventsService } from "./service.js";

export interface EventsRouterDeps {
  eventsService: EventsService;
  bookingsService: BookingsService;
  authService: AuthService;
  authRepo: AuthRepository;
  config: Config;
}

export function createEventsRouter(_deps: EventsRouterDeps): Router {
  return Router();
}

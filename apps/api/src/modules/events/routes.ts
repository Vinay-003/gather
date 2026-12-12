import { Router } from "express";
import {
  addSeatsSchema,
  bookTicketsSchema,
  createEventSchema,
  paginationQuerySchema,
  searchEventsQuerySchema,
  updateEventSchema,
  uuidSchema,
} from "@gather/contracts";
import { AppError } from "../../shared/errors.js";
import { asyncHandler } from "../../shared/http.js";
import { authenticate, requireRole } from "../../shared/auth.js";
import { parseBody, parseQuery, parseUuidParam } from "../../shared/validate.js";
import type { Config } from "../../config/env.js";
import type { AuthRepository } from "../auth/repository.js";
import type { AuthService } from "../auth/service.js";
import type { BookingsService } from "../bookings/service.js";
import { toEventDto } from "./repository.js";
import type { EventsService } from "./service.js";

export interface EventsRouterDeps {
  eventsService: EventsService;
  bookingsService: BookingsService;
  authService: AuthService;
  authRepo: AuthRepository;
  config: Config;
}

export function createEventsRouter(deps: EventsRouterDeps): Router {
  const router = Router();
  const { eventsService, bookingsService, authRepo, config } = deps;
  const auth = authenticate(config, authRepo);
  const adminOnly = requireRole("ADMIN");

  router.post(
    "/events",
    auth,
    adminOnly,
    asyncHandler(async (req, res) => {
      const input = parseBody(createEventSchema, req.body);
      const event = await eventsService.createEvent(input);
      res.status(201).json(toEventDto(event));
    }),
  );

  router.get(
    "/events/search",
    auth,
    asyncHandler(async (req, res) => {
      const input = parseQuery(searchEventsQuerySchema, req.query);
      res.status(200).json(await eventsService.search(input));
    }),
  );

  router.get(
    "/events",
    auth,
    asyncHandler(async (req, res) => {
      const { page, pageSize } = parseQuery(paginationQuerySchema, req.query);
      res.status(200).json(await eventsService.listUpcoming(page, pageSize));
    }),
  );

  router.get(
    "/admin/events",
    auth,
    adminOnly,
    asyncHandler(async (req, res) => {
      const { page, pageSize } = parseQuery(paginationQuerySchema, req.query);
      res.status(200).json(await eventsService.listAdmin(page, pageSize));
    }),
  );

  router.get(
    "/events/:id/sale",
    auth,
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      res.status(200).json(await eventsService.getCurrentSale(id));
    }),
  );

  router.get(
    "/events/:id",
    auth,
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      const event = await eventsService.getEvent(id);
      res.status(200).json(toEventDto(event));
    }),
  );

  router.put(
    "/events/:id",
    auth,
    adminOnly,
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      const input = parseBody(updateEventSchema, req.body);
      const event = await eventsService.updateEvent(id, input);
      res.status(200).json(toEventDto(event));
    }),
  );

  router.delete(
    "/events/:id",
    auth,
    adminOnly,
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      await eventsService.deleteEvent(id);
      res.status(204).send();
    }),
  );

  router.post(
    "/events/:id/book",
    auth,
    asyncHandler(async (req, res) => {
      if (!req.user) throw AppError.unauthorized();
      const id = parseUuidParam(req.params.id);
      const { tickets } = parseBody(bookTicketsSchema, req.body);
      const rawKey = req.header("idempotency-key");
      let idempotencyKey: string | null = null;
      if (rawKey !== undefined) {
        const parsed = uuidSchema.safeParse(rawKey);
        if (!parsed.success) throw AppError.validation("Idempotency-Key must be a UUID");
        idempotencyKey = parsed.data;
      }
      const outcome = await bookingsService.book(req.user.id, id, tickets, idempotencyKey);
      res.status(outcome.replay ? 200 : 201).json(outcome.booking);
    }),
  );

  router.post(
    "/events/:id/add-seats",
    auth,
    adminOnly,
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      const { seats } = parseBody(addSeatsSchema, req.body);
      const event = await eventsService.addSeats(id, seats);
      res.status(200).json(toEventDto(event));
    }),
  );

  return router;
}

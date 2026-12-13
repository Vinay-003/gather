import { randomUUID } from "node:crypto";
import { saleConfigSchema, verifyInternalRequest } from "@gather/contracts";
import cors from "cors";
import express, { type Express } from "express";
import helmet from "helmet";
import pino, { type Logger } from "pino";
import { z } from "zod";
import type { Config } from "./config/env.js";
import { claimInternalNonce } from "./infrastructure/db/internal-nonce.js";
import type { Pool } from "./infrastructure/db/pool.js";
import { withTransaction } from "./infrastructure/db/pool.js";
import { AuthRepository } from "./modules/auth/repository.js";
import { createAuthRouter } from "./modules/auth/routes.js";
import { AuthService } from "./modules/auth/service.js";
import { admitBookingRequestInTransaction } from "./modules/booking-queue/admission-repository.js";
import {
  advanceAdmissionSkipInTransaction,
  recordSoldOutCutoffIfDrained,
} from "./modules/booking-queue/inventory-signals.js";
import {
  beginSaleTransition,
  finalizeSaleTransitionInTransaction,
  recordSaleTransitionFenceInTransaction,
} from "./modules/booking-queue/sale-transition.js";
import { closeSale, getQueueMetrics, openSale, upsertDraftSale } from "./modules/booking-queue/sale-admin.js";
import { BookingsRepository } from "./modules/bookings/repository.js";
import { createBookingsRouter } from "./modules/bookings/routes.js";
import { BookingsService } from "./modules/bookings/service.js";
import { EventsRepository } from "./modules/events/repository.js";
import { createEventsRouter } from "./modules/events/routes.js";
import { EventsService } from "./modules/events/service.js";
import { createOpenApi, mountSwagger } from "./openapi.js";
import { authenticate, requireRole } from "./shared/auth.js";
import { AppError } from "./shared/errors.js";
import { asyncHandler, errorMiddleware, notFoundMiddleware } from "./shared/http.js";
import { parseUuidParam } from "./shared/validate.js";

export interface AppDeps {
  config: Config;
  pool: Pool;
  logger?: Logger;
  internalBodyTimeoutMs?: number;
}

export function createApp(deps: AppDeps): Express {
  const { config, pool } = deps;
  const logger = deps.logger ?? pino({ level: config.logLevel === "silent" ? "silent" : config.logLevel });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.nodeEnv === "production" ? 1 : false);
  app.use(helmet());
  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || config.corsOrigins.includes(origin)) cb(null, true);
        else cb(new Error("Origin not allowed"));
      },
    }),
  );
  app.use((req, res, next) => {
    const incoming = req.header("x-request-id");
    req.requestId = incoming && /^[A-Za-z0-9-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    req.log = logger.child({ requestId: req.requestId });
    res.setHeader("x-request-id", req.requestId);
    next();
  });
  app.post(
    [
      "/internal/booking-requests/admit",
      "/internal/booking-requests/reconcile",
      "/internal/sales/admission-skip",
      "/internal/sales/authority",
      "/internal/sales/transitions/fence",
      "/internal/sales/transitions/finalize",
    ],
    (_req, _res, next) => {
      if (!config.highDemandBookingEnabled || !config.internalAdmissionKeys.length)
        return next(AppError.notFound());
      next();
    },
    (req, res, next) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        res.setHeader("Connection", "close");
        res.status(408).json({
          error: { code: "REQUEST_TIMEOUT", message: "Request body timed out", requestId: req.requestId },
        });
        res.once("finish", () => req.destroy());
      }, deps.internalBodyTimeoutMs ?? 12_000);
      timer.unref();
      res.once("close", () => clearTimeout(timer));
      express.raw({ type: "application/json", limit: "32kb", inflate: false })(req, res, (err) => {
        clearTimeout(timer);
        if (!timedOut) next(err);
      });
    },
    asyncHandler(async (req, res) => {
      const target = req.path;
      if (
        !req.is("application/json") ||
        !Buffer.isBuffer(req.body) ||
        req.originalUrl !== target ||
        ![
          "/internal/booking-requests/admit",
          "/internal/booking-requests/reconcile",
          "/internal/sales/admission-skip",
          "/internal/sales/authority",
          "/internal/sales/transitions/fence",
          "/internal/sales/transitions/finalize",
        ].includes(target)
      )
        throw AppError.unauthorized();
      const verified = await verifyInternalRequest(
        {
          sender: "edge",
          recipient: "api",
          method: "POST",
          path: target,
          body: req.body,
        },
        {
          keyId: req.header("x-gather-key-id") ?? "",
          timestamp: req.header("x-gather-timestamp") ?? "",
          nonce: req.header("x-gather-nonce") ?? "",
          signature: req.header("x-gather-signature") ?? "",
        },
        { keys: config.internalAdmissionKeys, now: Math.floor(Date.now() / 1000) },
      );
      if (!verified) throw AppError.unauthorized();
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(req.body));
      } catch {
        throw AppError.validation("Invalid JSON");
      }
      const outcome = await withTransaction(pool, async (client) => {
        if (
          !(await claimInternalNonce(client, {
            sender: "edge",
            nonce: verified.nonce,
            timestamp: verified.timestamp,
          }))
        )
          throw AppError.unauthorized();
        if (target === "/internal/booking-requests/admit")
          return admitBookingRequestInTransaction(client, body as never);
        if (target === "/internal/sales/admission-skip")
          return advanceAdmissionSkipInTransaction(client, body);
        if (target === "/internal/booking-requests/reconcile") {
          const identity = z
            .strictObject({ eventId: z.uuid(), saleGeneration: z.uuid(), admissionId: z.uuid() })
            .safeParse(body);
          if (!identity.success) throw AppError.validation("Invalid reconciliation identity");
          const found = await client.query<{
            id: string;
            admission_id: string;
            status: string;
            payload: unknown;
          }>(
            `SELECT r.id,r.admission_id,r.status,o.payload FROM booking_requests r
             LEFT JOIN booking_outbox o ON o.aggregate_id=r.id AND o.event_type IN ('BOOKING_CONFIRMED','BOOKING_REJECTED')
             WHERE r.event_id=$1 AND r.sale_generation=$2 AND r.admission_id=$3`,
            [identity.data.eventId, identity.data.saleGeneration, identity.data.admissionId],
          );
          const row = found.rows[0];
          if (!row) throw AppError.notFound("Admission not found");
          return {
            admissionId: row.admission_id,
            bookingRequestId: row.id,
            status: row.status,
            result: row.payload ?? null,
          };
        }
        if (target === "/internal/sales/transitions/fence") {
          const proof = z
            .strictObject({
              eventId: z.uuid(),
              saleGeneration: z.uuid(),
              transitionId: z.uuid(),
              unresolvedEntries: z.literal(0),
            })
            .safeParse(body);
          if (!proof.success) throw AppError.validation("Invalid transition fence proof");
          return recordSaleTransitionFenceInTransaction(client, proof.data);
        }
        if (target === "/internal/sales/transitions/finalize") {
          const finalize = z
            .strictObject({
              eventId: z.uuid(),
              saleGeneration: z.uuid(),
              transitionId: z.uuid(),
              nextSale: z.strictObject({
                saleGeneration: z.uuid(),
                bookingMode: z.enum(["DIRECT", "QUEUED"]),
                queuePolicy: z.enum(["FIFO", "RANDOMIZED_PREQUEUE_FIFO"]),
                waitingRoomOpensAt: z.iso.datetime().nullable(),
                saleOpensAt: z.iso.datetime().nullable(),
                saleClosesAt: z.iso.datetime().nullable(),
                maxTicketsPerUser: z.number().int().min(1).max(1_000_000),
                admissionBatchSize: z.number().int().min(1).max(100),
              }),
            })
            .safeParse(body);
          if (!finalize.success) throw AppError.validation("Invalid successor sale configuration");
          return finalizeSaleTransitionInTransaction(client, finalize.data);
        }
        const identity = z.strictObject({ eventId: z.uuid(), saleGeneration: z.uuid() }).safeParse(body);
        if (!identity.success) throw AppError.validation("Invalid sale identity");
        const event = await client.query<{ available_seats: number; deleted_at: Date | null }>(
          "SELECT available_seats,deleted_at FROM events WHERE id=$1 FOR UPDATE",
          [identity.data.eventId],
        );
        if (!event.rows[0] || event.rows[0].deleted_at) throw AppError.notFound("Event not found");
        const result = await client.query<{
          event_id: string;
          sale_generation: string;
          booking_mode: string;
          queue_policy: string;
          sale_status: string;
          waiting_room_opens_at: Date | null;
          sale_opens_at: Date | null;
          sale_closes_at: Date | null;
          max_tickets_per_user: number;
          admission_batch_size: number;
          transition_draining: boolean;
          inventory_version: string;
          sold_out_cutoff_sequence: string | null;
          sold_out_inventory_version: string | null;
        }>(
          `SELECT event_id,sale_generation,booking_mode,queue_policy,sale_status,waiting_room_opens_at,
                   sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size,inventory_version,
                   sold_out_cutoff_sequence,sold_out_inventory_version,
                   (sale_status='PAUSED' AND EXISTS(SELECT 1 FROM sale_transitions t
                     WHERE t.event_id=event_sales.event_id AND t.sale_generation=event_sales.sale_generation
                       AND t.fenced_at IS NULL)) AS transition_draining
            FROM event_sales WHERE event_id=$1 AND is_current FOR UPDATE`,
          [identity.data.eventId],
        );
        const row = result.rows[0];
        if (!row || row.sale_generation !== identity.data.saleGeneration.toLowerCase())
          throw AppError.conflict("SALE_GENERATION_MISMATCH", "The sale has changed");
        // This snapshot is taken under the event lock: if it authoritatively
        // observes zero seats, record the cutoff now so waiting entries beyond
        // the admission high-water mark are never admitted individually.
        const recorded = await recordSoldOutCutoffIfDrained(client, identity.data.eventId);
        const soldOutCutoff = recorded
          ? recorded
          : row.sale_status === "SOLD_OUT" &&
              row.sold_out_cutoff_sequence !== null &&
              row.sold_out_inventory_version !== null
            ? {
                sequenceNumber: Number(row.sold_out_cutoff_sequence),
                version: Number(row.sold_out_inventory_version),
              }
            : null;
        const health = await client.query<{ healthy: boolean }>(
          "SELECT EXISTS(SELECT 1 FROM booking_worker_heartbeats WHERE expires_at > clock_timestamp()) AS healthy",
        );
        return {
          backendHealthy: health.rows[0]!.healthy,
          transitionDraining: row.transition_draining,
          inventoryAvailable: event.rows[0].available_seats > 0,
          availableSeats: event.rows[0].available_seats,
          inventoryVersion: recorded ? recorded.version : Number(row.inventory_version),
          soldOutCutoff,
          sale: saleConfigSchema.parse({
            eventId: row.event_id,
            saleGeneration: row.sale_generation,
            bookingMode: row.booking_mode,
            queuePolicy: row.queue_policy,
            saleStatus: recorded ? "SOLD_OUT" : row.sale_status,
            waitingRoomOpensAt: row.waiting_room_opens_at?.toISOString() ?? null,
            saleOpensAt: row.sale_opens_at?.toISOString() ?? null,
            saleClosesAt: row.sale_closes_at?.toISOString() ?? null,
            maxTicketsPerUser: row.max_tickets_per_user,
            admissionBatchSize: row.admission_batch_size,
          }),
        };
      });
      res.status(200).json(outcome);
    }),
  );
  app.use(express.json({ limit: "32kb" }));

  app.get("/health/live", (_req, res) => {
    res.json({ status: "ok" });
  });
  app.get(
    "/health/ready",
    asyncHandler(async (_req, res) => {
      try {
        await Promise.race([
          pool.query("SELECT 1"),
          new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2_000)),
        ]);
        res.json({ status: "ready" });
      } catch {
        res.status(503).json({ status: "not-ready" });
      }
    }),
  );

  // Composition root: repositories -> services -> routers.
  const authRepo = new AuthRepository(pool);
  const eventsRepo = new EventsRepository(pool);
  const bookingsRepo = new BookingsRepository(pool);
  const authService = new AuthService(authRepo, config, logger);
  const eventsService = new EventsService(eventsRepo, bookingsRepo, logger);
  const bookingsService = new BookingsService(bookingsRepo, eventsRepo, logger);

  app.post(
    "/api/admin/events/:id/sale-transition",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const eventId = parseUuidParam(req.params.id);
      const input = z.strictObject({ saleGeneration: z.uuid(), transitionId: z.uuid() }).safeParse(req.body);
      if (!input.success) throw AppError.validation("Invalid sale transition identity");
      const transition = await beginSaleTransition(pool, { eventId, ...input.data });
      res.status(202).json(transition);
    }),
  );

  app.get(
    "/api/admin/events/:id/sale",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      const sale = await eventsService.getCurrentSale(id);
      res.status(200).json(sale);
    }),
  );
  app.put(
    "/api/admin/events/:id/sale",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      res.status(200).json(await upsertDraftSale(pool, id, req.body));
    }),
  );
  app.post(
    "/api/admin/events/:id/sale/open",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      res.status(200).json(await openSale(pool, id, req.body));
    }),
  );
  app.post(
    "/api/admin/events/:id/sale/close",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      res.status(200).json(await closeSale(pool, id, req.body));
    }),
  );
  app.get(
    "/api/admin/events/:id/queue-metrics",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (req, res) => {
      const id = parseUuidParam(req.params.id);
      res.status(200).json(await getQueueMetrics(pool, id));
    }),
  );

  app.use("/api/auth", createAuthRouter({ authService, authRepo, config, logger }));
  app.use("/api", createEventsRouter({ eventsService, bookingsService, authService, authRepo, config }));
  app.use("/api", createBookingsRouter({ bookingsService, authService, authRepo, config }));

  app.get(
    "/api/admin/operations/health",
    authenticate(config, authRepo),
    requireRole("ADMIN"),
    asyncHandler(async (_req, res) => {
      const [database, worker, queue, outbox, soldOut, execution] = await Promise.all([
        pool.query("SELECT 1"),
        pool.query<{ healthy: boolean; last_heartbeat_seconds: number | null }>(
          `SELECT EXISTS(SELECT 1 FROM booking_worker_heartbeats WHERE expires_at > clock_timestamp()) AS healthy,
            (SELECT GREATEST(0,extract(epoch FROM clock_timestamp()-max(expires_at-interval '90 seconds')))::int
             FROM booking_worker_heartbeats) AS last_heartbeat_seconds`,
        ),
        pool.query<{ depth: number }>(
          "SELECT count(*)::int AS depth FROM booking_requests WHERE status IN ('PENDING','PROCESSING','RETRY_PENDING')",
        ),
        pool.query<{ backlog: number; oldest_seconds: number | null }>(
          `SELECT count(*)::int AS backlog,
             (extract(epoch FROM clock_timestamp()-min(created_at)))::int AS oldest_seconds
           FROM booking_outbox WHERE delivered_at IS NULL`,
        ),
        pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM event_sales WHERE is_current AND sale_status='SOLD_OUT'",
        ),
        pool.query<{ retries: string; expired_leases: number; completions_last_minute: number }>(
          `SELECT coalesce(sum(GREATEST(attempt_count-1,0)) FILTER (WHERE status IN ('PENDING','PROCESSING','RETRY_PENDING')),0)::text AS retries,
             count(*) FILTER (WHERE status='PROCESSING' AND lease_expires_at <= clock_timestamp())::int AS expired_leases,
             count(*) FILTER (WHERE completed_at > clock_timestamp()-interval '60 seconds')::int AS completions_last_minute
           FROM booking_requests`,
        ),
      ]);
      const workerHealthy = worker.rows[0]!.healthy;
      res.status(200).json({
        process: "alive",
        database: database.rowCount === 1 ? "reachable" : "unavailable",
        bookingWorker: {
          enabled: config.highDemandBookingEnabled && config.bookingWorkerEnabled,
          healthy: workerHealthy,
          lastHeartbeatSeconds: worker.rows[0]!.last_heartbeat_seconds,
        },
        admission: {
          enabled: false,
          reason: "AUTOMATIC_ADMISSION_NOT_ENABLED",
        },
        outbox: {
          enabled: config.highDemandBookingEnabled && config.outboxDispatcherEnabled,
          backlog: outbox.rows[0]!.backlog,
          oldestSeconds: outbox.rows[0]!.oldest_seconds,
        },
        queueDepth: queue.rows[0]!.depth,
        execution: {
          retries: Number(execution.rows[0]!.retries),
          expiredLeases: execution.rows[0]!.expired_leases,
          completionsLastMinute: execution.rows[0]!.completions_last_minute,
        },
        soldOutSales: soldOut.rows[0]!.count,
        databasePool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      });
    }),
  );

  const openapi = createOpenApi(config);
  app.get("/api/openapi.json", (_req, res) => res.json(openapi));
  mountSwagger(app, openapi);

  app.use(notFoundMiddleware);
  app.use(errorMiddleware);
  return app;
}

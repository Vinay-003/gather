import type { Express } from "express";
import {
  adminSaleUpsertSchema,
  queueMetricsSchema,
  saleGenerationRequestSchema,
  waitingRoomJoinSchema,
  waitingRoomStatusSchema,
} from "@gather/contracts";
import swaggerUi from "swagger-ui-express";
import { z } from "zod";
import type { Config } from "./config/env.js";

const errorSchema = {
  type: "object",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "requestId"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: {},
        requestId: { type: "string" },
      },
    },
  },
};

const responses = (description: string, schema?: object) => ({
  description,
  content: schema ? { "application/json": { schema } } : undefined,
});

const err = { description: "Error envelope", content: { "application/json": { schema: errorSchema } } };
const authHeader = [{ bearerAuth: [] }];
const idParam = [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }];
const pageParams = [
  { name: "page", in: "query", schema: { type: "integer", minimum: 1, default: 1 } },
  { name: "pageSize", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 12 } },
];

const saleConfig = {
  type: "object",
  additionalProperties: false,
  required: [
    "eventId",
    "saleGeneration",
    "bookingMode",
    "queuePolicy",
    "saleStatus",
    "waitingRoomOpensAt",
    "saleOpensAt",
    "saleClosesAt",
    "maxTicketsPerUser",
    "admissionBatchSize",
  ],
  properties: {
    eventId: { type: "string", format: "uuid" },
    saleGeneration: { type: "string", format: "uuid" },
    bookingMode: { type: "string", enum: ["DIRECT", "QUEUED"] },
    queuePolicy: { type: "string", enum: ["FIFO", "RANDOMIZED_PREQUEUE_FIFO"] },
    saleStatus: {
      type: "string",
      enum: ["DRAFT", "WAITING_ROOM_OPEN", "SALE_OPEN", "PAUSED", "SOLD_OUT", "CLOSED"],
    },
    waitingRoomOpensAt: { type: ["string", "null"], format: "date-time" },
    saleOpensAt: { type: ["string", "null"], format: "date-time" },
    saleClosesAt: { type: ["string", "null"], format: "date-time" },
    maxTicketsPerUser: { type: "integer", minimum: 1, maximum: 1_000_000 },
    admissionBatchSize: { type: "integer", minimum: 1, maximum: 100 },
  },
};

const adminSaleUpsert = z.toJSONSchema(adminSaleUpsertSchema);
const saleGenerationRequest = z.toJSONSchema(saleGenerationRequestSchema);
const queueMetrics = z.toJSONSchema(queueMetricsSchema);
const waitingStatus = z.toJSONSchema(waitingRoomStatusSchema);
const waitingJoin = z.toJSONSchema(waitingRoomJoinSchema);
const waitingStatusOperation = {
  summary: "Get the authenticated user's waiting-room entry (gateway only)",
  description:
    "Requires the edge gateway and an enabled waiting room. The API origin does not serve this route.",
  security: authHeader,
  parameters: idParam,
  responses: {
    200: responses("Waiting-room entry", waitingStatus),
    400: err,
    401: err,
    404: err,
    429: err,
    503: err,
  },
};

const eventDto = {
  type: "object",
  required: [
    "id",
    "code",
    "name",
    "venue",
    "category",
    "startsAt",
    "ticketPrice",
    "capacity",
    "availableSeats",
    "description",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    code: { type: "string" },
    name: { type: "string" },
    venue: { type: "string" },
    category: { type: "string", enum: ["CONCERT", "CONFERENCE", "SPORTS", "THEATRE", "OTHER"] },
    startsAt: { type: "string", format: "date-time" },
    ticketPrice: { type: "string", example: "499.00" },
    capacity: { type: "integer" },
    availableSeats: { type: "integer" },
    description: { type: "string" },
  },
};

const eventInput = {
  type: "object",
  required: ["code", "name", "venue", "category", "startsAt", "ticketPrice"],
  properties: {
    code: { type: "string" },
    name: { type: "string" },
    venue: { type: "string" },
    category: { type: "string", enum: ["CONCERT", "CONFERENCE", "SPORTS", "THEATRE", "OTHER"] },
    startsAt: { type: "string", format: "date-time", description: "Must include a timezone offset" },
    ticketPrice: {
      type: "string",
      description: "Decimal rupees from 0 through 1000000.00, with up to two fractional digits",
      example: "499.00",
    },
    description: { type: "string" },
  },
};

const paginated = (item: object) => ({
  type: "object",
  required: ["items", "page", "pageSize", "total"],
  properties: {
    items: { type: "array", items: item },
    page: { type: "integer" },
    pageSize: { type: "integer" },
    total: { type: "integer" },
  },
});

const bookingDto = {
  type: "object",
  required: [
    "id",
    "eventId",
    "event",
    "tickets",
    "unitPrice",
    "totalPrice",
    "bookedAt",
    "status",
    "cancelledAt",
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    eventId: { type: "string", format: "uuid" },
    event: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        name: { type: "string" },
        venue: { type: "string" },
        startsAt: { type: "string", format: "date-time" },
        category: { type: "string" },
      },
    },
    tickets: { type: "integer" },
    unitPrice: { type: "string" },
    totalPrice: { type: "string" },
    bookedAt: { type: "string", format: "date-time" },
    status: { type: "string", enum: ["CONFIRMED", "CANCELLED"] },
    cancelledAt: { type: "string", format: "date-time", nullable: true },
  },
};

const userDto = {
  type: "object",
  required: ["id", "email", "displayName", "role"],
  properties: {
    id: { type: "string", format: "uuid" },
    email: { type: "string" },
    displayName: { type: "string" },
    role: { type: "string", enum: ["CUSTOMER", "ADMIN"] },
  },
};

const authResponse = {
  type: "object",
  required: ["accessToken", "expiresIn", "user"],
  properties: {
    accessToken: { type: "string" },
    expiresIn: { type: "integer", example: 1800 },
    user: userDto,
  },
};

export function createOpenApi(config: Config) {
  void config;
  return {
    openapi: "3.1.0",
    info: {
      title: "Gather API",
      version: "0.1.0",
      description:
        "Event ticket booking. Prices are decimal rupee strings; money is integer paise in the database. Booking is transactional and idempotency-key safe.",
    },
    components: {
      securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } },
      schemas: { Error: errorSchema, Event: eventDto, Booking: bookingDto, User: userDto },
    },
    paths: {
      "/api/auth/register": {
        post: {
          summary: "Register a customer",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["displayName", "email", "password"],
                  properties: {
                    displayName: { type: "string" },
                    email: { type: "string", format: "email" },
                    password: { type: "string", minLength: 12 },
                  },
                },
              },
            },
          },
          responses: { 201: responses("Auth response", authResponse), 400: err, 409: err, 429: err },
        },
      },
      "/api/auth/login": {
        post: {
          summary: "Log in",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["email", "password"],
                  properties: { email: { type: "string" }, password: { type: "string" } },
                },
              },
            },
          },
          responses: { 200: responses("Auth response", authResponse), 401: err, 429: err },
        },
      },
      "/api/auth/me": {
        get: {
          summary: "Current user",
          security: authHeader,
          responses: { 200: responses("User", userDto), 401: err },
        },
      },
      "/api/events": {
        post: {
          summary: "Create an event (admin)",
          security: authHeader,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  ...eventInput,
                  required: [...eventInput.required, "availableSeats"],
                  properties: {
                    ...eventInput.properties,
                    availableSeats: { type: "integer", minimum: 1, maximum: 1_000_000 },
                  },
                },
              },
            },
          },
          responses: { 201: responses("Event", eventDto), 400: err, 401: err, 403: err, 409: err },
        },
        get: {
          summary: "List upcoming events",
          security: authHeader,
          parameters: pageParams,
          responses: { 200: responses("Paginated events", paginated(eventDto)), 401: err },
        },
      },
      "/api/events/search": {
        get: {
          summary: "Search upcoming events",
          security: authHeader,
          parameters: [
            ...pageParams,
            { name: "name", in: "query", schema: { type: "string" } },
            { name: "venue", in: "query", schema: { type: "string" } },
            {
              name: "category",
              in: "query",
              schema: { type: "string", enum: ["CONCERT", "CONFERENCE", "SPORTS", "THEATRE", "OTHER"] },
            },
            {
              name: "from",
              in: "query",
              schema: { type: "string", format: "date-time" },
              description: "Inclusive",
            },
            {
              name: "to",
              in: "query",
              schema: { type: "string", format: "date-time" },
              description: "Exclusive",
            },
            { name: "minPrice", in: "query", schema: { type: "string" } },
            { name: "maxPrice", in: "query", schema: { type: "string" } },
            {
              name: "q",
              in: "query",
              schema: { type: "string" },
              description: "Substring match on name or venue",
            },
          ],
          responses: { 200: responses("Paginated events", paginated(eventDto)), 400: err, 401: err },
        },
      },
      "/api/events/{id}": {
        get: {
          summary: "Get an event",
          security: authHeader,
          parameters: idParam,
          responses: { 200: responses("Event", eventDto), 400: err, 404: err },
        },
        put: {
          summary: "Update an event (admin)",
          security: authHeader,
          parameters: idParam,
          requestBody: { required: true, content: { "application/json": { schema: eventInput } } },
          responses: { 200: responses("Event", eventDto), 400: err, 403: err, 404: err, 409: err },
        },
        delete: {
          summary: "Soft-delete an event (admin)",
          security: authHeader,
          parameters: idParam,
          responses: { 204: { description: "Deleted" }, 403: err, 404: err, 409: err },
        },
      },
      "/api/events/{id}/sale": {
        get: {
          summary: "Get the current sale configuration for an active event",
          security: authHeader,
          parameters: idParam,
          responses: { 200: responses("Current sale", saleConfig), 400: err, 401: err, 404: err },
        },
      },
      "/api/events/{id}/waiting-room/join": {
        post: {
          summary: "Join the waiting room (gateway only)",
          description:
            "Requires the edge gateway and an enabled waiting room. A new entry returns 202; an identical retry returns 200. Hosted new joins require Turnstile. Joining does not reserve a seat.",
          security: authHeader,
          parameters: idParam,
          requestBody: { required: true, content: { "application/json": { schema: waitingJoin } } },
          responses: {
            200: responses("Existing entry", waitingStatus),
            202: responses("New entry", waitingStatus),
            400: err,
            401: err,
            404: err,
            409: err,
            429: err,
            503: err,
          },
        },
      },
      "/api/events/{id}/waiting-room/me": { get: waitingStatusOperation },
      "/api/events/{id}/waiting-room/status": { get: waitingStatusOperation },
      "/api/admin/events/{id}/sale-transition": {
        post: {
          summary: "Pause a queued sale and begin a generation transition (admin)",
          description:
            "Creates an idempotent transition intent and pauses joins. A successor generation is not created until the Durable Object and PostgreSQL drain are verified.",
          security: authHeader,
          parameters: idParam,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["saleGeneration", "transitionId"],
                  properties: {
                    saleGeneration: { type: "string", format: "uuid" },
                    transitionId: { type: "string", format: "uuid" },
                  },
                },
              },
            },
          },
          responses: { 202: responses("Transition started"), 400: err, 401: err, 403: err, 409: err },
        },
      },
      "/api/admin/events/{id}/sale": {
        get: {
          summary: "Get the current sale configuration (admin)",
          security: authHeader,
          parameters: idParam,
          responses: { 200: responses("Current sale", saleConfig), 401: err, 403: err, 404: err },
        },
        put: {
          summary: "Create or update a draft sale (admin)",
          description:
            "Only a DRAFT sale can be configured. An active sale must be closed or transitioned first; this endpoint never edits a live sale's mode, window, or policy.",
          security: authHeader,
          parameters: idParam,
          requestBody: { required: true, content: { "application/json": { schema: adminSaleUpsert } } },
          responses: {
            200: responses("Draft sale", saleConfig),
            400: err,
            401: err,
            403: err,
            404: err,
            409: err,
          },
        },
      },
      "/api/admin/events/{id}/sale/open": {
        post: {
          summary: "Open a draft sale (admin)",
          description:
            "Transitions DRAFT to WAITING_ROOM_OPEN (before the sale opening time) or SALE_OPEN. Requires the current sale generation.",
          security: authHeader,
          parameters: idParam,
          requestBody: { required: true, content: { "application/json": { schema: saleGenerationRequest } } },
          responses: {
            200: responses("Opened sale", saleConfig),
            400: err,
            401: err,
            403: err,
            404: err,
            409: err,
          },
        },
      },
      "/api/admin/events/{id}/sale/close": {
        post: {
          summary: "Close an open sale (admin)",
          description:
            "Transitions WAITING_ROOM_OPEN, SALE_OPEN, or SOLD_OUT to CLOSED. Already-admitted requests receive definitive SALE_CLOSED outcomes from PostgreSQL. A sale paused for a generation transition is closed by finalizing that transition instead.",
          security: authHeader,
          parameters: idParam,
          requestBody: { required: true, content: { "application/json": { schema: saleGenerationRequest } } },
          responses: {
            200: responses("Closed sale", saleConfig),
            400: err,
            401: err,
            403: err,
            404: err,
            409: err,
          },
        },
      },
      "/api/admin/events/{id}/queue-metrics": {
        get: {
          summary: "Per-sale queue and execution metrics (admin)",
          description:
            "Derived from PostgreSQL execution requests and the sale row: request counts by status, oldest unresolved age, retries, expired leases, last-minute admission/completion counts, outbox backlog, inventory version, and any sold-out cutoff. Waiting-room depth held only in the Durable Object, lock-wait time, and FIFO-violation counters are not available from PostgreSQL and are not reported.",
          security: authHeader,
          parameters: idParam,
          responses: { 200: responses("Queue metrics", queueMetrics), 401: err, 403: err, 404: err },
        },
      },
      "/api/admin/events": {
        get: {
          summary: "Admin list including past events (admin)",
          security: authHeader,
          parameters: pageParams,
          responses: { 200: responses("Paginated events", paginated(eventDto)), 403: err },
        },
      },
      "/api/admin/operations/health": {
        get: {
          summary: "Protected API, queue and worker readiness (admin)",
          description:
            "Process liveness, database reachability, worker heartbeat, queue depth, outbox backlog and database pool counts. Does not certify edge admission readiness.",
          security: authHeader,
          responses: {
            200: responses("Operational health", {
              type: "object",
              required: [
                "process",
                "database",
                "bookingWorker",
                "admission",
                "outbox",
                "queueDepth",
                "execution",
                "soldOutSales",
                "databasePool",
              ],
              properties: {
                process: { type: "string", enum: ["alive"] },
                database: { type: "string", enum: ["reachable", "unavailable"] },
                bookingWorker: { type: "object" },
                admission: { type: "object" },
                outbox: { type: "object" },
                queueDepth: { type: "integer" },
                execution: { type: "object" },
                soldOutSales: { type: "integer" },
                databasePool: { type: "object" },
              },
            }),
            401: err,
            403: err,
          },
        },
      },
      "/api/events/{id}/book": {
        post: {
          summary: "Book tickets (idempotent with Idempotency-Key header)",
          security: authHeader,
          parameters: [
            ...idParam,
            {
              name: "Idempotency-Key",
              in: "header",
              required: false,
              schema: { type: "string", format: "uuid" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["tickets"],
                  properties: { tickets: { type: "integer", minimum: 1 } },
                },
              },
            },
          },
          responses: {
            201: responses("Booking created", bookingDto),
            200: responses("Booking replayed", bookingDto),
            400: err,
            404: err,
            409: err,
            503: err,
          },
        },
      },
      "/api/events/{id}/add-seats": {
        post: {
          summary: "Add seats (admin)",
          security: authHeader,
          parameters: idParam,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["seats"],
                  properties: { seats: { type: "integer", minimum: 1 } },
                },
              },
            },
          },
          responses: { 200: responses("Event", eventDto), 400: err, 403: err, 404: err },
        },
      },
      "/api/bookings/me": {
        get: {
          summary: "My booking history",
          security: authHeader,
          parameters: pageParams,
          responses: { 200: responses("Paginated bookings", paginated(bookingDto)), 401: err },
        },
      },
      "/api/bookings/{id}/cancel": {
        post: {
          summary: "Cancel my booking",
          security: authHeader,
          parameters: idParam,
          requestBody: {
            required: false,
            content: { "application/json": { schema: { type: "object", maxProperties: 0 } } },
          },
          responses: { 200: responses("Cancelled booking", bookingDto), 404: err, 409: err },
        },
      },
    },
  };
}

export function mountSwagger(app: Express, doc: ReturnType<typeof createOpenApi>): void {
  app.use(
    "/api/docs",
    swaggerUi.serve,
    swaggerUi.setup(doc, { swaggerOptions: { url: "/api/openapi.json" } }),
  );
}

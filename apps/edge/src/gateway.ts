import {
  addSeatsSchema,
  bookTicketsSchema,
  createEventSchema,
  loginSchema,
  registerSchema,
  saleConfigSchema,
  updateEventSchema,
  uuidSchema,
  waitingRoomJoinSchema,
  waitingRoomStatusSchema,
  saleTransitionRequestSchema,
  adminSaleUpsertSchema,
  saleGenerationRequestSchema,
  queueResultNotificationSchema,
  verifyInternalRequest,
  type SaleConfig,
  type WaitingRoomJoin,
} from "@gather/contracts";
import { deliverNextAdmission } from "./durable-objects/admission-delivery.js";
import { pumpAdmissions } from "./durable-objects/admission-pump.js";
import { fetchSaleAuthority } from "./durable-objects/sale-authority.js";
import {
  saleAcceptsJoins,
  waitingRoomName,
  type AdmissionAcknowledgment,
  type AdmissionReadiness,
  type AcknowledgeAdmissionResult,
  type PrepareAdmissionResult,
} from "./durable-objects/waiting-room.js";
import type { verifyAccessToken } from "./security/auth.js";
import { verifyTurnstile } from "./security/turnstile.js";
import { coordinateSaleTransition, parseInternalKey } from "./durable-objects/transition-coordinator.js";
import {
  checkRateLimit,
  rateLimitWindowSeconds,
  type RateLimitEnv,
  type RateLimitScope,
} from "./security/rate-limit.js";

export interface GatewayEnv extends RateLimitEnv {
  BACKEND_ORIGIN: string;
  FRONTEND_ORIGIN: string;
  JWT_SECRET: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
  LOCAL_DEVELOPMENT?: string;
  HIGH_DEMAND_BOOKING_ENABLED?: string;
  TURNSTILE_ENABLED?: string;
  TURNSTILE_SECRET?: string;
  TURNSTILE_HOSTNAME?: string;
  TURNSTILE_ACTION?: string;
  INTERNAL_RESULT_KEYS?: string;
  INTERNAL_ADMISSION_KEYS?: string;
  WAITING_ROOM?: { getByName(name: string): WaitingRoomRemote };
}

interface WaitingRoomIdentity {
  eventId: string;
  saleGeneration: string;
  userId: string;
}

interface WaitingRoomJoinInput extends WaitingRoomIdentity {
  quantity: number;
  idempotencyKey: string;
}

type WaitingRoomJoinResult =
  | { kind: "entry"; entry: unknown; created: boolean }
  | { kind: "conflict" | "sale_mismatch" | "sale_unavailable" | "quantity_limit" };

interface WaitingRoomRemote {
  findJoin(input: WaitingRoomJoinInput): Promise<WaitingRoomJoinResult | { kind: "missing" }>;
  join(input: WaitingRoomJoinInput, sale: SaleConfig): Promise<WaitingRoomJoinResult>;
  getEntry(identity: WaitingRoomIdentity): Promise<unknown>;
  receiveResult?(
    input: import("@gather/contracts").QueueResultNotification,
    nonce: string,
    timestamp: number,
  ): Promise<{ kind: string }>;
  fenceForTransition?(input: { eventId: string; saleGeneration: string; transitionId: string }): Promise<{
    kind: "fenced" | "draining" | "conflict";
    unresolved?: number;
  }>;
  beginTransitionDrain?(input: {
    eventId: string;
    saleGeneration: string;
    transitionId: string;
  }): Promise<{ kind: "fenced" | "draining" | "conflict"; unresolved?: number }>;
  prepareAdmission?(sale: SaleConfig, readiness: AdmissionReadiness): Promise<PrepareAdmissionResult>;
  acknowledgeAdmission?(input: AdmissionAcknowledgment): Promise<AcknowledgeAdmissionResult>;
}

interface GatewayDeps {
  forward: (request: Request) => Promise<Response>;
  verify: typeof verifyAccessToken;
  timeoutMs?: number;
  verifyChallenge?: typeof verifyTurnstile;
}

type BodySchema =
  | typeof addSeatsSchema
  | typeof bookTicketsSchema
  | typeof createEventSchema
  | typeof loginSchema
  | typeof registerSchema
  | typeof updateEventSchema
  | typeof waitingRoomJoinSchema
  | typeof adminSaleUpsertSchema
  | typeof saleGenerationRequestSchema
  | typeof saleTransitionRequestSchema;

interface Route {
  pattern: RegExp;
  methods: Partial<Record<string, BodySchema | null>>;
  public?: boolean;
  waitingRoom?: boolean;
  transition?: boolean;
  rateLimits?: Partial<Record<string, RateLimitScope>>;
}

// Each dynamic capture is a UUID. Static routes precede dynamic ones.
const routes: Route[] = [
  { pattern: /^\/health\/(?:live|ready)$/, methods: { GET: null }, public: true },
  { pattern: /^\/api\/openapi\.json$/, methods: { GET: null }, public: true },
  {
    pattern: /^\/api\/auth\/register$/,
    methods: { POST: registerSchema },
    public: true,
    rateLimits: { POST: "register" },
  },
  {
    pattern: /^\/api\/auth\/login$/,
    methods: { POST: loginSchema },
    public: true,
    rateLimits: { POST: "login" },
  },
  { pattern: /^\/api\/auth\/me$/, methods: { GET: null } },
  { pattern: /^\/api\/admin\/events$/, methods: { GET: null }, rateLimits: { GET: "admin-events" } },
  {
    pattern: /^\/api\/admin\/operations\/health$/,
    methods: { GET: null },
    rateLimits: { GET: "admin-events" },
  },
  {
    pattern: /^\/api\/admin\/events\/([^/]+)\/sale$/,
    methods: { GET: null, PUT: adminSaleUpsertSchema },
    rateLimits: { GET: "admin-events", PUT: "admin-events" },
  },
  {
    pattern: /^\/api\/admin\/events\/([^/]+)\/sale\/(?:open|close)$/,
    methods: { POST: saleGenerationRequestSchema },
    rateLimits: { POST: "admin-events" },
  },
  {
    pattern: /^\/api\/admin\/events\/([^/]+)\/queue-metrics$/,
    methods: { GET: null },
    rateLimits: { GET: "admin-events" },
  },
  {
    pattern: /^\/api\/admin\/events\/([^/]+)\/sale-transition$/,
    methods: {
      POST: saleTransitionRequestSchema,
    },
    transition: true,
    rateLimits: { POST: "admin-events" },
  },
  { pattern: /^\/api\/events\/([^/]+)\/sale$/, methods: { GET: null } },
  {
    pattern: /^\/api\/events\/([^/]+)\/waiting-room\/join$/,
    methods: { POST: waitingRoomJoinSchema },
    waitingRoom: true,
    rateLimits: { POST: "join-waiting-room" },
  },
  {
    pattern: /^\/api\/events\/([^/]+)\/waiting-room\/(?:me|status)$/,
    methods: { GET: null },
    waitingRoom: true,
    rateLimits: { GET: "waiting-room-status" },
  },
  { pattern: /^\/api\/events\/search$/, methods: { GET: null } },
  {
    pattern: /^\/api\/events$/,
    methods: { GET: null, POST: createEventSchema },
    rateLimits: { POST: "create-event" },
  },
  {
    pattern: /^\/api\/events\/([^/]+)\/book$/,
    methods: { POST: bookTicketsSchema },
    rateLimits: { POST: "book" },
  },
  {
    pattern: /^\/api\/events\/([^/]+)\/add-seats$/,
    methods: { POST: addSeatsSchema },
    rateLimits: { POST: "add-seats" },
  },
  {
    pattern: /^\/api\/events\/([^/]+)$/,
    methods: { GET: null, PUT: updateEventSchema, DELETE: null },
    rateLimits: { PUT: "update-event", DELETE: "delete-event" },
  },
  { pattern: /^\/api\/bookings\/me$/, methods: { GET: null } },
  {
    pattern: /^\/api\/bookings\/([^/]+)\/cancel$/,
    methods: { POST: null },
    rateLimits: { POST: "cancel-booking" },
  },
];

const bodyLimit = 32 * 1024;
const upstreamTimeoutMs = 12_000;
const requestHeaders = ["authorization", "content-type", "idempotency-key", "x-request-id"];
const responseHeaders = ["content-type", "retry-after", "www-authenticate"];
const corsResponseHeaders = ["x-request-id", "retry-after"];

class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

function isLoopback(url: URL): boolean {
  return /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
}

function parseConfiguredOrigin(raw: string, local: boolean): URL {
  const url = new URL(raw);
  if (
    (url.protocol !== "https:" && !(local && isLoopback(url) && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid gateway origin");
  }
  return url;
}

function findRoute(path: string): { route: Route; id: string | undefined } | undefined {
  for (const route of routes) {
    const match = route.pattern.exec(path);
    if (match) return { route, id: match[1] };
  }
  return undefined;
}

function isAllowed(route: Route, method: string): boolean {
  return Object.hasOwn(route.methods, method === "HEAD" ? "GET" : method);
}

function copyHeaders(source: Headers, names: string[], target = new Headers()): Headers {
  for (const name of names) {
    const value = source.get(name);
    if (value !== null) target.set(name, value);
  }
  return target;
}

async function readBoundedBody(request: Request, timeoutMs: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > bodyLimit) {
    throw new GatewayError(413, "PAYLOAD_TOO_LARGE", "JSON body exceeds 32 KiB");
  }
  if (!request.body) return null;
  const encoding = request.headers.get("content-encoding");
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const isJson = contentType === "application/json" && (!encoding || encoding === "identity");

  const reader = request.body.getReader();
  const buffer = new Uint8Array(bodyLimit);
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal]);
  let bytesRead = 0;
  try {
    while (true) {
      const chunk = await readWithAbort(reader, signal);
      // workerd may supply a stream for a bodyless POST.
      if (chunk.done) return bytesRead === 0 ? null : buffer.subarray(0, bytesRead);
      if (chunk.value.byteLength === 0) continue;
      if (!isJson) {
        void reader.cancel().catch(() => {});
        throw new GatewayError(415, "UNSUPPORTED_MEDIA_TYPE", "Send an uncompressed application/json body");
      }
      if (bytesRead + chunk.value.byteLength > bodyLimit) {
        // Do not wait on cancellation of the oversized upload.
        void reader.cancel().catch(() => {});
        throw new GatewayError(413, "PAYLOAD_TOO_LARGE", "JSON body exceeds 32 KiB");
      }
      buffer.set(chunk.value, bytesRead);
      bytesRead += chunk.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

function readWithAbort(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal) {
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const abort = () => {
      void reader.cancel().catch(() => {});
      reject(signal.reason);
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    void reader
      .read()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function readSaleBody(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > bodyLimit)
    throw waitingRoomUnavailable();
  const reader = response.body.getReader();
  const bytes = new Uint8Array(bodyLimit);
  let length = 0;
  try {
    while (true) {
      const chunk = await readWithAbort(reader, signal);
      if (chunk.done) break;
      if (length + chunk.value.byteLength > bodyLimit) {
        void reader.cancel().catch(() => {});
        throw waitingRoomUnavailable();
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length)),
    );
  } finally {
    reader.releaseLock();
  }
}

async function validateBody(
  request: Request,
  schema: BodySchema | null,
  timeoutMs: number,
): Promise<{ body: Uint8Array<ArrayBuffer> | null; data: unknown }> {
  const body = await readBoundedBody(request, timeoutMs);
  let parsed: unknown;
  if (body?.byteLength) {
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
    } catch {
      throw new GatewayError(400, "VALIDATION_ERROR", "Malformed JSON body");
    }
  }
  const verified = schema?.safeParse(parsed);
  if (verified && !verified.success) {
    throw new GatewayError(
      400,
      "VALIDATION_ERROR",
      "Validation failed",
      verified.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
    );
  }
  return { body, data: verified?.data };
}

function forwardWithAbort(
  forward: GatewayDeps["forward"],
  request: Request,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => forward(request))
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

const waitingRoomUnavailable = () =>
  new GatewayError(503, "TEMPORARILY_UNAVAILABLE", "Waiting room is temporarily unavailable");

async function challengeId(input: WaitingRoomJoinInput, token: string): Promise<string> {
  // Scope Siteverify retries to the same user, sale and token, never a client request header.
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(["gather-turnstile", input, token])),
    ),
  ).subarray(0, 16);
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x40;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function waitingEntryResponse(
  entry: unknown,
  identity: WaitingRoomIdentity,
  status: number,
  headers: Headers,
) {
  const result = waitingRoomStatusSchema.safeParse(entry);
  if (
    !result.success ||
    result.data.eventId !== identity.eventId ||
    result.data.saleGeneration !== identity.saleGeneration
  ) {
    throw waitingRoomUnavailable();
  }
  return Response.json(result.data, { status, headers });
}

function joinResponse(
  outcome: WaitingRoomJoinResult,
  identity: WaitingRoomIdentity,
  headers: Headers,
): Response {
  switch (outcome.kind) {
    case "entry":
      return waitingEntryResponse(outcome.entry, identity, outcome.created ? 202 : 200, headers);
    case "conflict":
      throw new GatewayError(409, "QUEUE_ENTRY_CONFLICT", "A different booking intent already exists");
    case "sale_mismatch":
      throw new GatewayError(409, "SALE_GENERATION_MISMATCH", "The sale has changed");
    case "sale_unavailable":
      throw new GatewayError(409, "WAITING_ROOM_NOT_OPEN", "Waiting room is not accepting joins");
    case "quantity_limit":
      throw new GatewayError(409, "USER_TICKET_LIMIT_EXCEEDED", "Quantity exceeds this sale's limit");
  }
}

async function waitingRoomResponse(
  request: Request,
  settings: GatewayEnv,
  forward: GatewayDeps["forward"],
  verifyChallenge: typeof verifyTurnstile,
  timeoutMs: number,
  eventId: string,
  userId: string,
  requestId: string,
  headers: Headers,
) {
  if (settings.HIGH_DEMAND_BOOKING_ENABLED !== "true" || !settings.WAITING_ROOM) {
    throw waitingRoomUnavailable();
  }
  const local = settings.LOCAL_DEVELOPMENT === "true";
  const joining = request.method === "POST";
  const { data } = await validateBody(request, joining ? waitingRoomJoinSchema : null, timeoutMs);
  const join = joining ? (data as WaitingRoomJoin) : null;
  const destination = parseConfiguredOrigin(settings.BACKEND_ORIGIN, local);
  destination.pathname = `/api/events/${eventId}/sale`;
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal]);
  const sale = await forwardWithAbort(
    forward,
    new Request(destination, {
      headers: copyHeaders(request.headers, ["authorization"], new Headers({ "x-request-id": requestId })),
      redirect: "manual",
      signal,
    }),
    signal,
  );
  if (sale.status === 401 || sale.status === 403) {
    void sale.body?.cancel().catch(() => {});
    throw new GatewayError(sale.status, sale.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", "Access denied");
  }
  if (sale.status === 404) {
    void sale.body?.cancel().catch(() => {});
    throw new GatewayError(404, "NOT_FOUND", "No current waiting room sale");
  }
  if (!sale.ok) {
    void sale.body?.cancel().catch(() => {});
    throw waitingRoomUnavailable();
  }
  const parsed = saleConfigSchema.safeParse(await readSaleBody(sale, signal));
  if (!parsed.success || parsed.data.eventId.toLowerCase() !== eventId) throw waitingRoomUnavailable();
  if (parsed.data.bookingMode !== "QUEUED") {
    throw new GatewayError(409, "WAITING_ROOM_NOT_OPEN", "This event does not use a waiting room");
  }
  const saleGeneration = parsed.data.saleGeneration.toLowerCase();
  const identity = { eventId, saleGeneration, userId };
  const room = settings.WAITING_ROOM.getByName(waitingRoomName(eventId, saleGeneration));
  if (!join) {
    const existing = await room.getEntry(identity);
    if (!existing) throw new GatewayError(404, "NOT_FOUND", "No entry for this waiting room");
    return waitingEntryResponse(existing, identity, 200, headers);
  }

  const input = { ...identity, quantity: join.quantity, idempotencyKey: join.idempotencyKey.toLowerCase() };
  const previous = await room.findJoin(input);
  if (previous.kind !== "missing") return joinResponse(previous, identity, headers);

  if (!saleAcceptsJoins(parsed.data, Date.now())) {
    throw new GatewayError(409, "WAITING_ROOM_NOT_OPEN", "Waiting room is not accepting joins");
  }
  if (join.quantity > parsed.data.maxTicketsPerUser) {
    throw new GatewayError(409, "USER_TICKET_LIMIT_EXCEEDED", "Quantity exceeds this sale's limit");
  }

  if (settings.TURNSTILE_ENABLED === "true") {
    const secret = settings.TURNSTILE_SECRET;
    const hostname = settings.TURNSTILE_HOSTNAME;
    const action = settings.TURNSTILE_ACTION;
    if (!secret || !hostname || !action) throw waitingRoomUnavailable();
    const token = join.turnstileToken;
    if (!token) throw new GatewayError(400, "TURNSTILE_VERIFICATION_FAILED", "Complete the challenge");
    const result = await verifyChallenge(
      token,
      { secret, hostname, action },
      { requestId: await challengeId(input, token) },
    );
    if (result === "unavailable") throw waitingRoomUnavailable();
    if (result === "invalid") {
      throw new GatewayError(400, "TURNSTILE_VERIFICATION_FAILED", "Challenge verification failed");
    }
  } else if (
    !local ||
    settings.TURNSTILE_ENABLED !== "false" ||
    !isLoopback(new URL(request.url)) ||
    !isLoopback(destination) ||
    !isLoopback(new URL(settings.FRONTEND_ORIGIN))
  ) {
    throw waitingRoomUnavailable();
  }

  return joinResponse(await room.join(input, { ...parsed.data, eventId, saleGeneration }), identity, headers);
}

export function createGateway({
  forward,
  verify,
  timeoutMs = upstreamTimeoutMs,
  verifyChallenge = verifyTurnstile,
}: GatewayDeps) {
  return async (request: Request, settings: GatewayEnv): Promise<Response> => {
    const incomingId = request.headers.get("x-request-id");
    const requestId =
      incomingId && /^[A-Za-z0-9-]{1,128}$/.test(incomingId) ? incomingId : crypto.randomUUID();
    const origin = request.headers.get("origin");
    const preflight = request.method === "OPTIONS";
    const headers = new Headers({
      "x-request-id": requestId,
      "cache-control": "no-store",
      vary: preflight ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers" : "Origin",
    });
    if (origin === settings.FRONTEND_ORIGIN) {
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-expose-headers", corsResponseHeaders.join(", "));
    }
    try {
      const internalUrl = new URL(request.url);
      if (internalUrl.pathname === "/internal/queue/results") {
        if (
          settings.HIGH_DEMAND_BOOKING_ENABLED !== "true" ||
          !settings.INTERNAL_RESULT_KEYS ||
          !settings.WAITING_ROOM
        )
          throw new GatewayError(404, "NOT_FOUND", "Not found");
        if (request.method !== "POST" || internalUrl.search || request.headers.has("origin"))
          throw new GatewayError(401, "UNAUTHORIZED", "Access denied");
        const parts = settings.INTERNAL_RESULT_KEYS.split(",");
        const keys = parts.map((part) => {
          const m = /^([a-z0-9][a-z0-9_-]{0,63}):([0-9a-f]{64,128})$/.exec(part);
          if (!m || m[2]!.length % 2) throw new Error("Invalid result key configuration");
          return {
            id: m[1]!,
            secret: Uint8Array.from(m[2]!.match(/../g)!, (value) => Number.parseInt(value, 16)),
          };
        });
        const body = await readBoundedBody(request, timeoutMs);
        if (!body) throw new GatewayError(401, "UNAUTHORIZED", "Access denied");
        const verified = await verifyInternalRequest(
          { sender: "api", recipient: "edge", method: "POST", path: "/internal/queue/results", body },
          {
            keyId: request.headers.get("x-gather-key-id") ?? "",
            timestamp: request.headers.get("x-gather-timestamp") ?? "",
            nonce: request.headers.get("x-gather-nonce") ?? "",
            signature: request.headers.get("x-gather-signature") ?? "",
          },
          { keys, now: Math.floor(Date.now() / 1000) },
        );
        if (!verified) throw new GatewayError(401, "UNAUTHORIZED", "Access denied");
        let raw: unknown;
        try {
          raw = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body));
        } catch {
          throw new GatewayError(400, "VALIDATION_ERROR", "Invalid JSON");
        }
        const result = queueResultNotificationSchema.safeParse(raw);
        if (
          !result.success ||
          (result.data.type !== "BOOKING_CONFIRMED" &&
            result.data.type !== "BOOKING_REJECTED" &&
            result.data.type !== "INVENTORY_CHANGED")
        )
          throw new GatewayError(400, "VALIDATION_ERROR", "Invalid result");
        const room = settings.WAITING_ROOM.getByName(
          waitingRoomName(result.data.eventId, result.data.saleGeneration),
        );
        if (!room.receiveResult) throw waitingRoomUnavailable();
        const receipt = await room.receiveResult(result.data, verified.nonce, verified.timestamp);
        if (receipt.kind === "replay") throw new GatewayError(401, "UNAUTHORIZED", "Access denied");
        if (receipt.kind !== "applied" && receipt.kind !== "duplicate")
          throw new GatewayError(409, "ADMISSION_CONFLICT", "Result conflicts with waiting entry");
        return Response.json({ id: result.data.id }, { status: 200, headers });
      }
      const local = settings.LOCAL_DEVELOPMENT === "true";
      parseConfiguredOrigin(settings.FRONTEND_ORIGIN, local);
      if (origin && origin !== settings.FRONTEND_ORIGIN) {
        throw new GatewayError(403, "FORBIDDEN", "Origin not allowed");
      }
      const url = new URL(request.url);
      const match = findRoute(url.pathname);
      if (!match) throw new GatewayError(404, "NOT_FOUND", "Route not found");
      const method = preflight ? request.headers.get("access-control-request-method") : request.method;
      if (!method || !isAllowed(match.route, method)) {
        const allowed = Object.keys(match.route.methods);
        if (allowed.includes("GET")) allowed.push("HEAD");
        headers.set("allow", [...allowed, "OPTIONS"].join(", "));
        throw new GatewayError(405, "METHOD_NOT_ALLOWED", "Method not allowed for this route");
      }
      if (preflight) {
        if (
          !origin ||
          request.headers
            .get("access-control-request-headers")
            ?.split(",")
            .some((header) => !requestHeaders.includes(header.trim().toLowerCase()))
        ) {
          throw new GatewayError(403, "FORBIDDEN", "CORS preflight not allowed");
        }
        headers.set("access-control-allow-methods", method);
        headers.set("access-control-allow-headers", requestHeaders.join(", "));
        return new Response(null, { status: 204, headers });
      }
      const principal = match.route.public
        ? null
        : await verify(request.headers.get("authorization"), settings);
      if (!match.route.public && !principal) {
        throw new GatewayError(401, "UNAUTHORIZED", "Authentication required or token invalid");
      }
      if (match.id !== undefined && !uuidSchema.safeParse(match.id).success) {
        throw new GatewayError(400, "VALIDATION_ERROR", "Invalid identifier: expected a UUID");
      }
      const rateLimitScope = match.route.rateLimits?.[method === "HEAD" ? "GET" : method];
      if (rateLimitScope) {
        const result = await checkRateLimit(settings, rateLimitScope, request.headers, principal?.sub);
        if (result === "limited") {
          headers.set("retry-after", String(rateLimitWindowSeconds));
          throw new GatewayError(429, "RATE_LIMITED", "Too many requests");
        }
        if (result === "unavailable") {
          headers.set("retry-after", "2");
          throw new GatewayError(
            503,
            "TEMPORARILY_UNAVAILABLE",
            "Traffic protection is temporarily unavailable",
          );
        }
      }
      if (match.route.waitingRoom) {
        if (!match.id || !principal) throw waitingRoomUnavailable();
        return await waitingRoomResponse(
          request,
          settings,
          forward,
          verifyChallenge,
          timeoutMs,
          match.id.toLowerCase(),
          principal.sub.toLowerCase(),
          requestId,
          headers,
        );
      }
      const schema = match.route.methods[method] ?? null;
      const { body } = await validateBody(request, schema, timeoutMs);

      if (match.route.transition) {
        if (
          !match.id ||
          !principal ||
          !body ||
          !settings.WAITING_ROOM ||
          settings.HIGH_DEMAND_BOOKING_ENABLED !== "true" ||
          !settings.INTERNAL_ADMISSION_KEYS
        ) {
          throw waitingRoomUnavailable();
        }
        let transitionValue: unknown;
        try {
          transitionValue = JSON.parse(
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body),
          );
        } catch {
          throw new GatewayError(400, "VALIDATION_ERROR", "Invalid transition JSON");
        }
        const parsedTransition = saleTransitionRequestSchema.safeParse(transitionValue);
        if (!parsedTransition.success) throw new GatewayError(400, "VALIDATION_ERROR", "Invalid transition");
        const parsedKey = settings.INTERNAL_ADMISSION_KEYS.split(",").map(parseInternalKey);
        if (parsedKey.some((key) => key === null) || parsedKey.length === 0) throw waitingRoomUnavailable();
        const transitionInput = parsedTransition.data;
        const room = settings.WAITING_ROOM.getByName(
          waitingRoomName(match.id.toLowerCase(), transitionInput.saleGeneration.toLowerCase()),
        );
        if (!room.fenceForTransition || !room.beginTransitionDrain) throw waitingRoomUnavailable();
        // Wrap RPC calls instead of extracting stub methods, so the stub stays
        // the receiver when the pump invokes them through a plain object.
        const pumpRoom =
          room.prepareAdmission && room.acknowledgeAdmission
            ? {
                prepareAdmission: (sale: SaleConfig, readiness: AdmissionReadiness) =>
                  room.prepareAdmission!(sale, readiness),
                acknowledgeAdmission: (ack: AdmissionAcknowledgment) => room.acknowledgeAdmission!(ack),
              }
            : undefined;
        const transition = await coordinateSaleTransition({
          input: {
            eventId: match.id.toLowerCase(),
            saleGeneration: transitionInput.saleGeneration.toLowerCase(),
            transitionId: transitionInput.transitionId.toLowerCase(),
            nextSale: transitionInput.nextSale,
          },
          authorization: request.headers.get("authorization")!,
          origin: settings.BACKEND_ORIGIN,
          local,
          key: parsedKey[0]!,
          room,
          pump: pumpRoom
            ? () =>
                pumpAdmissions({
                  fetchAuthority: () =>
                    fetchSaleAuthority({
                      eventId: match.id!.toLowerCase(),
                      saleGeneration: transitionInput.saleGeneration.toLowerCase(),
                      origin: settings.BACKEND_ORIGIN,
                      key: parsedKey[0]!,
                      forward,
                      timeoutMs,
                      local,
                    }),
                  deliver: ({ sale, readiness }) =>
                    deliverNextAdmission({
                      room: pumpRoom,
                      sale,
                      readiness,
                      origin: settings.BACKEND_ORIGIN,
                      key: parsedKey[0]!,
                      forward,
                      timeoutMs,
                      local,
                    }),
                })
            : undefined,
          forward,
          timeoutMs,
        });
        const transitionBody =
          transition.status >= 400 &&
          transition.body !== null &&
          typeof transition.body === "object" &&
          typeof (transition.body as { error?: unknown }).error === "string"
            ? {
                error: {
                  code: (transition.body as { error: string }).error,
                  message:
                    "The sale transition could not be completed yet. Retry the same transition once draining finishes.",
                  requestId,
                },
              }
            : transition.body;
        return Response.json(transitionBody, { status: transition.status, headers });
      }

      const destination = parseConfiguredOrigin(settings.BACKEND_ORIGIN, local);
      destination.pathname = url.pathname;
      destination.search = url.search;
      const upstreamHeaders = copyHeaders(request.headers, requestHeaders);
      upstreamHeaders.set("x-request-id", requestId);
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal]);
      const upstream = new Request(destination, {
        method,
        body,
        headers: upstreamHeaders,
        redirect: "manual",
        signal,
      });
      let response: Response;
      try {
        response = await forwardWithAbort(forward, upstream, signal);
      } catch {
        headers.set("retry-after", "2");
        throw new GatewayError(503, "TEMPORARILY_UNAVAILABLE", "Could not reach Gather");
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new GatewayError(502, "UPSTREAM_ERROR", "Unexpected backend redirect");
      }
      return new Response(response.body, {
        status: response.status,
        headers: copyHeaders(response.headers, responseHeaders, headers),
      });
    } catch (error) {
      const fail =
        error instanceof GatewayError
          ? error
          : new GatewayError(503, "TEMPORARILY_UNAVAILABLE", "Gateway unavailable");
      return Response.json(
        {
          error: {
            code: fail.code,
            message: fail.message,
            requestId,
            ...(fail.details ? { details: fail.details } : {}),
          },
        },
        { status: fail.status, headers },
      );
    }
  };
}

import {
  addSeatsSchema,
  bookTicketsSchema,
  createEventSchema,
  loginSchema,
  registerSchema,
  updateEventSchema,
  uuidSchema,
  waitingRoomJoinSchema,
} from "@gather/contracts";
import type { verifyAccessToken } from "./security/auth.js";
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
}

interface GatewayDeps {
  forward: (request: Request) => Promise<Response>;
  verify: typeof verifyAccessToken;
  timeoutMs?: number;
}

type BodySchema =
  | typeof addSeatsSchema
  | typeof bookTicketsSchema
  | typeof createEventSchema
  | typeof loginSchema
  | typeof registerSchema
  | typeof updateEventSchema
  | typeof waitingRoomJoinSchema;

interface Route {
  pattern: RegExp;
  methods: Partial<Record<string, BodySchema | null>>;
  public?: boolean;
  waitingRoom?: boolean;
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

function parseConfiguredOrigin(raw: string, local: boolean): URL {
  const url = new URL(raw);
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && loopback && url.protocol === "http:")) ||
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

async function readBoundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length")) > bodyLimit) {
    throw new GatewayError(413, "PAYLOAD_TOO_LARGE", "JSON body exceeds 32 KiB");
  }
  if (!request.body) return null;
  const encoding = request.headers.get("content-encoding");
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const isJson = contentType === "application/json" && (!encoding || encoding === "identity");

  const reader = request.body.getReader();
  const buffer = new Uint8Array(bodyLimit);
  let bytesRead = 0;
  try {
    while (true) {
      const chunk = await reader.read();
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

async function validateBody(
  request: Request,
  schema: BodySchema | null,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const body = await readBoundedBody(request);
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
  return body;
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

export function createGateway({ forward, verify, timeoutMs = upstreamTimeoutMs }: GatewayDeps) {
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
      const schema = match.route.methods[method] ?? null;
      const body = await validateBody(request, schema);
      if (match.route.waitingRoom) {
        throw new GatewayError(503, "TEMPORARILY_UNAVAILABLE", "Waiting room is not enabled");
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

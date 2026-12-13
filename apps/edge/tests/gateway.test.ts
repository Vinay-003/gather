import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { signInternalRequest } from "@gather/contracts";
import worker from "../src/index.js";
import * as gateway from "../src/index.js";

const origin = "https://frontend.example.com";
const backend = "https://backend.example.com";
const eventId = "00000000-0000-4000-8000-000000000001";
const settings = {
  BACKEND_ORIGIN: backend,
  FRONTEND_ORIGIN: origin,
  JWT_SECRET: "gather-local-test-only-32-character-secret",
  JWT_ISSUER: "gather",
  JWT_AUDIENCE: "gather-web",
};
const authorization = "Bearer test";

function request(path: string, init: RequestInit = {}) {
  return new Request(`https://gateway.example.com${path}`, init);
}

function harness(timeoutMs = 12_000) {
  const forward = vi.fn(async (req: Request) => {
    return Response.json({ observed: new URL(req.url).pathname }, { headers: { "retry-after": "2" } });
  });
  const verify = vi.fn(async (header: string | null) => (header === authorization ? { sub: eventId } : null));
  return { forward, verify, handle: gateway.createGateway({ forward, verify, timeoutMs }) };
}

describe("gateway", () => {
  it("accepts a signed inventory change and forwards it to the waiting room", async () => {
    const { handle } = harness();
    const key = { id: "api1", secret: new Uint8Array(32).fill(7) };
    const payload = {
      id: crypto.randomUUID(),
      type: "INVENTORY_CHANGED",
      eventId,
      saleGeneration: crypto.randomUUID(),
      version: 1,
      availableSeats: 5,
    };
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const fields = await signInternalRequest(
      { sender: "api", recipient: "edge", method: "POST", path: "/internal/queue/results", body },
      key,
      { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
    );
    const receiveResult = vi.fn(async () => ({ kind: "applied" }));
    const response = await handle(
      request("/internal/queue/results", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-gather-key-id": fields.keyId,
          "x-gather-timestamp": fields.timestamp,
          "x-gather-nonce": fields.nonce,
          "x-gather-signature": fields.signature,
        },
      }),
      {
        ...settings,
        HIGH_DEMAND_BOOKING_ENABLED: "true",
        INTERNAL_RESULT_KEYS: `api1:${"07".repeat(32)}`,
        WAITING_ROOM: { getByName: () => ({ receiveResult }) },
      } as never,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: payload.id });
    expect(receiveResult).toHaveBeenCalledOnce();
  });
  it("accepts only authenticated internal booking results and returns the receipt id", async () => {
    const { handle } = harness();
    const key = { id: "api1", secret: new Uint8Array(32).fill(7) };
    const payload = {
      id: crypto.randomUUID(),
      type: "BOOKING_CONFIRMED",
      eventId,
      saleGeneration: crypto.randomUUID(),
      entryId: crypto.randomUUID(),
      admissionId: crypto.randomUUID(),
      bookingRequestId: crypto.randomUUID(),
      bookingId: crypto.randomUUID(),
    };
    const body = new TextEncoder().encode(JSON.stringify(payload));
    const fields = await signInternalRequest(
      { sender: "api", recipient: "edge", method: "POST", path: "/internal/queue/results", body },
      key,
      { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
    );
    const receiveResult = vi.fn(async () => ({ kind: "applied" }));
    const env = {
      ...settings,
      HIGH_DEMAND_BOOKING_ENABLED: "true",
      INTERNAL_RESULT_KEYS: `api1:${"07".repeat(32)}`,
      WAITING_ROOM: { getByName: () => ({ receiveResult }) },
    };
    const headers = {
      "content-type": "application/json",
      "x-gather-key-id": fields.keyId,
      "x-gather-timestamp": fields.timestamp,
      "x-gather-nonce": fields.nonce,
      "x-gather-signature": fields.signature,
    };
    const response = await handle(
      request("/internal/queue/results", { method: "POST", headers, body }),
      env as never,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: payload.id });
    expect(receiveResult).toHaveBeenCalledOnce();
    const tampered = await handle(
      request("/internal/queue/results", { method: "POST", headers, body: "{}" }),
      env as never,
    );
    expect(tampered.status).toBe(401);
  });
  it("bounds stalled incoming and upstream sale bodies", async () => {
    const stalled = () => new ReadableStream<Uint8Array>({ start() {} });
    const { handle } = harness(20);
    const incoming = handle(
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: stalled(),
      }),
      settings,
    );
    expect(
      await Promise.race([
        incoming.then((r) => r.status),
        new Promise((resolve) => setTimeout(() => resolve("hung"), 250)),
      ]),
    ).toBe(503);
    const forward = vi.fn(
      async () => new Response(stalled(), { headers: { "content-type": "application/json" } }),
    );
    const verify = vi.fn(async () => ({ sub: eventId }));
    const waiting = gateway.createGateway({ forward, verify, timeoutMs: 20 })(
      request(`/api/events/${eventId}/waiting-room/me`, { headers: { authorization } }),
      {
        ...settings,
        HIGH_DEMAND_BOOKING_ENABLED: "true",
        WAITING_ROOM: {
          getByName: () => ({
            getEntry: async () => null,
            findJoin: async () => ({ kind: "missing" as const }),
            join: async () => ({ kind: "sale_unavailable" as const }),
          }),
        },
      },
    );
    expect(
      await Promise.race([
        waiting.then((r) => r.status),
        new Promise((resolve) => setTimeout(() => resolve("hung"), 250)),
      ]),
    ).toBe(503);
  });
  it("allows Turnstile bypass only if all three origins are loopback", async () => {
    const saleGeneration = "00000000-0000-4000-8000-000000000002";
    const sale = {
      eventId,
      saleGeneration,
      bookingMode: "QUEUED",
      saleStatus: "SALE_OPEN",
      queuePolicy: "FIFO",
      waitingRoomOpensAt: null,
      saleOpensAt: "2020-01-01T00:00:00Z",
      saleClosesAt: "2099-01-01T00:00:00Z",
      maxTicketsPerUser: 4,
      admissionBatchSize: 5,
    };
    const forward = vi.fn(async () => Response.json(sale));
    const verify = vi.fn(async () => ({ sub: eventId }));
    const verifyChallenge = vi.fn(async () => "verified" as const);
    const join = vi.fn(async () => ({
      kind: "entry" as const,
      created: true,
      entry: {
        eventId,
        saleGeneration,
        entryId: eventId,
        requestedQuantity: 1,
        status: "WAITING",
        position: 1,
        bookingRequestId: null,
        bookingId: null,
        failureCode: null,
        pollAfterMs: 30_000,
      },
    }));
    const handle = gateway.createGateway({ forward, verify, verifyChallenge });
    const config = {
      ...settings,
      LOCAL_DEVELOPMENT: "true",
      HIGH_DEMAND_BOOKING_ENABLED: "true",
      TURNSTILE_ENABLED: "false",
      FRONTEND_ORIGIN: "http://localhost:5173",
      BACKEND_ORIGIN: "http://127.0.0.1:4000",
      WAITING_ROOM: {
        getByName: () => ({
          findJoin: async () => ({ kind: "missing" as const }),
          join,
          getEntry: async () => null,
        }),
      },
    };
    const post = (gatewayOrigin: string, overrides: Partial<typeof config> = {}) =>
      handle(
        new Request(`${gatewayOrigin}/api/events/${eventId}/waiting-room/join`, {
          method: "POST",
          headers: {
            authorization,
            "content-type": "application/json",
            host: "localhost:8787",
            "x-forwarded-host": "localhost:8787",
          },
          body: JSON.stringify({ quantity: 1, idempotencyKey: eventId }),
        }),
        { ...config, ...overrides },
      );

    expect((await post("https://gateway.example.com")).status).toBe(503);
    expect((await post("http://127.0.0.1:8787", { BACKEND_ORIGIN: backend })).status).toBe(503);
    expect((await post("http://127.0.0.1:8787", { FRONTEND_ORIGIN: origin })).status).toBe(503);
    expect((await post("http://localhost.example.com:8787")).status).toBe(503);
    expect(join).not.toHaveBeenCalled();
    expect((await post("http://127.0.0.1:8787")).status).toBe(202);
    expect(
      (
        await post("http://[::1]:8787", {
          BACKEND_ORIGIN: "http://[::1]:4000",
          FRONTEND_ORIGIN: "http://[::1]:5173",
        })
      ).status,
    ).toBe(202);
    expect(join).toHaveBeenCalledTimes(2);
    expect(verifyChallenge).not.toHaveBeenCalled();
  });

  it("uses the authoritative sale and verified principal for a new join, then recovers without another challenge", async () => {
    const saleGeneration = "00000000-0000-4000-8000-000000000002";
    const entry = {
      entryId: "00000000-0000-4000-8000-000000000003",
      eventId,
      saleGeneration,
      requestedQuantity: 2,
      status: "WAITING",
      position: 1,
      bookingRequestId: null,
      bookingId: null,
      failureCode: null,
      pollAfterMs: 30_000,
    };
    const sale = {
      eventId,
      saleGeneration,
      bookingMode: "QUEUED",
      saleStatus: "SALE_OPEN",
      queuePolicy: "FIFO",
      waitingRoomOpensAt: null,
      saleOpensAt: "2020-01-01T00:00:00Z",
      saleClosesAt: "2099-01-01T00:00:00Z",
      maxTicketsPerUser: 4,
      admissionBatchSize: 5,
    };
    const forward = vi.fn(async (_request: Request) => Response.json(sale));
    const verify = vi.fn(async () => ({ sub: eventId }));
    const verifyChallenge = vi.fn(async (): Promise<"verified" | "invalid" | "unavailable"> => "verified");
    const join = vi.fn(async () => ({ kind: "entry" as const, entry, created: true }));
    const findJoin = vi
      .fn<() => Promise<{ kind: "missing" } | { kind: "entry"; entry: typeof entry; created: boolean }>>()
      .mockResolvedValue({ kind: "missing" })
      .mockResolvedValueOnce({ kind: "missing" })
      .mockResolvedValueOnce({ kind: "entry", entry, created: false });
    const getEntry = vi.fn(async () => entry);
    const getByName = vi.fn(() => ({ findJoin, join, getEntry }));
    const config = {
      ...settings,
      HIGH_DEMAND_BOOKING_ENABLED: "true",
      TURNSTILE_ENABLED: "true",
      TURNSTILE_SECRET: "local-test-placeholder",
      TURNSTILE_HOSTNAME: "frontend.example.com",
      TURNSTILE_ACTION: "waiting-room-join",
      WAITING_ROOM: { getByName },
    };
    const handle = gateway.createGateway({ forward, verify, verifyChallenge });
    const post = (body: object) =>
      handle(
        request(`/api/events/${eventId}/waiting-room/join`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        config,
      );
    const input = { quantity: 2, idempotencyKey: eventId };
    expect((await post({ ...input, turnstileToken: "test-token" })).status).toBe(202);
    expect((await post(input)).status).toBe(200);
    expect(getByName).toHaveBeenCalledWith(`${eventId}:${saleGeneration}`);
    expect(forward.mock.calls[0]?.[0].url).toBe(`${backend}/api/events/${eventId}/sale`);
    expect(forward.mock.calls[0]?.[0].headers.get("authorization")).toBe(authorization);
    expect(join).toHaveBeenCalledOnce();
    expect(join).toHaveBeenCalledWith({ eventId, saleGeneration, userId: eventId, ...input }, sale);
    const status = await handle(
      request(`/api/events/${eventId}/waiting-room/me`, {
        headers: { authorization },
      }),
      config,
    );
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual(entry);
    expect(verifyChallenge).toHaveBeenCalledOnce();

    expect((await post(input)).status).toBe(400);
    expect(verifyChallenge).toHaveBeenCalledOnce();
    verifyChallenge.mockResolvedValueOnce("invalid").mockResolvedValueOnce("unavailable");
    const invalid = await post({ ...input, turnstileToken: "replayed-test-token" });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: { code: "TURNSTILE_VERIFICATION_FAILED" } });
    const unavailable = await post({ ...input, turnstileToken: "replayed-test-token" });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: { code: "TEMPORARILY_UNAVAILABLE" } });
    expect(verifyChallenge.mock.calls[1]).toEqual(verifyChallenge.mock.calls[2]);
    expect(join).toHaveBeenCalledOnce();

    // An existing prequeue start does not make a not-yet-open sale eligible for joins.
    forward.mockResolvedValueOnce(
      Response.json({ ...sale, waitingRoomOpensAt: sale.saleOpensAt, saleOpensAt: "2098-01-01T00:00:00Z" }),
    );
    expect((await post({ ...input, turnstileToken: "fresh-token" })).status).toBe(409);
    // A stale waiting-room status also cannot admit a new user once the prequeue window has ended.
    forward.mockResolvedValueOnce(
      Response.json({ ...sale, waitingRoomOpensAt: sale.saleOpensAt, saleStatus: "WAITING_ROOM_OPEN" }),
    );
    expect((await post({ ...input, turnstileToken: "fresh-token" })).status).toBe(409);
    expect(verifyChallenge).toHaveBeenCalledTimes(3);
    expect(join).toHaveBeenCalledOnce();
  });

  it("does not call the waiting room or challenge verifier when the origin cannot confirm a sale", async () => {
    const verify = vi.fn(async () => ({ sub: eventId }));
    const verifyChallenge = vi.fn(async () => "verified" as const);
    const getByName = vi.fn();
    const forward = vi.fn(async () => Response.json({ error: "Busy" }, { status: 503 }));
    const handle = gateway.createGateway({ forward, verify, verifyChallenge });
    const config = {
      ...settings,
      HIGH_DEMAND_BOOKING_ENABLED: "true",
      TURNSTILE_ENABLED: "true",
      WAITING_ROOM: { getByName },
    };
    const response = await handle(
      request(`/api/events/${eventId}/waiting-room/join`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ quantity: 1, idempotencyKey: eventId, turnstileToken: "test-token" }),
      }),
      config,
    );
    expect(response.status).toBe(503);
    expect(forward).toHaveBeenCalledOnce();
    expect(getByName).not.toHaveBeenCalled();
    expect(verifyChallenge).not.toHaveBeenCalled();
  });

  it("uses a bounded auth key based on the edge IP and keeps login and registration distinct", async () => {
    const { forward, handle } = harness();
    const limit = vi.fn(async () => ({ success: true }));
    const config = { ...settings, RATE_LIMIT_ENABLED: "true", AUTH_RATE_LIMIT: { limit } };
    const headers = {
      "content-type": "application/json",
      "cf-connecting-ip": "2001:0DB8:0000:0000:0000:0000:0000:0011",
      "x-forwarded-for": "192.0.2.99",
    };
    const body = { email: "user@example.com", password: "password-12345" };
    const login = request("/api/auth/login?untrusted=key", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const register = request("/api/auth/register", {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, displayName: "Test User" }),
    });
    expect((await handle(login, config)).status).toBe(200);
    expect((await handle(register, config)).status).toBe(200);
    expect(limit.mock.calls).toEqual([
      [{ key: "login:ip:2001:db8::11" }],
      [{ key: "register:ip:2001:db8::11" }],
    ]);
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it("limits authenticated bookings by verified subject and trusted IP with retry instructions", async () => {
    const { forward, handle } = harness();
    const userLimit = vi.fn(async () => ({ success: true }));
    const ipLimit = vi.fn(async () => ({ success: false }));
    const config = {
      ...settings,
      RATE_LIMIT_ENABLED: "true",
      BOOKING_RATE_LIMIT: { limit: userLimit },
      AUTHENTICATED_IP_RATE_LIMIT: { limit: ipLimit },
    };
    const target = "00000000-0000-4000-8000-000000000002";
    const reply = await handle(
      request(`/api/events/${target}/book?ignored=1`, {
        method: "POST",
        headers: {
          origin,
          authorization,
          "content-type": "application/json",
          "cf-connecting-ip": "192.0.2.11",
        },
        body: '{"tickets":1}',
      }),
      config,
    );
    expect(reply.status).toBe(429);
    expect(reply.headers.get("retry-after")).toBe("60");
    expect(reply.headers.get("access-control-expose-headers")).toContain("retry-after");
    expect(await reply.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
    expect(userLimit).toHaveBeenCalledWith({ key: `book:user:${eventId}` });
    expect(ipLimit).toHaveBeenCalledWith({ key: "book:ip:192.0.2.11" });
    expect(forward).not.toHaveBeenCalled();
  });

  it("fails closed for missing or unavailable limiters, and bypasses bindings when disabled", async () => {
    const { forward, handle } = harness();
    const limit = vi.fn(async () => {
      throw new Error("binding offline");
    });
    const login = () =>
      request("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": "malformed,192.0.2.27" },
        body: '{"email":"user@example.com","password":"password-12345"}',
      });
    const config = { ...settings, AUTH_RATE_LIMIT: { limit } };
    const missing = await handle(login(), { ...settings, RATE_LIMIT_ENABLED: "true" });
    expect(missing.status).toBe(503);
    const broken = await handle(login(), { ...config, RATE_LIMIT_ENABLED: "true" });
    expect(broken.status).toBe(503);
    expect(broken.headers.get("retry-after")).toBe("2");
    expect(limit).toHaveBeenCalledOnce();
    expect(limit).toHaveBeenCalledWith({ key: "login:ip:unknown" });
    expect(forward).not.toHaveBeenCalled();
    expect((await handle(login(), { ...config, RATE_LIMIT_ENABLED: "false" })).status).toBe(200);
    expect(limit).toHaveBeenCalledOnce();
  });

  it("forwards a cancellation with an empty request stream and no content type", async () => {
    const { forward, handle } = harness();
    const empty = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
    const path = `/api/bookings/${eventId}/cancel`;
    const reply = await handle(
      request(path, { method: "POST", headers: { authorization }, body: empty }),
      settings,
    );
    expect(reply.status).toBe(200);
    expect(forward.mock.calls[0]?.[0].headers.get("content-type")).toBeNull();
    expect(await forward.mock.calls[0]?.[0].text()).toBe("");
  });

  it("verifies a signed token on the default Worker and does not forward forged tokens", async () => {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ alg: "HS256", typ: "JWT" });
    const claims = encode({
      sub: eventId,
      iss: settings.JWT_ISSUER,
      aud: settings.JWT_AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const message = `${header}.${claims}`;
    const sign = (key: string) => createHmac("sha256", key).update(message).digest("base64url");
    const forward = vi.fn(async () => Response.json({ items: [] }));
    vi.stubGlobal("fetch", forward);
    try {
      const fetchEvents = (key: string) =>
        worker.fetch(
          request("/api/events", {
            headers: { authorization: `Bearer ${message}.${sign(key)}` },
          }),
          settings,
        );
      const valid = await fetchEvents(settings.JWT_SECRET);
      expect(valid.status).toBe(200);
      expect(await valid.json()).toEqual({ items: [] });
      expect((await fetchEvents("someone-else-signed-this-token")).status).toBe(401);
      expect(forward).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("proxies only the fixed upstream and preserves status, body, idempotency and correlation", async () => {
    const { forward, handle } = harness();
    forward.mockResolvedValueOnce(
      Response.json(
        { error: { code: "DB_UNAVAILABLE", message: "Busy", requestId: "g-42" } },
        {
          status: 503,
          headers: { "retry-after": "2", "access-control-allow-origin": "*" },
        },
      ),
    );
    const headers = {
      authorization,
      origin,
      "content-type": "application/json",
      "idempotency-key": eventId,
      "x-request-id": "g-42",
      "x-forwarded-for": "untrusted",
      "x-internal-signature": "untrusted",
    };
    const res = await handle(
      request(`/api/events/${eventId}/book?note=ok`, {
        method: "POST",
        headers,
        body: '{"tickets":2}',
      }),
      settings,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "DB_UNAVAILABLE" } });
    expect(res.headers.get("retry-after")).toBe("2");
    expect(res.headers.get("x-request-id")).toBe("g-42");
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    const forwarded = forward.mock.calls[0]?.[0];
    expect(forwarded?.url).toBe(`${backend}/api/events/${eventId}/book?note=ok`);
    expect(forwarded?.headers.get("idempotency-key")).toBe(eventId);
    expect(forwarded?.headers.get("authorization")).toBe(authorization);
    expect(forwarded?.headers.get("x-forwarded-for")).toBeNull();
    expect(forwarded?.headers.get("x-internal-signature")).toBeNull();
    expect(await forwarded?.text()).toBe('{"tickets":2}');
  });

  it("handles exact-origin route-aware preflights without calling the origin", async () => {
    const { forward, handle } = harness();
    const headers = {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type,idempotency-key",
    };
    const path = `/api/events/${eventId}/book`;
    const ok = await handle(request(path, { method: "OPTIONS", headers }), settings);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(origin);
    expect(ok.headers.get("vary")).toContain("Origin");
    const denied = await handle(
      request(path, { method: "OPTIONS", headers: { ...headers, origin: "https://other.example.com" } }),
      settings,
    );
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    expect(
      (
        await handle(
          request(path, {
            method: "OPTIONS",
            headers: { ...headers, "access-control-request-headers": "x-internal-signature" },
          }),
          settings,
        )
      ).status,
    ).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  });

  it("routes auth before verification while protecting existing read paths and isolating new routes", async () => {
    const { forward, verify, handle } = harness();
    expect(
      (
        await handle(
          request("/api/auth/login", {
            method: "POST",
            body: '{"email":"user@example.com","password":"secret"}',
            headers: { "content-type": "application/json" },
          }),
          settings,
        )
      ).status,
    ).toBe(200);
    expect(verify).not.toHaveBeenCalled();
    expect((await handle(request("/api/events/search"), settings)).status).toBe(401);
    expect(
      (await handle(request("/api/events/search", { headers: { authorization } }), settings)).status,
    ).toBe(200);
    expect(
      (await handle(request("/internal/booking-requests/admit", { method: "POST" }), settings)).status,
    ).toBe(404);
    expect(
      (
        await handle(
          request(`/api/events/${eventId}/waiting-room/me`, { headers: { authorization } }),
          settings,
        )
      ).status,
    ).toBe(503);
    expect(
      (await handle(request("/api/events/invalid", { headers: { authorization } }), settings)).status,
    ).toBe(400);
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it("rejects non-JSON and bounds actual bodies even without Content-Length", async () => {
    const { forward, handle } = harness();
    const validPath = "/api/auth/login";
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(32 * 1024));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    expect((await handle(request(validPath, { method: "POST", body: "plain" }), settings)).status).toBe(415);
    expect(
      (
        await handle(
          request(validPath, {
            method: "POST",
            body: oversized,
            headers: { "content-type": "application/json" },
          }),
          settings,
        )
      ).status,
    ).toBe(413);
    expect(forward).not.toHaveBeenCalled();
  });

  it("does not follow upstream redirects or retry writes after a timeout", async () => {
    const { forward, handle } = harness(30);
    const create = request("/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"email":"user@example.com","displayName":"Test User","password":"password-12345"}',
    });
    forward.mockResolvedValueOnce(Response.redirect("https://other.example.com", 307));
    expect((await handle(create.clone(), settings)).status).toBe(502);
    const attempt = forward.mock.calls[0]?.[0];
    expect(attempt?.redirect).toBe("manual");
    forward.mockImplementationOnce(() => new Promise<Response>(() => {}));
    const timeout = await handle(create, settings);
    expect(timeout.status).toBe(503);
    expect(timeout.headers.get("retry-after")).toBe("2");
    expect(forward).toHaveBeenCalledTimes(2);
  });
});

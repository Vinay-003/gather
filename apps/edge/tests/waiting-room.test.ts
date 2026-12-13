import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  admissionRequestSchema,
  signInternalRequest,
  type SaleConfig,
  waitingRoomStatusSchema,
} from "@gather/contracts";
import { createGateway } from "../src/gateway.js";
import { describe, expect, it } from "vitest";
import { type WaitingRoom, waitingRoomName } from "../src/durable-objects/waiting-room.js";

const bindings = env as unknown as { WAITING_ROOM: DurableObjectNamespace<WaitingRoom> };

function setup(eventId = crypto.randomUUID(), saleGeneration = crypto.randomUUID()) {
  const now = Date.now();
  const sale: SaleConfig = {
    eventId,
    saleGeneration,
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    saleStatus: "SALE_OPEN",
    waitingRoomOpensAt: new Date(now - 120_000).toISOString(),
    saleOpensAt: new Date(now - 60_000).toISOString(),
    saleClosesAt: new Date(now + 120_000).toISOString(),
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  };
  const getStub = () => bindings.WAITING_ROOM.getByName(waitingRoomName(eventId, saleGeneration));
  const input = (quantity = 2) => ({
    eventId,
    saleGeneration,
    userId: crypto.randomUUID(),
    quantity,
    idempotencyKey: crypto.randomUUID(),
  });
  return { sale, stub: getStub(), getStub, input };
}

async function authorize(stub: DurableObjectStub<WaitingRoom>, sale: SaleConfig) {
  await runInDurableObject(stub, (instance) =>
    instance.authorizeSoldOutBatch(
      sale.eventId,
      sale.saleGeneration,
      "https://api.example.test",
      { id: "edge1", secret: new Uint8Array(32).fill(4) },
      async (request) => {
        const body = (await request.json()) as { skipUntilSequence: number };
        return Response.json({ admissionSkipUntil: body.skipUntilSequence });
      },
    ),
  );
}

describe("SQLite waiting room", () => {
  it("does not erase a newer pending grant when a duplicate earlier response arrives late", async () => {
    const { stub, input, sale } = setup();
    await stub.join(input(), sale);
    await stub.receiveResult(
      {
        id: crypto.randomUUID(),
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        type: "INVENTORY_CHANGED",
        version: 1,
        availableSeats: 0,
        soldOutCutoffSequence: 0,
      },
      crypto.randomUUID(),
      Math.floor(Date.now() / 1000),
    );
    await runInDurableObject(stub, async (instance, state) => {
      const key = { id: "edge1", secret: new Uint8Array(32).fill(4) };
      await instance.authorizeSoldOutBatch(
        sale.eventId,
        sale.saleGeneration,
        "https://api.example.test",
        key,
        async () => {
          state.storage.sql.exec("UPDATE pending_sold_out_grant SET until_sequence=2 WHERE id=1");
          return Response.json({ admissionSkipUntil: 1 });
        },
      );
      expect(
        state.storage.sql
          .exec<{ until_sequence: number }>("SELECT until_sequence FROM pending_sold_out_grant")
          .one().until_sequence,
      ).toBe(2);
    });
  });
  it("keeps a prepared grant through lost response and restock, then materializes the authorized batch", async () => {
    const { stub, input, sale } = setup();
    const user = input();
    await stub.join(user, sale);
    const now = Math.floor(Date.now() / 1000);
    const base = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
    };
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 1, availableSeats: 0, soldOutCutoffSequence: 0 },
      crypto.randomUUID(),
      now,
    );
    const key = { id: "edge1", secret: new Uint8Array(32).fill(4) };
    await runInDurableObject(stub, (instance) =>
      instance.authorizeSoldOutBatch(
        sale.eventId,
        sale.saleGeneration,
        "https://api.example.test",
        key,
        async () => {
          throw new Error("response lost");
        },
      ),
    );
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 2, availableSeats: 1 },
      crypto.randomUUID(),
      now,
    );
    expect(await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true })).toEqual({
      kind: "paused",
    });
    await evictDurableObject(stub);
    await authorize(stub, sale);
    expect(await stub.getEntry(user)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
    });
  });
  it("keeps the entry waiting when PostgreSQL denies a stale cutoff grant", async () => {
    const { stub, input, sale } = setup();
    const user = input();
    await stub.join(user, sale);
    await stub.receiveResult(
      {
        id: crypto.randomUUID(),
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        type: "INVENTORY_CHANGED",
        version: 1,
        availableSeats: 0,
        soldOutCutoffSequence: 0,
      },
      crypto.randomUUID(),
      Math.floor(Date.now() / 1000),
    );
    await runInDurableObject(stub, (instance) =>
      instance.authorizeSoldOutBatch(
        sale.eventId,
        sale.saleGeneration,
        "https://api.example.test",
        { id: "edge1", secret: new Uint8Array(32).fill(4) },
        async () => new Response(null, { status: 409 }),
      ),
    );
    expect(await stub.getEntry(user)).toMatchObject({ status: "WAITING" });
  });
  it("does not terminally reject a waiting entry from an unconfirmed sold-out notification", async () => {
    const { stub, input, sale } = setup();
    const user = input();
    await stub.join(user, sale);
    await stub.receiveResult(
      {
        id: crypto.randomUUID(),
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        type: "INVENTORY_CHANGED",
        version: 1,
        availableSeats: 0,
        soldOutCutoffSequence: 0,
      },
      crypto.randomUUID(),
      Math.floor(Date.now() / 1000),
    );
    expect(await stub.getEntry(user)).toMatchObject({ status: "WAITING" });
  });
  it("reconciles a missed terminal result through the authoritative backend", async () => {
    const { stub, input, sale } = setup();
    const user = input();
    const joined = await stub.join(user, sale);
    const prepared = await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true });
    if (joined.kind !== "entry" || prepared.kind !== "prepared") throw new Error("missing entry");
    const bookingRequestId = crypto.randomUUID();
    await stub.acknowledgeAdmission({
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      admissionId: prepared.admission.admissionId,
      bookingRequestId,
    });
    const notification = {
      id: crypto.randomUUID(),
      type: "BOOKING_CONFIRMED",
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      admissionId: prepared.admission.admissionId,
      entryId: joined.entry.entryId,
      bookingRequestId,
      bookingId: crypto.randomUUID(),
    };
    await runInDurableObject(stub, async (instance) => {
      await instance.reconcilePending(
        sale.eventId,
        sale.saleGeneration,
        "https://api.example.test",
        { id: "edge1", secret: new Uint8Array(32).fill(4) },
        async () =>
          Response.json({
            admissionId: notification.admissionId,
            bookingRequestId,
            status: "CONFIRMED",
            result: notification,
          }),
      );
    });
    expect(await stub.getEntry(user)).toMatchObject({
      status: "CONFIRMED",
      bookingId: notification.bookingId,
    });
  });
  it("durably deduplicates inventory notifications and never rolls the version backward", async () => {
    const { stub, getStub, sale } = setup();
    const now = Math.floor(Date.now() / 1000);
    const signal = {
      id: crypto.randomUUID(),
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
      version: 2,
      availableSeats: 4,
    };
    expect(await stub.receiveResult(signal, crypto.randomUUID(), now)).toEqual({ kind: "applied" });
    expect(await stub.receiveResult(signal, crypto.randomUUID(), now)).toEqual({ kind: "duplicate" });
    await evictDurableObject(stub);
    expect(
      await getStub().receiveResult(
        { ...signal, id: crypto.randomUUID(), version: 1, availableSeats: 0 },
        crypto.randomUUID(),
        now,
      ),
    ).toEqual({ kind: "duplicate" });
    await runInDurableObject(getStub(), (_instance, state) => {
      expect(
        state.storage.sql.exec<{ version: number }>("SELECT version FROM sale_notifications WHERE id=1").one()
          .version,
      ).toBe(2);
    });
  });
  it("terminally rejects entries beyond the cutoff without admitting them, and the rejection persists", async () => {
    const { stub, input, sale } = setup();
    const users = [input(), input(), input()];
    for (const user of users) expect(await stub.join(user, sale)).toMatchObject({ kind: "entry" });
    const prepared = await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true });
    if (prepared.kind !== "prepared") throw new Error(prepared.kind);
    await stub.acknowledgeAdmission({
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      admissionId: prepared.admission.admissionId,
      bookingRequestId: crypto.randomUUID(),
    });
    const cutoff = {
      id: crypto.randomUUID(),
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
      version: 1,
      availableSeats: 0,
      soldOutCutoffSequence: 1,
    };
    expect(await stub.receiveResult(cutoff, crypto.randomUUID(), Math.floor(Date.now() / 1000))).toEqual({
      kind: "applied",
    });
    await authorize(stub, sale);
    // Admitted at the cutoff: still draining, not derived-rejected.
    expect(await stub.getEntry(users[0]!)).toMatchObject({ status: "ADMITTED" });
    for (const user of users.slice(1)) {
      expect(await stub.getEntry(user)).toMatchObject({
        status: "REJECTED",
        failureCode: "INSUFFICIENT_SEATS",
        bookingRequestId: null,
        pollAfterMs: null,
      });
    }
    const soldOut = { ...sale, saleStatus: "SOLD_OUT" as const };
    expect(await stub.prepareAdmission(soldOut, { backendHealthy: true, inventoryAvailable: false })).toEqual(
      { kind: "empty" },
    );
    // A later restock must not resurrect a terminal rejection, even after eviction.
    const now = Math.floor(Date.now() / 1000);
    await stub.receiveResult(
      {
        id: crypto.randomUUID(),
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        type: "INVENTORY_CHANGED" as const,
        version: 2,
        availableSeats: 5,
      },
      crypto.randomUUID(),
      now,
    );
    await evictDurableObject(stub);
    for (const user of users.slice(1)) {
      expect(await stub.getEntry(user)).toMatchObject({
        status: "REJECTED",
        failureCode: "INSUFFICIENT_SEATS",
      });
    }
    expect(await stub.join(users[1]!, sale)).toMatchObject({
      kind: "entry",
      created: false,
      entry: { status: "REJECTED" },
    });
  });

  it("materializes sold-out rejections in bounded batches; a restock retains unmaterialized priority", async () => {
    const { stub, input, sale } = setup();
    const users = [];
    for (let i = 0; i < 130; i++) {
      const user = input();
      users.push(user);
      expect(await stub.join(user, sale)).toMatchObject({ kind: "entry" });
    }
    const now = Math.floor(Date.now() / 1000);
    const base = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
    };
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 1, availableSeats: 0, soldOutCutoffSequence: 0 },
      crypto.randomUUID(),
      now,
    );
    await authorize(stub, sale);
    // First bounded batch (<=100) is terminally rejected persistently.
    expect(await stub.getEntry(users[0]!)).toMatchObject({ status: "REJECTED" });
    expect(await stub.getEntry(users[99]!)).toMatchObject({ status: "REJECTED" });
    expect(await stub.getEntry(users[100]!)).toMatchObject({ status: "WAITING" });
    // Restock supersedes the cutoff: unmaterialized entries retain priority.
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 2, availableSeats: 40 },
      crypto.randomUUID(),
      now,
    );
    expect(await stub.getEntry(users[0]!)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
    });
    expect(await stub.getEntry(users[100]!)).toMatchObject({ status: "WAITING", position: 1 });
    expect(await stub.getEntry(users[129]!)).toMatchObject({ status: "WAITING", position: 30 });
    const prepared = await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true });
    expect(prepared).toMatchObject({ kind: "prepared", admission: { sequenceNumber: 101 } });
    if (prepared.kind !== "prepared") throw new Error(prepared.kind);
    expect(
      await stub.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: prepared.admission.admissionId,
        bookingRequestId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "acknowledged" });
  });

  it("does not fence a transition while sold-out materialization is incomplete", async () => {
    const { stub, input, sale } = setup();
    for (let i = 0; i < 250; i++) expect(await stub.join(input(), sale)).toMatchObject({ kind: "entry" });
    const now = Math.floor(Date.now() / 1000);
    await stub.receiveResult(
      {
        id: crypto.randomUUID(),
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        type: "INVENTORY_CHANGED" as const,
        version: 1,
        availableSeats: 0,
        soldOutCutoffSequence: 0,
      },
      crypto.randomUUID(),
      now,
    );
    const transitionId = crypto.randomUUID();
    const identity = { eventId: sale.eventId, saleGeneration: sale.saleGeneration, transitionId };
    await authorize(stub, sale);
    await authorize(stub, sale);
    expect(await stub.fenceForTransition(identity)).toMatchObject({ kind: "draining", unresolved: 50 });
    await authorize(stub, sale);
    expect(await stub.fenceForTransition(identity)).toEqual({ kind: "fenced", unresolved: 0 });
  });

  it("ignores a stale sold-out cutoff that arrives after a newer restock", async () => {
    const { stub, input, sale } = setup();
    const first = input();
    const second = input();
    await stub.join(first, sale);
    await stub.join(second, sale);
    const now = Math.floor(Date.now() / 1000);
    const base = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
    };
    // Restock (version 2) arrives first, then the delayed sold-out cutoff (version 1).
    expect(
      await stub.receiveResult(
        { ...base, id: crypto.randomUUID(), version: 2, availableSeats: 3 },
        crypto.randomUUID(),
        now,
      ),
    ).toEqual({ kind: "applied" });
    expect(
      await stub.receiveResult(
        { ...base, id: crypto.randomUUID(), version: 1, availableSeats: 0, soldOutCutoffSequence: 0 },
        crypto.randomUUID(),
        now,
      ),
    ).toEqual({ kind: "duplicate" });
    expect(await stub.getEntry(second)).toMatchObject({ status: "WAITING", position: 2 });
    expect(
      await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true }),
    ).toMatchObject({ kind: "prepared", admission: { sequenceNumber: 1 } });
  });

  it("keeps materialized rejections terminal when a newer inventory version supersedes the cutoff", async () => {
    const { stub, input, sale } = setup();
    const first = input();
    const second = input();
    await stub.join(first, sale);
    await stub.join(second, sale);
    const now = Math.floor(Date.now() / 1000);
    const base = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      type: "INVENTORY_CHANGED" as const,
    };
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 1, availableSeats: 0, soldOutCutoffSequence: 0 },
      crypto.randomUUID(),
      now,
    );
    await authorize(stub, sale);
    expect(await stub.getEntry(first)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
      pollAfterMs: null,
    });
    await stub.receiveResult(
      { ...base, id: crypto.randomUUID(), version: 2, availableSeats: 2 },
      crypto.randomUUID(),
      now,
    );
    // Terminal means terminal: a restock never resurrects these entries.
    expect(await stub.getEntry(first)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
    });
    expect(await stub.getEntry(second)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
    });
  });

  it("delivers accepted entries after sale closure for a definitive backend outcome", async () => {
    const { stub, input, sale } = setup();
    expect(await stub.join(input(), sale)).toMatchObject({ kind: "entry" });
    const closed = { ...sale, saleStatus: "CLOSED" as const };
    expect(
      await stub.prepareAdmission(closed, { backendHealthy: true, inventoryAvailable: false }),
    ).toMatchObject({ kind: "prepared" });
  });

  it("drains accepted entries after a transition sale window expires", async () => {
    const { stub, input, sale } = setup();
    expect(await stub.join(input(), sale)).toMatchObject({ kind: "entry" });
    expect(
      await stub.beginTransitionDrain({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        transitionId: crypto.randomUUID(),
      }),
    ).toMatchObject({ kind: "draining" });
    const paused = {
      ...sale,
      saleStatus: "PAUSED" as const,
      saleClosesAt: new Date(Date.now() - 1000).toISOString(),
    };
    expect(
      await stub.prepareAdmission(paused, {
        backendHealthy: true,
        inventoryAvailable: false,
        transitionDraining: true,
      }),
    ).toMatchObject({ kind: "prepared" });
  });
  it("keeps a generation unfenced while unresolved entries drain", async () => {
    const { stub, getStub, input, sale } = setup();
    const first = input();
    const second = input();
    const created = await stub.join(first, sale);
    expect(created.kind).toBe("entry");
    const transitionId = crypto.randomUUID();
    const identity = { eventId: sale.eventId, saleGeneration: sale.saleGeneration, transitionId };
    expect(await stub.fenceForTransition(identity)).toMatchObject({ kind: "draining", unresolved: 1 });
    expect(await stub.fenceForTransition(identity)).toMatchObject({ kind: "draining", unresolved: 1 });
    expect(await stub.join(second, sale)).toMatchObject({ kind: "entry", created: true });
    expect(await stub.join(first, sale)).toMatchObject({ kind: "entry", created: false });
    await evictDurableObject(stub);
    expect(await getStub().fenceForTransition(identity)).toMatchObject({ kind: "draining", unresolved: 2 });
    expect(await getStub().join(input(), sale)).toMatchObject({ kind: "entry", created: true });
  });

  it("durably fences joins after the generation has fully drained", async () => {
    const { stub, input, sale } = setup();
    const identity = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      transitionId: crypto.randomUUID(),
    };
    expect(await stub.fenceForTransition(identity)).toEqual({ kind: "fenced", unresolved: 0 });
    expect(await stub.fenceForTransition(identity)).toEqual({ kind: "fenced", unresolved: 0 });
    expect(await stub.fenceForTransition({ ...identity, transitionId: crypto.randomUUID() })).toEqual({
      kind: "conflict",
    });
    expect(await stub.join(input(), sale)).toEqual({ kind: "sale_unavailable" });
  });
  it("persists a drain intent that blocks new joins but keeps delivering accepted entries while paused", async () => {
    const { stub, getStub, input, sale } = setup();
    const first = input();
    const second = input();
    await stub.join(first, sale);
    await stub.join(second, sale);
    // The signed draining flag alone is not enough without a persisted intent.
    const pausedSale = { ...sale, saleStatus: "PAUSED" as const };
    expect(
      await stub.prepareAdmission(pausedSale, {
        backendHealthy: true,
        inventoryAvailable: false,
        transitionDraining: true,
      }),
    ).toEqual({ kind: "paused" });
    const transitionId = crypto.randomUUID();
    const identity = { eventId: sale.eventId, saleGeneration: sale.saleGeneration, transitionId };
    expect(await stub.beginTransitionDrain(identity)).toEqual({ kind: "draining", unresolved: 2 });
    // New joins stop, but replay of an accepted entry still returns its position.
    expect(await stub.join(input(), sale)).toEqual({ kind: "sale_unavailable" });
    expect(await stub.join(first, sale)).toMatchObject({ kind: "entry", created: false });
    // The intent survives eviction and a different transition cannot take over.
    await evictDurableObject(stub);
    expect(await getStub().beginTransitionDrain(identity)).toEqual({ kind: "draining", unresolved: 2 });
    expect(await getStub().beginTransitionDrain({ ...identity, transitionId: crypto.randomUUID() })).toEqual({
      kind: "conflict",
    });
    expect(await getStub().fenceForTransition(identity)).toEqual({ kind: "draining", unresolved: 2 });

    // Accepted entries keep moving while the sale is PAUSED for the transition,
    // even when inventory is exhausted (execution rejects them terminally).
    const paused = { ...sale, saleStatus: "PAUSED" as const };
    const drainReadiness = { backendHealthy: true, inventoryAvailable: false, transitionDraining: true };
    const restarted = getStub();
    const preparedFirst = await restarted.prepareAdmission(paused, drainReadiness);
    if (preparedFirst.kind !== "prepared") throw new Error(preparedFirst.kind);
    expect(preparedFirst.admission).toMatchObject({ sequenceNumber: 1, userId: first.userId });
    expect(
      await restarted.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: preparedFirst.admission.admissionId,
        bookingRequestId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "acknowledged" });
    const preparedSecond = await restarted.prepareAdmission(paused, drainReadiness);
    if (preparedSecond.kind !== "prepared") throw new Error(preparedSecond.kind);
    expect(preparedSecond.admission).toMatchObject({ sequenceNumber: 2, userId: second.userId });
  });

  it("validates signed results through the gateway and persists replay protection in the real object", async () => {
    const { stub, input, sale } = setup();
    const user = input();
    const joined = await stub.join(user, sale);
    const prepared = await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true });
    if (joined.kind !== "entry" || prepared.kind !== "prepared") throw new Error("missing fixture");
    const result = {
      id: crypto.randomUUID(),
      type: "BOOKING_REJECTED",
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      entryId: joined.entry.entryId,
      admissionId: prepared.admission.admissionId,
      bookingRequestId: crypto.randomUUID(),
      failureCode: "INSUFFICIENT_SEATS",
    };
    const body = new TextEncoder().encode(JSON.stringify(result));
    const key = { id: "api", secret: new Uint8Array(32).fill(9) };
    const sign = async (sender: "api" | "edge", nonce: string) =>
      signInternalRequest(
        {
          sender,
          recipient: sender === "api" ? "edge" : "api",
          method: "POST",
          path: "/internal/queue/results",
          body,
        },
        key,
        { timestamp: Math.floor(Date.now() / 1000), nonce },
      );
    const handle = createGateway({
      forward: async () => new Response(null, { status: 500 }),
      verify: async () => null,
    });
    const settings = {
      BACKEND_ORIGIN: "https://backend.example",
      FRONTEND_ORIGIN: "https://frontend.example",
      JWT_SECRET: "not-used",
      JWT_ISSUER: "gather",
      JWT_AUDIENCE: "gather-web",
      HIGH_DEMAND_BOOKING_ENABLED: "true",
      INTERNAL_RESULT_KEYS: `api:${"09".repeat(32)}`,
      WAITING_ROOM: bindings.WAITING_ROOM,
    };
    const send = async (fields: Awaited<ReturnType<typeof sign>>) =>
      handle(
        new Request("https://worker.example/internal/queue/results", {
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
        settings as never,
      );
    expect((await send(await sign("edge", crypto.randomUUID()))).status).toBe(401);
    const fields = await sign("api", crypto.randomUUID());
    expect((await send(fields)).status).toBe(200);
    expect((await send(fields)).status).toBe(401);
    expect((await send(await sign("api", crypto.randomUUID()))).status).toBe(200);
    expect(await stub.getEntry(user)).toMatchObject({
      status: "REJECTED",
      failureCode: "INSUFFICIENT_SEATS",
    });
  });
  it("durably applies and deduplicates matching results, rejecting conflicting outcomes and replayed nonces", async () => {
    const { stub, input, sale, getStub } = setup();
    const user = input();
    const joined = await stub.join(user, sale);
    if (joined.kind !== "entry") throw new Error("missing entry");
    const prepared = await stub.prepareAdmission(sale, { backendHealthy: true, inventoryAvailable: true });
    if (prepared.kind !== "prepared") throw new Error("missing admission");
    const bookingRequestId = crypto.randomUUID();
    const notification = {
      id: crypto.randomUUID(),
      type: "BOOKING_CONFIRMED" as const,
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      entryId: joined.entry.entryId,
      admissionId: prepared.admission.admissionId,
      bookingRequestId,
      bookingId: crypto.randomUUID(),
    };
    const nonce = crypto.randomUUID();
    expect(
      await stub.receiveResult(
        { ...notification, admissionId: crypto.randomUUID() },
        crypto.randomUUID(),
        Math.floor(Date.now() / 1000),
      ),
    ).toEqual({ kind: "conflict" });
    expect(
      await stub.receiveResult(notification, crypto.randomUUID(), Math.floor(Date.now() / 1000) - 61),
    ).toEqual({ kind: "conflict" });
    expect(await getStub().getEntry(user)).toMatchObject({ status: "ADMITTING" });
    expect(await stub.receiveResult(notification, nonce, Math.floor(Date.now() / 1000))).toEqual({
      kind: "applied",
    });
    expect(await stub.receiveResult(notification, nonce, Math.floor(Date.now() / 1000))).toEqual({
      kind: "replay",
    });
    await evictDurableObject(stub);
    const restarted = getStub();
    expect(
      await restarted.receiveResult(notification, crypto.randomUUID(), Math.floor(Date.now() / 1000)),
    ).toEqual({ kind: "duplicate" });
    expect(await restarted.getEntry(user)).toMatchObject({
      status: "CONFIRMED",
      bookingId: notification.bookingId,
      bookingRequestId,
    });
    expect(
      await restarted.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: notification.admissionId,
        bookingRequestId,
      }),
    ).toEqual({ kind: "acknowledged" });
    expect(
      await restarted.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: notification.admissionId,
        bookingRequestId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "conflict" });
    expect(
      await restarted.receiveResult(
        { ...notification, id: crypto.randomUUID(), bookingId: crypto.randomUUID() },
        crypto.randomUUID(),
        Math.floor(Date.now() / 1000),
      ),
    ).toEqual({ kind: "conflict" });
  });
  it("recovers a prepared head after closure and degraded readiness without preparing another", async () => {
    const { stub, getStub, sale, input } = setup();
    await stub.join(input(), sale);
    await stub.join(input(), sale);
    const ready = { backendHealthy: true, inventoryAvailable: true };
    const prepared = await stub.prepareAdmission(sale, ready);
    if (prepared.kind !== "prepared") throw new Error(prepared.kind);
    await evictDurableObject(stub);
    const restarted = getStub();
    const paused = { ...sale, saleStatus: "PAUSED" as const };
    const unavailable = { backendHealthy: false, inventoryAvailable: false };
    expect(await restarted.prepareAdmission(paused, unavailable)).toEqual(prepared);
    expect(
      await restarted.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: prepared.admission.admissionId,
        bookingRequestId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "acknowledged" });
    expect(await restarted.prepareAdmission(paused, unavailable)).toEqual({ kind: "paused" });
  });
  it("persists one head admission and retries the same payload across eviction before advancing", async () => {
    const { stub, getStub, sale, input } = setup();
    const first = input(2);
    const second = input(1);
    await stub.join(first, sale);
    await stub.join(second, sale);
    const options = { backendHealthy: true, inventoryAvailable: true, maxOutstanding: 2 };
    const [a, b] = await Promise.all([
      stub.prepareAdmission(sale, options),
      stub.prepareAdmission(sale, options),
    ]);
    expect(a).toEqual(b);
    if (a.kind !== "prepared") throw new Error(a.kind);
    expect(admissionRequestSchema.safeParse(a.admission).success).toBe(true);
    expect(a.admission).toMatchObject({ sequenceNumber: 1, userId: first.userId, quantity: 2 });
    expect(await stub.getEntry(first)).toMatchObject({ status: "ADMITTING", position: 1 });
    expect(await stub.getEntry(second)).toMatchObject({ status: "WAITING", position: 2 });

    await evictDurableObject(stub);
    const restarted = getStub();
    expect(await restarted.prepareAdmission(sale, options)).toEqual(a);
    const ack = {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      admissionId: a.admission.admissionId,
      bookingRequestId: crypto.randomUUID(),
    };
    expect(await restarted.acknowledgeAdmission({ ...ack, admissionId: crypto.randomUUID() })).toEqual({
      kind: "not_found",
    });
    expect(await restarted.prepareAdmission(sale, options)).toEqual(a);
    expect(
      await Promise.all([restarted.acknowledgeAdmission(ack), restarted.acknowledgeAdmission(ack)]),
    ).toEqual([{ kind: "acknowledged" }, { kind: "acknowledged" }]);
    expect(await restarted.acknowledgeAdmission({ ...ack, bookingRequestId: crypto.randomUUID() })).toEqual({
      kind: "conflict",
    });
    expect(await restarted.getEntry(first)).toMatchObject({
      status: "ADMITTED",
      position: null,
      bookingRequestId: ack.bookingRequestId,
    });
    expect(await restarted.getEntry(second)).toMatchObject({ status: "WAITING", position: 1 });
    const next = await restarted.prepareAdmission(sale, options);
    expect(next).toMatchObject({
      kind: "prepared",
      admission: { sequenceNumber: 2, userId: second.userId, quantity: 1 },
    });
    if (next.kind !== "prepared") throw new Error(next.kind);
    expect(await restarted.acknowledgeAdmission({ ...ack, admissionId: next.admission.admissionId })).toEqual(
      { kind: "conflict" },
    );
    expect(await restarted.prepareAdmission(sale, options)).toEqual(next);
  });

  it("pauses preparation outside the sale, without inventory/health, and at the outstanding cap", async () => {
    const { stub, sale, input } = setup();
    const options = { backendHealthy: true, inventoryAvailable: true, maxOutstanding: 1 };
    expect(await stub.prepareAdmission(sale, options)).toEqual({ kind: "empty" });
    const first = input();
    const second = input();
    await stub.join(first, sale);
    await stub.join(second, sale);
    expect(await stub.prepareAdmission(sale, { ...options, backendHealthy: false })).toEqual({
      kind: "paused",
    });
    expect(await stub.prepareAdmission(sale, { ...options, inventoryAvailable: false })).toEqual({
      kind: "paused",
    });
    expect(await stub.prepareAdmission({ ...sale, saleStatus: "PAUSED" }, options)).toEqual({
      kind: "paused",
    });
    expect(await stub.prepareAdmission({ ...sale, saleGeneration: crypto.randomUUID() }, options)).toEqual({
      kind: "sale_mismatch",
    });
    const admission = await stub.prepareAdmission(sale, options);
    if (admission.kind !== "prepared") throw new Error(admission.kind);
    expect(await stub.prepareAdmission(sale, options)).toEqual(admission);
    expect(
      await stub.acknowledgeAdmission({
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        admissionId: admission.admission.admissionId,
        bookingRequestId: crypto.randomUUID(),
      }),
    ).toEqual({ kind: "acknowledged" });
    expect(await stub.prepareAdmission(sale, options)).toEqual({ kind: "at_capacity" });
    expect(await stub.getEntry(second)).toMatchObject({ status: "WAITING", position: 1 });
  });
  it("recommends slower polling for entries farther from admission", async () => {
    const { stub, input, sale } = setup();
    const results = [];
    for (let i = 0; i < 11; i++) results.push(await stub.join(input(), sale));
    const near = results[0];
    const far = results[10];
    if (!near || near.kind !== "entry" || !far || far.kind !== "entry") throw new Error("missing join");
    expect(near.entry.pollAfterMs).toBe(15_000);
    expect(far.entry.pollAfterMs).toBe(30_000);
  });

  it("durably accepts concurrent distinct users with a unique gapless FIFO sequence", async () => {
    const { stub, input, sale } = setup();
    const first = input();
    expect(await stub.join(first, sale)).toMatchObject({
      kind: "entry",
      created: true,
      entry: { requestedQuantity: 2, status: "WAITING", position: 1 },
    });
    const next = Array.from({ length: 12 }, () => input());
    const results = await Promise.all(next.map((entry) => stub.join(entry, sale)));
    expect(
      results
        .map((result) => {
          if (result.kind !== "entry") throw new Error(result.kind);
          expect(result.created).toBe(true);
          expect(waitingRoomStatusSchema.safeParse(result.entry).success).toBe(true);
          return result.entry.position;
        })
        .sort((a, b) => Number(a) - Number(b)),
    ).toEqual(Array.from({ length: 12 }, (_, index) => index + 2));
    await runInDurableObject(stub, (_instance, state) => {
      const rows = state.storage.sql
        .exec("SELECT sequence_number FROM waiting_entries ORDER BY sequence_number")
        .toArray();
      expect(rows.map(({ sequence_number }) => sequence_number)).toEqual(
        Array.from({ length: 13 }, (_, index) => index + 1),
      );
    });
  });

  it("dedupes concurrent tabs and never gives a changed quantity a new position", async () => {
    const { stub, input, sale } = setup();
    const original = input();
    expect(await stub.findJoin(original)).toEqual({ kind: "missing" });
    const [first, second] = await Promise.all([
      stub.join(original, sale),
      stub.join({ ...original, idempotencyKey: crypto.randomUUID() }, sale),
    ]);
    if (first.kind !== "entry" || second.kind !== "entry") throw new Error("missing join");
    expect(first.entry).toEqual(second.entry);
    expect(Number(first.created) + Number(second.created)).toBe(1);
    expect(await stub.findJoin({ ...original, quantity: 1 })).toEqual({ kind: "conflict" });
    expect(await stub.join({ ...original, quantity: 1 }, sale)).toEqual({ kind: "conflict" });
    expect(await stub.join(input(), sale)).toMatchObject({ kind: "entry", entry: { position: 2 } });
  });

  it("recovers the same position after eviction and scopes lookups to the authenticated user", async () => {
    const { stub, getStub, input, sale } = setup();
    const original = input();
    const result = await stub.join(original, sale);
    if (result.kind !== "entry") throw new Error(result.kind);
    await evictDurableObject(stub);
    const restarted = getStub();
    const upperCase = {
      ...original,
      eventId: original.eventId.toUpperCase(),
      saleGeneration: original.saleGeneration.toUpperCase(),
      userId: original.userId.toUpperCase(),
      idempotencyKey: original.idempotencyKey.toUpperCase(),
    };
    expect(await restarted.getEntry(upperCase)).toEqual(result.entry);
    expect(await restarted.getEntry(input())).toBeNull();
    expect(await restarted.join(upperCase, sale)).toEqual({ ...result, created: false });
    expect(await restarted.join(input(), sale)).toMatchObject({ kind: "entry", entry: { position: 2 } });
  });

  it("isolates generations and refuses unexpected config, windows, and quantities", async () => {
    const first = setup();
    const second = setup(first.sale.eventId);
    const original = first.input();
    expect(await second.stub.join(original, first.sale)).toEqual({ kind: "sale_mismatch" });
    expect(await second.stub.getEntry(original)).toBeNull();
    expect(await first.stub.join(first.input(5), first.sale)).toEqual({ kind: "quantity_limit" });
    expect(await first.stub.join(original, { ...first.sale, saleStatus: "PAUSED" })).toEqual({
      kind: "sale_unavailable",
    });
    expect(
      await first.stub.join(original, {
        ...first.sale,
        saleClosesAt: new Date(Date.now() - 1_000).toISOString(),
      }),
    ).toEqual({ kind: "sale_unavailable" });
    expect(await first.stub.join(original, first.sale)).toMatchObject({
      kind: "entry",
      entry: { position: 1 },
    });
    expect(
      await second.stub.join({ ...original, saleGeneration: second.sale.saleGeneration }, second.sale),
    ).toMatchObject({ kind: "entry", entry: { position: 1 } });
  });
});

import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { type SaleConfig, waitingRoomStatusSchema } from "@gather/contracts";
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

describe("SQLite waiting room", () => {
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

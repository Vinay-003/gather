import { describe, expect, it, vi } from "vitest";
import type { SaleConfig } from "@gather/contracts";
import { pumpAdmissions } from "../src/durable-objects/admission-pump.js";

const now = Date.now();
const sale: SaleConfig = {
  eventId: crypto.randomUUID(),
  saleGeneration: crypto.randomUUID(),
  bookingMode: "QUEUED",
  queuePolicy: "FIFO",
  saleStatus: "SALE_OPEN",
  waitingRoomOpensAt: null,
  saleOpensAt: new Date(now - 1000).toISOString(),
  saleClosesAt: new Date(now + 60_000).toISOString(),
  maxTicketsPerUser: 4,
  admissionBatchSize: 5,
};
const authority = (patch: Partial<typeof sale> = {}, flags: Record<string, boolean> = {}) => ({
  sale: { ...sale, ...patch },
  inventoryAvailable: true,
  backendHealthy: true,
  transitionDraining: false,
  ...flags,
});

describe("bounded admission pump", () => {
  it("delivers in order until the room is empty and passes authority readiness through", async () => {
    const delivered: number[] = [];
    const readinessSeen: unknown[] = [];
    let step = 0;
    const result = await pumpAdmissions({
      room: {},
      fetchAuthority: async () => authority(),
      deliver: async ({ readiness }) => {
        readinessSeen.push(readiness);
        step++;
        if (step <= 2) {
          delivered.push(step);
          return { kind: "delivered" as const, bookingRequestId: crypto.randomUUID() };
        }
        return { kind: "empty" as const };
      },
    });
    expect(result).toEqual({ kind: "empty", delivered: 2 });
    expect(delivered).toEqual([1, 2]);
    expect(readinessSeen[0]).toEqual({
      backendHealthy: true,
      inventoryAvailable: true,
      transitionDraining: false,
      maxOutstanding: 5,
    });
  });

  it("stops at the first retry so an uncertain admission is retried before later entries", async () => {
    const deliver = vi
      .fn()
      .mockResolvedValueOnce({ kind: "delivered", bookingRequestId: crypto.randomUUID() })
      .mockResolvedValueOnce({ kind: "retry" });
    const result = await pumpAdmissions({
      room: {},
      fetchAuthority: async () => authority(),
      deliver,
    });
    expect(result).toEqual({ kind: "retry", delivered: 1 });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("fails closed without delivering when authority is unavailable", async () => {
    const deliver = vi.fn();
    const result = await pumpAdmissions({
      room: {},
      fetchAuthority: async () => null,
      deliver,
    });
    expect(result).toEqual({ kind: "retry", delivered: 0 });
    expect(deliver).not.toHaveBeenCalled();
  });

  it("bounds work per invocation and reports at-capacity and paused outcomes", async () => {
    const always = await pumpAdmissions({
      room: {},
      fetchAuthority: async () => authority(),
      deliver: async () => ({ kind: "delivered" as const, bookingRequestId: crypto.randomUUID() }),
      maxSteps: 3,
    });
    expect(always).toEqual({ kind: "bounded", delivered: 3 });
    expect(
      await pumpAdmissions({
        room: {},
        fetchAuthority: async () => authority(),
        deliver: async () => ({ kind: "at_capacity" as const }),
      }),
    ).toEqual({ kind: "at_capacity", delivered: 0 });
    expect(
      await pumpAdmissions({
        room: {},
        fetchAuthority: async () => authority(),
        deliver: async () => ({ kind: "paused" as const }),
      }),
    ).toEqual({ kind: "paused", delivered: 0 });
  });

  it("forwards transition draining readiness from the authority envelope", async () => {
    const seen: unknown[] = [];
    await pumpAdmissions({
      room: {},
      fetchAuthority: async () =>
        authority({ saleStatus: "PAUSED" }, { transitionDraining: true, inventoryAvailable: false }),
      deliver: async ({ readiness }) => {
        seen.push(readiness);
        return { kind: "empty" as const };
      },
    });
    expect(seen[0]).toMatchObject({ transitionDraining: true, inventoryAvailable: false });
  });
});

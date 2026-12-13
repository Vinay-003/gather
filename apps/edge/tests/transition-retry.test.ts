import { expect, it } from "vitest";
import {
  coordinateSaleTransition,
  type TransitionInput,
} from "../src/durable-objects/transition-coordinator.js";

it("retries all transition steps with fresh signed nonces after a lost finalize response", async () => {
  const input: TransitionInput = {
    eventId: crypto.randomUUID(),
    saleGeneration: crypto.randomUUID(),
    transitionId: crypto.randomUUID(),
    nextSale: {
      saleGeneration: crypto.randomUUID(),
      bookingMode: "DIRECT",
      queuePolicy: "FIFO",
      waitingRoomOpensAt: null,
      saleOpensAt: null,
      saleClosesAt: null,
      maxTicketsPerUser: 4,
      admissionBatchSize: 5,
    },
  };
  let finalized = false;
  const nonces = new Set<string>();
  const forward = async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/admin/")) return Response.json({ ok: true });
    const nonce = request.headers.get("x-gather-nonce");
    expect(nonce).toBeTruthy();
    expect(nonces.has(nonce!)).toBe(false);
    nonces.add(nonce!);
    if (path.endsWith("/finalize") && !finalized) {
      finalized = true;
      throw new Error("response lost after commit");
    }
    return Response.json({ ok: true });
  };
  const options = {
    input,
    authorization: "Bearer admin",
    origin: "https://api.example.test",
    local: false,
    key: { id: "edge1", secret: new Uint8Array(32).fill(8) },
    timeoutMs: 2000,
    forward,
    room: {
      beginTransitionDrain: async () => ({ kind: "fenced" as const, unresolved: 0 }),
      fenceForTransition: async () => ({ kind: "fenced" as const, unresolved: 0 }),
    },
  };
  await expect(coordinateSaleTransition(options)).rejects.toThrow("response lost after commit");
  expect(await coordinateSaleTransition(options)).toEqual({ status: 200, body: { ok: true } });
  expect(nonces.size).toBe(4);
});

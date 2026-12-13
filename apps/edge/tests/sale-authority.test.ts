import { expect, it } from "vitest";
import { verifyInternalRequest, type SaleConfig } from "@gather/contracts";
import { fetchSaleAuthority } from "../src/durable-objects/sale-authority.js";

it("authenticates authority requests and rejects stale, malformed or unavailable snapshots", async () => {
  const now = Date.now();
  const sale: SaleConfig = {
    eventId: crypto.randomUUID(),
    saleGeneration: crypto.randomUUID(),
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    saleStatus: "SALE_OPEN",
    waitingRoomOpensAt: null,
    saleOpensAt: new Date(now - 1000).toISOString(),
    saleClosesAt: new Date(now + 60000).toISOString(),
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  };
  const key = { id: "local", secret: new Uint8Array(32).fill(7) };
  const forward = async (request: Request) => {
    const body = new Uint8Array(await request.arrayBuffer());
    const fields = {
      keyId: request.headers.get("x-gather-key-id")!,
      timestamp: request.headers.get("x-gather-timestamp")!,
      nonce: request.headers.get("x-gather-nonce")!,
      signature: request.headers.get("x-gather-signature")!,
    };
    expect(
      await verifyInternalRequest(
        { sender: "edge", recipient: "api", method: "POST", path: "/internal/sales/authority", body },
        fields,
        { keys: [key], now: Math.floor(Date.now() / 1000) },
      ),
    ).not.toBeNull();
    return Response.json({ sale, inventoryAvailable: true, backendHealthy: true, transitionDraining: true });
  };
  const options = {
    eventId: sale.eventId,
    saleGeneration: sale.saleGeneration,
    origin: "https://api.example.com",
    key,
    forward,
  };
  expect(await fetchSaleAuthority(options)).toEqual({
    sale,
    inventoryAvailable: true,
    backendHealthy: true,
    transitionDraining: true,
    inventoryVersion: null,
    availableSeats: null,
    soldOutCutoff: null,
  });
  // Older three-key envelopes remain readable and default to not draining.
  expect(
    await fetchSaleAuthority({
      ...options,
      forward: async () => Response.json({ sale, inventoryAvailable: true, backendHealthy: true }),
    }),
  ).toEqual({
    sale,
    inventoryAvailable: true,
    backendHealthy: true,
    transitionDraining: false,
    inventoryVersion: null,
    availableSeats: null,
    soldOutCutoff: null,
  });
  // A non-boolean transitionDraining is rejected rather than trusted.
  expect(
    await fetchSaleAuthority({
      ...options,
      forward: async () =>
        Response.json({ sale, inventoryAvailable: true, backendHealthy: true, transitionDraining: "yes" }),
    }),
  ).toBeNull();
  expect(await fetchSaleAuthority({ ...options, saleGeneration: crypto.randomUUID() })).toBeNull();
  expect(
    await fetchSaleAuthority({
      ...options,
      forward: async () => Response.json({ sale, inventoryAvailable: "yes" }),
    }),
  ).toBeNull();
  expect(
    await fetchSaleAuthority({
      ...options,
      timeoutMs: 10,
      forward: async () => new Promise<Response>(() => {}),
    }),
  ).toBeNull();
});

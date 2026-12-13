import { env } from "cloudflare:workers";
import { verifyInternalRequest, type SaleConfig } from "@gather/contracts";
import { expect, it } from "vitest";
import { type WaitingRoom, waitingRoomName } from "../src/durable-objects/waiting-room.js";
import { deliverNextAdmission } from "../src/durable-objects/admission-delivery.js";

it("retries the same durable head after an uncertain delivery and advances only after a valid acknowledgment", async () => {
  const now = Date.now();
  const sale: SaleConfig = {
    eventId: crypto.randomUUID(),
    saleGeneration: crypto.randomUUID(),
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    saleStatus: "SALE_OPEN",
    waitingRoomOpensAt: new Date(now - 120000).toISOString(),
    saleOpensAt: new Date(now - 60000).toISOString(),
    saleClosesAt: new Date(now + 120000).toISOString(),
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  };
  const room = (
    env as unknown as { WAITING_ROOM: DurableObjectNamespace<WaitingRoom> }
  ).WAITING_ROOM.getByName(waitingRoomName(sale.eventId, sale.saleGeneration));
  for (let i = 0; i < 2; i++)
    await room.join(
      {
        eventId: sale.eventId,
        saleGeneration: sale.saleGeneration,
        userId: crypto.randomUUID(),
        quantity: 1,
        idempotencyKey: crypto.randomUUID(),
      },
      sale,
    );
  const key = { id: "local", secret: new Uint8Array(32).fill(7) };
  const seen: { admissionId: string; nonce: string }[] = [];
  const bookingRequestId = crypto.randomUUID();
  const forward = async (req: Request) => {
    const body = new Uint8Array(await req.arrayBuffer());
    const fields = {
      keyId: req.headers.get("x-gather-key-id")!,
      timestamp: req.headers.get("x-gather-timestamp")!,
      nonce: req.headers.get("x-gather-nonce")!,
      signature: req.headers.get("x-gather-signature")!,
    };
    expect(
      await verifyInternalRequest(
        { sender: "edge", recipient: "api", method: "POST", path: "/internal/booking-requests/admit", body },
        fields,
        { keys: [key], now: Math.floor(Date.now() / 1000) },
      ),
    ).not.toBeNull();
    const admission = JSON.parse(new TextDecoder().decode(body));
    seen.push({ admissionId: admission.admissionId, nonce: fields.nonce });
    if (seen.length === 1) throw new Error("response lost");
    if (seen.length === 2) return Response.json({ admissionId: crypto.randomUUID(), bookingRequestId });
    return Response.json({ admissionId: admission.admissionId, bookingRequestId });
  };
  const options = {
    room,
    sale,
    readiness: { backendHealthy: true, inventoryAvailable: true },
    origin: "https://api.example.com",
    key,
    forward,
  };
  expect(
    await deliverNextAdmission({ ...options, timeoutMs: 10, forward: () => new Promise(() => {}) }),
  ).toEqual({ kind: "retry" });
  expect(await deliverNextAdmission(options)).toEqual({ kind: "retry" });
  expect(await deliverNextAdmission(options)).toEqual({ kind: "retry" });
  expect(await deliverNextAdmission(options)).toEqual({ kind: "delivered", bookingRequestId });
  expect(seen[0]!.admissionId).toBe(seen[1]!.admissionId);
  expect(seen[1]!.admissionId).toBe(seen[2]!.admissionId);
  expect(seen[0]!.nonce).not.toBe(seen[1]!.nonce);
  expect(await room.prepareAdmission(sale, options.readiness)).toMatchObject({
    kind: "prepared",
    admission: { sequenceNumber: 2 },
  });
});

it("allows loopback HTTP delivery only in local development", async () => {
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
  const room = (
    env as unknown as { WAITING_ROOM: DurableObjectNamespace<WaitingRoom> }
  ).WAITING_ROOM.getByName(waitingRoomName(sale.eventId, sale.saleGeneration));
  await room.join(
    {
      eventId: sale.eventId,
      saleGeneration: sale.saleGeneration,
      userId: crypto.randomUUID(),
      quantity: 1,
      idempotencyKey: crypto.randomUUID(),
    },
    sale,
  );
  const key = { id: "local", secret: new Uint8Array(32).fill(7) };
  const forward = async (req: Request) => {
    const admission = JSON.parse(new TextDecoder().decode(new Uint8Array(await req.arrayBuffer())));
    return Response.json({ admissionId: admission.admissionId, bookingRequestId: crypto.randomUUID() });
  };
  const base = {
    room,
    sale,
    readiness: { backendHealthy: true, inventoryAvailable: true },
    origin: "http://127.0.0.1:4000",
    key,
    forward,
  };
  await expect(deliverNextAdmission(base)).rejects.toThrow("Invalid admission origin");
  expect(await deliverNextAdmission({ ...base, local: true })).toMatchObject({ kind: "delivered" });
});

import { describe, expect, it } from "vitest";
import * as contracts from "./index.js";

const eventId = "00000000-0000-4000-8000-000000000001";
const saleGeneration = "00000000-0000-4000-8000-000000000002";
const entryId = "00000000-0000-4000-8000-000000000003";
const admissionId = "00000000-0000-4000-8000-000000000004";
const userId = "00000000-0000-4000-8000-000000000005";
const bookingRequestId = "00000000-0000-4000-8000-000000000006";
const bookingId = "00000000-0000-4000-8000-000000000007";
const notificationId = "00000000-0000-4000-8000-000000000008";
const saleOpensAt = "2030-06-01T15:00:00Z";
const saleClosesAt = "2030-06-01T18:00:00Z";

describe("high-demand contracts", () => {
  it("validates queued sale windows and explicit direct mode", () => {
    const sale = {
      eventId,
      saleGeneration,
      bookingMode: "QUEUED",
      queuePolicy: "FIFO",
      saleStatus: "DRAFT",
      waitingRoomOpensAt: "2030-06-01T14:45:00Z",
      saleOpensAt,
      saleClosesAt,
      maxTicketsPerUser: 2,
      admissionBatchSize: 5,
    };
    expect(contracts.saleConfigSchema.safeParse(sale).success).toBe(true);
    for (const patch of [
      { saleClosesAt: saleOpensAt },
      { waitingRoomOpensAt: saleClosesAt },
      { saleOpensAt: null },
      { saleClosesAt: "2030-06-01T18:00:00" },
      { maxTicketsPerUser: 0 },
      { admissionBatchSize: 0 },
    ]) {
      expect(contracts.saleConfigSchema.safeParse({ ...sale, ...patch }).success).toBe(false);
    }
    expect(
      contracts.saleConfigSchema.safeParse({
        ...sale,
        bookingMode: "DIRECT",
        waitingRoomOpensAt: null,
        saleOpensAt: null,
        saleClosesAt: null,
      }).success,
    ).toBe(true);
  });

  it("accepts only the customer-supplied join fields", () => {
    const join = { quantity: 2, idempotencyKey: entryId };
    expect(contracts.waitingRoomJoinSchema.safeParse(join).success).toBe(true);
    for (const patch of [
      { quantity: "2" },
      { quantity: 0 },
      { quantity: 2.5 },
      { quantity: 1_000_001 },
      { sequenceNumber: 1 },
      { userId },
      { idempotencyKey: "bad-id" },
      { turnstileToken: "" },
      { turnstileToken: "a".repeat(2049) },
    ]) {
      expect(contracts.waitingRoomJoinSchema.safeParse({ ...join, ...patch }).success).toBe(false);
    }
  });

  it("validates an internal admission payload and rejects unsafe sequence numbers", () => {
    const admission = {
      eventId,
      saleGeneration,
      waitingEntryId: entryId,
      admissionId,
      userId,
      sequenceNumber: 42,
      quantity: 2,
      payloadHash: "a".repeat(64),
    };
    expect(contracts.admissionRequestSchema.safeParse(admission).success).toBe(true);
    for (const patch of [
      { sequenceNumber: Number.MAX_SAFE_INTEGER + 1 },
      { sequenceNumber: 0 },
      { payloadHash: "unknown" },
      { ignoredField: true },
    ]) {
      expect(contracts.admissionRequestSchema.safeParse({ ...admission, ...patch }).success).toBe(false);
    }
    expect(contracts.admissionResponseSchema.safeParse({ bookingRequestId, admissionId }).success).toBe(true);
  });

  it("enforces distinct pending and terminal projections", () => {
    const waiting = {
      entryId,
      eventId,
      saleGeneration,
      requestedQuantity: 2,
      position: 12,
      status: "WAITING",
      bookingRequestId: null,
      bookingId: null,
      failureCode: null,
      pollAfterMs: 30_000,
    };
    expect(contracts.waitingRoomStatusSchema.safeParse(waiting).success).toBe(true);
    expect(contracts.waitingRoomStatusSchema.safeParse({ ...waiting, bookingId }).success).toBe(false);
    const confirmed = {
      ...waiting,
      status: "CONFIRMED",
      bookingRequestId,
      bookingId,
      position: null,
      pollAfterMs: null,
    };
    expect(contracts.waitingRoomStatusSchema.safeParse(confirmed).success).toBe(true);
    expect(contracts.waitingRoomStatusSchema.safeParse({ ...confirmed, pollAfterMs: 1000 }).success).toBe(
      false,
    );
    expect(
      contracts.bookingRequestStatusSchema.safeParse({
        bookingRequestId,
        eventId,
        saleGeneration,
        requestedQuantity: 2,
        status: "RETRY_PENDING",
        bookingId: null,
        failureCode: null,
        pollAfterMs: 1200,
      }).success,
    ).toBe(true);
  });

  it("binds outbox variants to their required result details", () => {
    const event = { id: notificationId, eventId, saleGeneration };
    const result = { ...event, bookingRequestId, entryId, admissionId };
    expect(
      contracts.queueResultNotificationSchema.safeParse({ ...result, type: "BOOKING_CONFIRMED", bookingId })
        .success,
    ).toBe(true);
    expect(
      contracts.queueResultNotificationSchema.safeParse({ ...result, type: "BOOKING_REJECTED", bookingId })
        .success,
    ).toBe(false);
    expect(
      contracts.queueResultNotificationSchema.safeParse({
        ...event,
        type: "INVENTORY_CHANGED",
        version: 10,
        availableSeats: 0,
      }).success,
    ).toBe(true);
  });
});

import { describe, expect, it, vi } from "vitest";
import { reconcileAdmission } from "../src/durable-objects/reconciliation.js";

describe("admission reconciliation", () => {
  it("returns only matching terminal notifications and fails closed on bad responses", async () => {
    const eventId = crypto.randomUUID(),
      saleGeneration = crypto.randomUUID(),
      admissionId = crypto.randomUUID();
    const notification = {
      id: crypto.randomUUID(),
      type: "BOOKING_CONFIRMED",
      eventId,
      saleGeneration,
      admissionId,
      entryId: crypto.randomUUID(),
      bookingRequestId: crypto.randomUUID(),
      bookingId: crypto.randomUUID(),
    };
    const options = {
      eventId,
      saleGeneration,
      admissionId,
      origin: "https://api.example.test",
      key: { id: "edge1", secret: new Uint8Array(32).fill(4) },
      forward: vi.fn(async () =>
        Response.json({
          admissionId,
          bookingRequestId: notification.bookingRequestId,
          status: "CONFIRMED",
          result: notification,
        }),
      ),
    };
    expect(await reconcileAdmission(options)).toEqual(notification);
    options.forward.mockResolvedValueOnce(
      Response.json({
        admissionId,
        bookingRequestId: notification.bookingRequestId,
        status: "PENDING",
        result: null,
      }),
    );
    expect(await reconcileAdmission(options)).toBeNull();
    options.forward.mockResolvedValueOnce(
      Response.json({
        admissionId,
        bookingRequestId: notification.bookingRequestId,
        status: "CONFIRMED",
        result: { ...notification, eventId: crypto.randomUUID() },
      }),
    );
    expect(await reconcileAdmission(options)).toBeNull();
  });
});

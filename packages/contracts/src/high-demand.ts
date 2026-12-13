import { z } from "zod";

export const bookingModeSchema = z.enum(["DIRECT", "QUEUED"]);
export const queuePolicySchema = z.enum(["FIFO", "RANDOMIZED_PREQUEUE_FIFO"]);
export const saleStatusSchema = z.enum([
  "DRAFT",
  "WAITING_ROOM_OPEN",
  "SALE_OPEN",
  "PAUSED",
  "SOLD_OUT",
  "CLOSED",
]);
export const waitingRoomStateSchema = z.enum([
  "PREQUEUED",
  "WAITING",
  "ADMITTING",
  "ADMITTED",
  "PROCESSING",
  "CONFIRMED",
  "REJECTED",
]);
export const executionRequestStatusSchema = z.enum([
  "PENDING",
  "PROCESSING",
  "RETRY_PENDING",
  "CONFIRMED",
  "REJECTED",
]);

export const queueFailureCodeSchema = z.enum([
  "SALE_CLOSED",
  "SALE_GENERATION_MISMATCH",
  "INSUFFICIENT_SEATS",
  "EVENT_ALREADY_STARTED",
  "EVENT_NOT_FOUND",
  "USER_TICKET_LIMIT_EXCEEDED",
]);

export const queueErrorCodeSchema = z.enum([
  ...queueFailureCodeSchema.options,
  "WAITING_ROOM_REQUIRED",
  "WAITING_ROOM_NOT_OPEN",
  "SALE_NOT_OPEN",
  "SALE_PAUSED",
  "QUEUE_ENTRY_CONFLICT",
  "ADMISSION_CONFLICT",
  "RATE_LIMITED",
  "TURNSTILE_VERIFICATION_FAILED",
  "TEMPORARILY_UNAVAILABLE",
  "BOOKING_OUTCOME_PENDING",
]);

const saleIdentity = { eventId: z.uuid(), saleGeneration: z.uuid() };
const positiveInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const quantitySchema = z.number().int().min(1).max(1_000_000);
const batchSizeSchema = z.number().int().min(1).max(100);
const utcTimestampSchema = z.iso.datetime();
const updateVersionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

export const saleConfigSchema = z
  .strictObject({
    ...saleIdentity,
    bookingMode: bookingModeSchema,
    queuePolicy: queuePolicySchema,
    saleStatus: saleStatusSchema,
    waitingRoomOpensAt: utcTimestampSchema.nullable(),
    saleOpensAt: utcTimestampSchema.nullable(),
    saleClosesAt: utcTimestampSchema.nullable(),
    maxTicketsPerUser: quantitySchema,
    admissionBatchSize: batchSizeSchema,
  })
  .superRefine((sale, context) => {
    if (sale.bookingMode === "QUEUED" && !sale.saleOpensAt) {
      context.addIssue({
        code: "custom",
        path: ["saleOpensAt"],
        message: "A queued sale needs an opening time",
      });
    }
    if (sale.bookingMode === "QUEUED" && !sale.saleClosesAt) {
      context.addIssue({
        code: "custom",
        path: ["saleClosesAt"],
        message: "A queued sale needs a closing time",
      });
    }
    if (
      sale.saleOpensAt &&
      sale.saleClosesAt &&
      Date.parse(sale.saleOpensAt) >= Date.parse(sale.saleClosesAt)
    ) {
      context.addIssue({ code: "custom", path: ["saleClosesAt"], message: "Sale must close after it opens" });
    }
    if (
      sale.waitingRoomOpensAt &&
      (!sale.saleOpensAt || Date.parse(sale.waitingRoomOpensAt) > Date.parse(sale.saleOpensAt))
    ) {
      context.addIssue({
        code: "custom",
        path: ["waitingRoomOpensAt"],
        message: "Waiting room must open no later than the sale",
      });
    }
  });

export const saleTransitionNextConfigSchema = z.strictObject({
  saleGeneration: z.uuid(),
  bookingMode: bookingModeSchema,
  queuePolicy: queuePolicySchema,
  waitingRoomOpensAt: utcTimestampSchema.nullable(),
  saleOpensAt: utcTimestampSchema.nullable(),
  saleClosesAt: utcTimestampSchema.nullable(),
  maxTicketsPerUser: quantitySchema,
  admissionBatchSize: batchSizeSchema,
});
/** Admin draft configuration. The sale-generation is server-assigned on create. */
export const adminSaleUpsertSchema = z.strictObject({
  saleGeneration: z.uuid().optional(),
  bookingMode: bookingModeSchema,
  queuePolicy: queuePolicySchema,
  waitingRoomOpensAt: utcTimestampSchema.nullable(),
  saleOpensAt: utcTimestampSchema.nullable(),
  saleClosesAt: utcTimestampSchema.nullable(),
  maxTicketsPerUser: quantitySchema,
  admissionBatchSize: batchSizeSchema,
});

export const saleGenerationRequestSchema = z.strictObject({ saleGeneration: z.uuid() });

export const admissionSkipRequestSchema = z.strictObject({
  ...saleIdentity,
  skipUntilSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  cutoffVersion: updateVersionSchema,
});

export const queueMetricsSchema = z.strictObject({
  eventId: z.uuid(),
  saleGeneration: z.uuid().nullable(),
  saleStatus: saleStatusSchema.nullable(),
  capacity: z.number().int().min(0),
  availableSeats: z.number().int().min(0),
  admissionCursor: z.number().int().min(0),
  inventoryVersion: z.number().int().min(0),
  soldOutCutoff: z
    .strictObject({ sequenceNumber: z.number().int().min(0), version: z.number().int().min(1) })
    .nullable(),
  requests: z.strictObject({
    pending: z.number().int().min(0),
    processing: z.number().int().min(0),
    retryPending: z.number().int().min(0),
    confirmed: z.number().int().min(0),
    rejected: z.number().int().min(0),
  }),
  oldestUnresolvedSeconds: z.number().int().min(0).nullable(),
  retries: z.number().int().min(0),
  expiredLeases: z.number().int().min(0),
  admissionsLastMinute: z.number().int().min(0),
  completionsLastMinute: z.number().int().min(0),
  outboxBacklog: z.number().int().min(0),
  outboxOldestSeconds: z.number().int().min(0).nullable(),
  workerHealthy: z.boolean(),
  /** Unfenced generation-transition ID for the current sale, when one is draining. */
  transitionId: z.uuid().nullable(),
});

export const saleTransitionRequestSchema = z.strictObject({
  saleGeneration: z.uuid(),
  transitionId: z.uuid(),
  nextSale: saleTransitionNextConfigSchema,
});

export const waitingRoomJoinSchema = z.strictObject({
  quantity: quantitySchema,
  idempotencyKey: z.uuid(),
  turnstileToken: z.string().min(1).max(2048).optional(),
});

export const admissionRequestSchema = z.strictObject({
  ...saleIdentity,
  admissionId: z.uuid(),
  waitingEntryId: z.uuid(),
  userId: z.uuid(),
  sequenceNumber: positiveInteger,
  quantity: quantitySchema,
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export const admissionResponseSchema = z.strictObject({
  admissionId: z.uuid(),
  bookingRequestId: z.uuid(),
});

const waitingRoomIdentity = { ...saleIdentity, entryId: z.uuid(), requestedQuantity: quantitySchema };
const noOutcome = { bookingId: z.null(), failureCode: z.null() };
const confirmedOutcome = { bookingId: z.uuid(), failureCode: z.null(), pollAfterMs: z.null() };
const rejectedOutcome = { bookingId: z.null(), failureCode: queueFailureCodeSchema, pollAfterMs: z.null() };
const pollAfterMs = positiveInteger;

export const waitingRoomStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...waitingRoomIdentity,
    ...noOutcome,
    status: z.literal("PREQUEUED"),
    position: z.null(),
    bookingRequestId: z.null(),
    pollAfterMs,
  }),
  z.strictObject({
    ...waitingRoomIdentity,
    ...noOutcome,
    status: z.literal(["WAITING", "ADMITTING"]),
    position: positiveInteger.nullable(),
    bookingRequestId: z.null(),
    pollAfterMs,
  }),
  z.strictObject({
    ...waitingRoomIdentity,
    ...noOutcome,
    status: z.literal(["ADMITTED", "PROCESSING"]),
    position: z.null(),
    bookingRequestId: z.uuid(),
    pollAfterMs,
  }),
  z.strictObject({
    ...waitingRoomIdentity,
    ...confirmedOutcome,
    status: z.literal("CONFIRMED"),
    position: z.null(),
    bookingRequestId: z.uuid(),
  }),
  z.strictObject({
    ...waitingRoomIdentity,
    ...rejectedOutcome,
    status: z.literal("REJECTED"),
    position: z.null(),
    bookingRequestId: z.uuid().nullable(),
  }),
]);

const executionIdentity = { ...saleIdentity, bookingRequestId: z.uuid(), requestedQuantity: quantitySchema };

export const bookingRequestStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...executionIdentity,
    ...noOutcome,
    status: z.literal(["PENDING", "PROCESSING", "RETRY_PENDING"]),
    pollAfterMs,
  }),
  z.strictObject({ ...executionIdentity, ...confirmedOutcome, status: z.literal("CONFIRMED") }),
  z.strictObject({ ...executionIdentity, ...rejectedOutcome, status: z.literal("REJECTED") }),
]);

const outboxIdentity = { ...saleIdentity, id: z.uuid() };
const executionResultIdentity = {
  ...outboxIdentity,
  bookingRequestId: z.uuid(),
  entryId: z.uuid(),
  admissionId: z.uuid(),
};

export const queueResultNotificationSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...executionResultIdentity,
    type: z.literal("BOOKING_CONFIRMED"),
    bookingId: z.uuid(),
  }),
  z.strictObject({
    ...executionResultIdentity,
    type: z.literal("BOOKING_REJECTED"),
    failureCode: queueFailureCodeSchema,
  }),
  z.strictObject({
    ...outboxIdentity,
    type: z.literal(["SALE_PAUSED", "SALE_CLOSED"]),
    version: updateVersionSchema,
  }),
  z.strictObject({
    ...outboxIdentity,
    type: z.literal("INVENTORY_CHANGED"),
    version: updateVersionSchema,
    availableSeats: z.number().int().min(0).max(1_000_000),
    // Present only on the version that first records a sold-out cutoff:
    // waiting entries with a higher sequence were never admitted to PostgreSQL.
    soldOutCutoffSequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
]);

export type BookingMode = z.infer<typeof bookingModeSchema>;
export type QueuePolicy = z.infer<typeof queuePolicySchema>;
export type SaleStatus = z.infer<typeof saleStatusSchema>;
export type SaleConfig = z.infer<typeof saleConfigSchema>;
export type WaitingRoomState = z.infer<typeof waitingRoomStateSchema>;
export type WaitingRoomJoin = z.infer<typeof waitingRoomJoinSchema>;
export type WaitingRoomStatus = z.infer<typeof waitingRoomStatusSchema>;
export type AdmissionRequest = z.infer<typeof admissionRequestSchema>;
export type AdmissionResponse = z.infer<typeof admissionResponseSchema>;
export type ExecutionRequestStatus = z.infer<typeof executionRequestStatusSchema>;
export type BookingRequestStatus = z.infer<typeof bookingRequestStatusSchema>;
export type AdmissionSkipRequest = z.infer<typeof admissionSkipRequestSchema>;
export type AdminSaleUpsert = z.infer<typeof adminSaleUpsertSchema>;
export type QueueMetrics = z.infer<typeof queueMetricsSchema>;
export type QueueResultNotification = z.infer<typeof queueResultNotificationSchema>;
export type QueueErrorCode = z.infer<typeof queueErrorCodeSchema>;
export type QueueFailureCode = z.infer<typeof queueFailureCodeSchema>;

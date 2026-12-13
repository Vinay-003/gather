import { DurableObject } from "cloudflare:workers";
import { armAdmissionWakeup } from "./alarm.js";
import {
  type AdmissionRequest,
  admissionResponseSchema,
  type SaleConfig,
  saleConfigSchema,
  uuidSchema,
  type WaitingRoomStatus,
  waitingRoomJoinSchema,
  queueResultNotificationSchema,
  type QueueResultNotification,
} from "@gather/contracts";

export interface WaitingRoomEntryIdentity {
  eventId: string;
  saleGeneration: string;
  userId: string;
}

export interface WaitingRoomJoinInput extends WaitingRoomEntryIdentity {
  quantity: number;
  idempotencyKey: string;
}

type ExistingJoin = { kind: "entry"; entry: WaitingRoomStatus; created: boolean };
export type WaitingRoomJoinResult =
  | ExistingJoin
  | { kind: "conflict" | "sale_mismatch" | "sale_unavailable" | "quantity_limit" };
export type WaitingRoomFindResult =
  | ExistingJoin
  | { kind: "conflict" | "sale_mismatch" }
  | { kind: "missing" };

export interface AdmissionReadiness {
  backendHealthy: boolean;
  inventoryAvailable: boolean;
  maxOutstanding?: number;
}

export type PrepareAdmissionResult =
  | { kind: "prepared"; admission: AdmissionRequest }
  | { kind: "paused" | "empty" | "at_capacity" | "sale_mismatch" };

export interface AdmissionAcknowledgment {
  eventId: string;
  saleGeneration: string;
  admissionId: string;
  bookingRequestId: string;
}

export type AcknowledgeAdmissionResult = {
  kind: "acknowledged" | "not_found" | "conflict" | "sale_mismatch";
};

type EntryRow = {
  id: string;
  requested_quantity: number;
  sequence_number: number;
  status: "WAITING" | "ADMITTING" | "ADMITTED" | "CONFIRMED" | "REJECTED";
  booking_request_id: string | null;
  result_payload?: string | null;
};
type AdmissionRow = EntryRow & { user_id: string; payload_hash: string; admission_id: string | null };
type StateRow = { next_sequence: number; admission_cursor: number };

const encoder = new TextEncoder();
const maxSequence = Number.MAX_SAFE_INTEGER;
const defaultMaxOutstanding = 10;

export function waitingRoomName(eventId: string, saleGeneration: string): string {
  return `${eventId.toLowerCase()}:${saleGeneration.toLowerCase()}`;
}

function normalizeIdentity(identity: WaitingRoomEntryIdentity): WaitingRoomEntryIdentity | null {
  const eventId = uuidSchema.safeParse(identity?.eventId);
  const saleGeneration = uuidSchema.safeParse(identity?.saleGeneration);
  const userId = uuidSchema.safeParse(identity?.userId);
  return eventId.success && saleGeneration.success && userId.success
    ? {
        eventId: eventId.data.toLowerCase(),
        saleGeneration: saleGeneration.data.toLowerCase(),
        userId: userId.data.toLowerCase(),
      }
    : null;
}

function normalizeJoin(input: WaitingRoomJoinInput): WaitingRoomJoinInput | null {
  const identity = normalizeIdentity(input);
  const payload = waitingRoomJoinSchema.safeParse({
    quantity: input?.quantity,
    idempotencyKey: input?.idempotencyKey,
  });
  return identity && payload.success
    ? {
        ...identity,
        quantity: payload.data.quantity,
        idempotencyKey: payload.data.idempotencyKey.toLowerCase(),
      }
    : null;
}

export function saleAcceptsJoins(sale: SaleConfig, now: number): boolean {
  if (
    sale.bookingMode !== "QUEUED" ||
    sale.queuePolicy !== "FIFO" ||
    !sale.saleOpensAt ||
    !sale.saleClosesAt
  ) {
    return false;
  }
  const saleOpens = Date.parse(sale.saleOpensAt);
  const saleCloses = Date.parse(sale.saleClosesAt);
  if (sale.saleStatus === "SALE_OPEN") return now >= saleOpens && now < saleCloses;
  if (sale.saleStatus !== "WAITING_ROOM_OPEN" || !sale.waitingRoomOpensAt) return false;
  return now >= Date.parse(sale.waitingRoomOpensAt) && now < saleOpens;
}

async function hashPayload(input: WaitingRoomJoinInput): Promise<string> {
  const payload = JSON.stringify([input.eventId, input.saleGeneration, input.userId, input.quantity]);
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(payload));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Internal RPC object. Only trusted Worker handlers may supply authoritative sale data. */
export class WaitingRoom extends DurableObject {
  #admissionAlarmEnabled: boolean;
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#admissionAlarmEnabled =
      (env as Cloudflare.Env & { ADMISSION_ALARM_ENABLED?: string }).ADMISSION_ALARM_ENABLED === "true";
    ctx.storage.transactionSync(() => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS admission_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          next_sequence INTEGER NOT NULL CHECK (next_sequence >= 1),
          admission_cursor INTEGER NOT NULL DEFAULT 0 CHECK (admission_cursor >= 0)
        );
        INSERT OR IGNORE INTO admission_state (id, next_sequence) VALUES (1, 1);
        CREATE TABLE IF NOT EXISTS waiting_entries (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE,
          sequence_number INTEGER NOT NULL UNIQUE CHECK (sequence_number >= 1),
          idempotency_key TEXT NOT NULL,
          requested_quantity INTEGER NOT NULL CHECK (requested_quantity BETWEEN 1 AND 1000000),
          payload_hash TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'WAITING'
            CHECK (status IN ('PREQUEUED', 'WAITING', 'ADMITTING', 'ADMITTED', 'PROCESSING', 'CONFIRMED', 'REJECTED')),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admission_deliveries (
          admission_id TEXT PRIMARY KEY,
          waiting_entry_id TEXT NOT NULL UNIQUE REFERENCES waiting_entries(id),
          booking_request_id TEXT UNIQUE,
          prepared_at INTEGER NOT NULL,
          acknowledged_at INTEGER,
          CHECK ((booking_request_id IS NULL) = (acknowledged_at IS NULL))
        );
        CREATE INDEX IF NOT EXISTS waiting_entries_outstanding_idx
          ON waiting_entries(sequence_number)
          WHERE status IN ('ADMITTING', 'ADMITTED', 'PROCESSING');
        CREATE TABLE IF NOT EXISTS result_receipts (
          id TEXT PRIMARY KEY, entry_id TEXT NOT NULL UNIQUE REFERENCES waiting_entries(id), payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS result_nonces (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS transition_fence (
          id INTEGER PRIMARY KEY CHECK (id = 1), transition_id TEXT NOT NULL
        );
      `);
    });
  }

  #matchesObject(identity: WaitingRoomEntryIdentity): boolean {
    return this.ctx.id.name === waitingRoomName(identity.eventId, identity.saleGeneration);
  }

  /** Trusted internal RPC only; persist the fence only after all entries are terminal. */
  async fenceForTransition(input: { eventId: string; saleGeneration: string; transitionId: string }) {
    const eventId = uuidSchema.safeParse(input?.eventId);
    const generation = uuidSchema.safeParse(input?.saleGeneration);
    const transition = uuidSchema.safeParse(input?.transitionId);
    if (
      !eventId.success ||
      !generation.success ||
      !transition.success ||
      this.ctx.id.name !== waitingRoomName(eventId.data, generation.data)
    )
      return { kind: "conflict" as const };
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const previous = sql
        .exec<{ transition_id: string }>("SELECT transition_id FROM transition_fence WHERE id=1")
        .toArray()[0];
      const transitionId = transition.data.toLowerCase();
      if (previous && previous.transition_id !== transitionId) return { kind: "conflict" as const };
      const unresolved = sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM waiting_entries WHERE status NOT IN ('CONFIRMED','REJECTED')",
        )
        .one().count;
      if (unresolved > 0) return { kind: "draining" as const, unresolved };
      if (!previous) sql.exec("INSERT INTO transition_fence(id,transition_id) VALUES(1,?)", transitionId);
      return { kind: "fenced" as const, unresolved };
    });
    if (result.kind === "fenced") await this.ctx.storage.sync();
    return result;
  }

  #fenced(): boolean {
    return this.ctx.storage.sql.exec("SELECT id FROM transition_fence WHERE id=1").toArray().length > 0;
  }

  #rowFor(userId: string): EntryRow | undefined {
    return this.ctx.storage.sql
      .exec<EntryRow>(
        `SELECT w.id, w.requested_quantity, w.sequence_number, w.status, d.booking_request_id, r.payload AS result_payload
         FROM waiting_entries w LEFT JOIN admission_deliveries d ON d.waiting_entry_id = w.id
         LEFT JOIN result_receipts r ON r.entry_id = w.id
         WHERE w.user_id = ?`,
        userId,
      )
      .toArray()[0];
  }

  #state(): StateRow {
    return this.ctx.storage.sql
      .exec<StateRow>("SELECT next_sequence, admission_cursor FROM admission_state WHERE id = 1")
      .one();
  }

  #status(identity: WaitingRoomEntryIdentity, row: EntryRow): WaitingRoomStatus {
    if ((row.status === "CONFIRMED" || row.status === "REJECTED") && row.result_payload) {
      const result = queueResultNotificationSchema.parse(JSON.parse(row.result_payload));
      if (result.type !== "BOOKING_CONFIRMED" && result.type !== "BOOKING_REJECTED")
        throw new Error("Invalid result receipt");
      const base = {
        eventId: identity.eventId,
        saleGeneration: identity.saleGeneration,
        entryId: row.id,
        requestedQuantity: row.requested_quantity,
        position: null,
        bookingRequestId: result.bookingRequestId,
        pollAfterMs: null,
      };
      return result.type === "BOOKING_CONFIRMED"
        ? { ...base, status: "CONFIRMED", bookingId: result.bookingId, failureCode: null }
        : { ...base, status: "REJECTED", bookingId: null, failureCode: result.failureCode };
    }
    const position = Math.max(1, row.sequence_number - this.#state().admission_cursor);
    const base = {
      eventId: identity.eventId,
      saleGeneration: identity.saleGeneration,
      entryId: row.id,
      requestedQuantity: row.requested_quantity,
      bookingId: null,
      failureCode: null,
      pollAfterMs: position <= 10 ? 15_000 : 30_000,
    };
    if (row.status === "ADMITTED" && row.booking_request_id) {
      return { ...base, status: "ADMITTED", position: null, bookingRequestId: row.booking_request_id };
    }
    if (row.status === "WAITING" || row.status === "ADMITTING") {
      return { ...base, status: row.status, position, bookingRequestId: null };
    }
    throw new Error("Waiting-room entry has an unsupported admission state");
  }

  /** Invoked only after the gateway verifies the signature and timestamp. */
  async receiveResult(
    raw: QueueResultNotification,
    nonce: string,
    timestamp: number,
  ): Promise<{ kind: "applied" | "duplicate" | "replay" | "conflict" }> {
    const parsed = queueResultNotificationSchema.safeParse(raw);
    if (
      !parsed.success ||
      !uuidSchema.safeParse(nonce).success ||
      !Number.isSafeInteger(timestamp) ||
      Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 60 ||
      this.ctx.id.name !== waitingRoomName(parsed.data.eventId, parsed.data.saleGeneration)
    )
      return { kind: "conflict" };
    const result = parsed.data;
    if (result.type !== "BOOKING_CONFIRMED" && result.type !== "BOOKING_REJECTED")
      return { kind: "conflict" };
    const payload = JSON.stringify(result);
    const outcome = this.ctx.storage.transactionSync(
      (): { kind: "applied" | "duplicate" | "replay" | "conflict" } => {
        const sql = this.ctx.storage.sql;
        sql.exec(
          "DELETE FROM result_nonces WHERE nonce IN (SELECT nonce FROM result_nonces WHERE expires_at < ? LIMIT 100)",
          Date.now(),
        );
        if (sql.exec("SELECT nonce FROM result_nonces WHERE nonce=?", nonce).toArray().length)
          return { kind: "replay" };
        sql.exec("INSERT INTO result_nonces(nonce,expires_at) VALUES(?,?)", nonce, (timestamp + 121) * 1000);
        const existing = sql
          .exec<{ payload: string }>("SELECT payload FROM result_receipts WHERE id=?", result.id)
          .toArray()[0];
        if (existing) return { kind: existing.payload === payload ? "duplicate" : "conflict" };
        const row = sql
          .exec<{ status: string; booking_request_id: string | null; sequence_number: number }>(
            `SELECT w.status,w.sequence_number,d.booking_request_id FROM waiting_entries w JOIN admission_deliveries d ON d.waiting_entry_id=w.id WHERE w.id=? AND d.admission_id=?`,
            result.entryId,
            result.admissionId,
          )
          .toArray()[0];
        if (
          !row ||
          (row.status !== "ADMITTING" && row.status !== "ADMITTED") ||
          (row.booking_request_id && row.booking_request_id !== result.bookingRequestId)
        )
          return { kind: "conflict" };
        if (row.status === "ADMITTING") {
          if (
            row.sequence_number !== this.#state().admission_cursor + 1 ||
            sql
              .exec("SELECT 1 FROM admission_deliveries WHERE booking_request_id=?", result.bookingRequestId)
              .toArray().length
          )
            return { kind: "conflict" };
          sql.exec(
            "UPDATE admission_deliveries SET booking_request_id=?, acknowledged_at=? WHERE admission_id=?",
            result.bookingRequestId,
            Date.now(),
            result.admissionId,
          );
          sql.exec("UPDATE admission_state SET admission_cursor=? WHERE id=1", row.sequence_number);
        }
        sql.exec(
          "INSERT INTO result_receipts(id,entry_id,payload) VALUES(?,?,?)",
          result.id,
          result.entryId,
          payload,
        );
        sql.exec(
          "UPDATE waiting_entries SET status=?, updated_at=? WHERE id=?",
          result.type === "BOOKING_CONFIRMED" ? "CONFIRMED" : "REJECTED",
          Date.now(),
          result.entryId,
        );
        return { kind: "applied" };
      },
    );
    await this.ctx.storage.sync();
    return outcome;
  }

  getEntry(input: WaitingRoomEntryIdentity): WaitingRoomStatus | null {
    const identity = normalizeIdentity(input);
    if (!identity || !this.#matchesObject(identity)) return null;
    const row = this.#rowFor(identity.userId);
    return row ? this.#status(identity, row) : null;
  }

  findJoin(input: WaitingRoomJoinInput): WaitingRoomFindResult {
    const intent = normalizeJoin(input);
    if (!intent || !this.#matchesObject(intent)) return { kind: "sale_mismatch" };
    const row = this.#rowFor(intent.userId);
    if (!row) return { kind: "missing" };
    if (row.requested_quantity !== intent.quantity) return { kind: "conflict" };
    return { kind: "entry", entry: this.#status(intent, row), created: false };
  }

  async join(input: WaitingRoomJoinInput, sale: SaleConfig): Promise<WaitingRoomJoinResult> {
    const intent = normalizeJoin(input);
    const config = saleConfigSchema.safeParse(sale);
    if (
      !intent ||
      !this.#matchesObject(intent) ||
      !config.success ||
      waitingRoomName(config.data.eventId, config.data.saleGeneration) !==
        waitingRoomName(intent.eventId, intent.saleGeneration)
    )
      return { kind: "sale_mismatch" };
    // Hash before opening the synchronous SQLite transaction.
    const hash = await hashPayload(intent);
    // Arm first; if process termination follows before SQLite commits, the
    // alarm is harmless. The opposite ordering could strand an accepted entry.
    await armAdmissionWakeup(this.ctx.storage, this.#admissionAlarmEnabled, Date.now() + 60_000);
    const result = this.ctx.storage.transactionSync<WaitingRoomJoinResult>(() => {
      const existing = this.findJoin(intent);
      if (existing.kind !== "missing") return existing;

      if (this.#fenced()) return { kind: "sale_unavailable" };

      const now = Date.now();
      if (!saleAcceptsJoins(config.data, now)) return { kind: "sale_unavailable" };
      if (intent.quantity > config.data.maxTicketsPerUser) return { kind: "quantity_limit" };
      const { next_sequence } = this.#state();
      // Reserve the top value for the durable next pointer.
      if (next_sequence >= maxSequence) return { kind: "sale_unavailable" };
      const id = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        `INSERT INTO waiting_entries (
           id, user_id, sequence_number, idempotency_key, requested_quantity, payload_hash, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        intent.userId,
        next_sequence,
        intent.idempotencyKey,
        intent.quantity,
        hash,
        now,
        now,
      );
      this.ctx.storage.sql.exec(
        "UPDATE admission_state SET next_sequence = ? WHERE id = 1",
        next_sequence + 1,
      );
      return {
        kind: "entry",
        created: true,
        entry: this.#status(intent, {
          id,
          requested_quantity: intent.quantity,
          sequence_number: next_sequence,
          status: "WAITING",
          booking_request_id: null,
        }),
      };
    });
    if (result.kind === "entry" && result.created) await this.ctx.storage.sync();
    return result;
  }

  /** Advisory wake only. Delivery remains fail-closed until trusted scheduling is wired. */
  async alarm(): Promise<void> {
    // Cloudflare clears the one-shot alarm before invoking this handler.
    // Do not poll or re-arm without a verified sale, worker readiness and fence.
  }

  // Internal scaffolding. The eventual scheduler must establish readiness
  // from trusted backends and deliver through the signed admission protocol.
  async prepareAdmission(sale: SaleConfig, readiness: AdmissionReadiness): Promise<PrepareAdmissionResult> {
    const parsed = saleConfigSchema.safeParse(sale);
    if (
      !parsed.success ||
      this.ctx.id.name !== waitingRoomName(parsed.data.eventId, parsed.data.saleGeneration)
    ) {
      return { kind: "sale_mismatch" };
    }
    const config = parsed.data;
    const limit = readiness?.maxOutstanding ?? defaultMaxOutstanding;
    const result = this.ctx.storage.transactionSync<PrepareAdmissionResult>(() => {
      const now = Date.now();
      const sequence = this.#state().admission_cursor + 1;
      const head = this.ctx.storage.sql
        .exec<AdmissionRow>(
          `SELECT w.id, w.user_id, w.requested_quantity, w.sequence_number, w.payload_hash, w.status,
                d.admission_id, d.booking_request_id
         FROM waiting_entries w LEFT JOIN admission_deliveries d ON d.waiting_entry_id = w.id
         WHERE w.sequence_number = ?`,
          sequence,
        )
        .toArray()[0];
      const canPrepare =
        !this.#fenced() &&
        readiness?.backendHealthy === true &&
        readiness.inventoryAvailable === true &&
        Number.isInteger(limit) &&
        limit >= 1 &&
        limit <= 100 &&
        config.saleStatus === "SALE_OPEN" &&
        saleAcceptsJoins(config, now);
      if (!head) return { kind: canPrepare ? "empty" : "paused" };
      let admissionId = head.admission_id;
      if (head.status === "WAITING" && !admissionId) {
        if (!canPrepare) return { kind: "paused" };
        const outstanding = this.ctx.storage.sql
          .exec<{ count: number }>(
            `SELECT COUNT(*) AS count FROM (
             SELECT sequence_number FROM waiting_entries
             WHERE status IN ('ADMITTING', 'ADMITTED', 'PROCESSING') LIMIT ?
           )`,
            limit,
          )
          .one().count;
        if (outstanding >= limit) return { kind: "at_capacity" };
        admissionId = crypto.randomUUID();
        this.ctx.storage.sql.exec(
          "INSERT INTO admission_deliveries (admission_id, waiting_entry_id, prepared_at) VALUES (?, ?, ?)",
          admissionId,
          head.id,
          now,
        );
        this.ctx.storage.sql.exec(
          "UPDATE waiting_entries SET status = 'ADMITTING', updated_at = ? WHERE id = ?",
          now,
          head.id,
        );
      } else if (head.status !== "ADMITTING" || !admissionId || head.booking_request_id) {
        throw new Error("Waiting-room admission cursor does not point to an unresolved head");
      }

      return {
        kind: "prepared",
        admission: {
          eventId: config.eventId.toLowerCase(),
          saleGeneration: config.saleGeneration.toLowerCase(),
          admissionId,
          waitingEntryId: head.id,
          userId: head.user_id,
          sequenceNumber: sequence,
          quantity: head.requested_quantity,
          payloadHash: head.payload_hash,
        },
      };
    });
    if (result.kind === "prepared") await this.ctx.storage.sync();
    return result;
  }

  /** Call only after the backend durably acknowledges this exact admission. */
  async acknowledgeAdmission(input: AdmissionAcknowledgment): Promise<AcknowledgeAdmissionResult> {
    const eventId = uuidSchema.safeParse(input?.eventId);
    const generation = uuidSchema.safeParse(input?.saleGeneration);
    if (
      !eventId.success ||
      !generation.success ||
      this.ctx.id.name !== waitingRoomName(eventId.data, generation.data)
    ) {
      return { kind: "sale_mismatch" };
    }
    const response = admissionResponseSchema.safeParse({
      admissionId: input?.admissionId,
      bookingRequestId: input?.bookingRequestId,
    });
    if (!response.success) return { kind: "conflict" };
    const admissionId = response.data.admissionId.toLowerCase();
    const requestId = response.data.bookingRequestId.toLowerCase();

    const result = this.ctx.storage.transactionSync<AcknowledgeAdmissionResult>(() => {
      const head = this.ctx.storage.sql
        .exec<{
          id: string;
          sequence_number: number;
          status: string;
          booking_request_id: string | null;
        }>(
          `SELECT w.id, w.sequence_number, w.status, d.booking_request_id
         FROM admission_deliveries d JOIN waiting_entries w ON w.id = d.waiting_entry_id
         WHERE d.admission_id = ?`,
          admissionId,
        )
        .toArray()[0];
      if (!head) return { kind: "not_found" };
      if (head.booking_request_id) {
        return { kind: head.booking_request_id === requestId ? "acknowledged" : "conflict" };
      }
      if (head.status !== "ADMITTING" || head.sequence_number !== this.#state().admission_cursor + 1) {
        return { kind: "conflict" };
      }
      const duplicate = this.ctx.storage.sql
        .exec("SELECT 1 FROM admission_deliveries WHERE booking_request_id = ?", requestId)
        .toArray()[0];
      if (duplicate) return { kind: "conflict" };

      const now = Date.now();
      this.ctx.storage.sql.exec(
        "UPDATE admission_deliveries SET booking_request_id = ?, acknowledged_at = ? WHERE admission_id = ?",
        requestId,
        now,
        admissionId,
      );
      this.ctx.storage.sql.exec(
        "UPDATE waiting_entries SET status = 'ADMITTED', updated_at = ? WHERE id = ?",
        now,
        head.id,
      );
      this.ctx.storage.sql.exec(
        "UPDATE admission_state SET admission_cursor = ? WHERE id = 1",
        head.sequence_number,
      );
      return { kind: "acknowledged" };
    });
    if (result.kind === "acknowledged") await this.ctx.storage.sync();
    return result;
  }
}

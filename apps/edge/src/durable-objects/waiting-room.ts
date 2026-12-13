import { DurableObject } from "cloudflare:workers";
import { armAdmissionWakeup } from "./alarm.js";
import { deliverNextAdmission } from "./admission-delivery.js";
import { pumpAdmissions } from "./admission-pump.js";
import { fetchSaleAuthority } from "./sale-authority.js";
import { reconcileAdmission } from "./reconciliation.js";
import { reportAdmissionSkip } from "./admission-skip.js";
import { parseInternalKey } from "./transition-coordinator.js";
import {
  type AdmissionRequest,
  type InternalSigningKey,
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
  /** Signed authority says this sale is PAUSED only so accepted entries can drain. */
  transitionDraining?: boolean;
  maxOutstanding?: number;
  /** Versioned inventory state from the signed authority snapshot, when present. */
  inventoryVersion?: number;
  availableSeats?: number;
  soldOutCutoff?: { sequenceNumber: number; version: number } | null;
}

export type PrepareAdmissionResult =
  | { kind: "prepared"; admission: AdmissionRequest }
  | { kind: "paused" | "empty" | "at_capacity" | "sale_mismatch" | "sold_out" };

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
  derived_cutoff_version?: number | null;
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
  #admissionOrigin: string | undefined;
  #admissionKey: ReturnType<typeof parseInternalKey>;
  #admissionLocal: boolean;
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    const alarmEnv = env as Cloudflare.Env & {
      ADMISSION_ALARM_ENABLED?: string;
      BACKEND_ORIGIN?: string;
      INTERNAL_ADMISSION_KEYS?: string;
      LOCAL_DEVELOPMENT?: string;
    };
    this.#admissionAlarmEnabled = alarmEnv.ADMISSION_ALARM_ENABLED === "true";
    this.#admissionOrigin = alarmEnv.BACKEND_ORIGIN;
    this.#admissionLocal = alarmEnv.LOCAL_DEVELOPMENT === "true";
    const parsedKeys = alarmEnv.INTERNAL_ADMISSION_KEYS?.split(",").map(parseInternalKey) ?? [];
    this.#admissionKey =
      parsedKeys.length > 0 && parsedKeys.every((key) => key !== null) ? (parsedKeys[0] ?? null) : null;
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
        CREATE TABLE IF NOT EXISTS sale_notifications (
          id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, payload TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS reconciliation_checks (
          admission_id TEXT PRIMARY KEY, checked_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transition_fence (
          id INTEGER PRIMARY KEY CHECK (id = 1), transition_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS transition_drain_intent (
          id INTEGER PRIMARY KEY CHECK (id = 1), transition_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sold_out_rejections (
          entry_id TEXT PRIMARY KEY REFERENCES waiting_entries(id),
          cutoff_version INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS admission_skip_reports (
          id INTEGER PRIMARY KEY CHECK(id=1), reported_until INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO admission_skip_reports(id, reported_until) VALUES(1, 0);
        CREATE TABLE IF NOT EXISTS pending_sold_out_grant (
          id INTEGER PRIMARY KEY CHECK(id=1), cutoff_sequence INTEGER NOT NULL,
          cutoff_version INTEGER NOT NULL, until_sequence INTEGER NOT NULL
        );
      `);
    });
  }

  #matchesObject(identity: WaitingRoomEntryIdentity): boolean {
    return this.ctx.id.name === waitingRoomName(identity.eventId, identity.saleGeneration);
  }

  #drainIntent(): string | null {
    return (
      this.ctx.storage.sql
        .exec<{ transition_id: string }>("SELECT transition_id FROM transition_drain_intent WHERE id=1")
        .toArray()[0]?.transition_id ?? null
    );
  }

  /** Active sold-out cutoff from the latest inventory version, if any. */
  #cutoff(): { sequence: number; version: number } | null {
    const row = this.ctx.storage.sql
      .exec<{ payload: string }>("SELECT payload FROM sale_notifications WHERE id=1")
      .toArray()[0];
    if (!row) return null;
    const parsed = queueResultNotificationSchema.safeParse(JSON.parse(row.payload));
    if (
      !parsed.success ||
      parsed.data.type !== "INVENTORY_CHANGED" ||
      parsed.data.availableSeats !== 0 ||
      parsed.data.soldOutCutoffSequence === undefined
    )
      return null;
    return { sequence: parsed.data.soldOutCutoffSequence, version: parsed.data.version };
  }

  /**
   * Persists terminal sold-out rejections for waiting entries beyond the
   * active cutoff, in bounded batches. Only runs while the cutoff is the
   * latest applied inventory version: a restock superseding it stops further
   * materialization, so entries not yet materialized retain their priority,
   * while materialized entries stay REJECTED forever. Caller must be inside
   * a transactionSync.
   */
  #materializeCutoffBatch(cutoff: { sequence: number; version: number; until: number }): number {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{ id: string; sequence_number: number }>(
        "SELECT id,sequence_number FROM waiting_entries WHERE status='WAITING' AND sequence_number>? AND sequence_number<=? ORDER BY sequence_number",
        cutoff.sequence,
        cutoff.until,
      )
      .toArray();
    const now = Date.now();
    for (const row of rows) {
      sql.exec(
        "INSERT INTO sold_out_rejections(entry_id,cutoff_version,created_at) VALUES(?,?,?) ON CONFLICT(entry_id) DO NOTHING",
        row.id,
        cutoff.version,
        now,
      );
      sql.exec(
        "UPDATE waiting_entries SET status='REJECTED',updated_at=? WHERE id=? AND status='WAITING'",
        now,
        row.id,
      );
    }
    return rows.length;
  }

  #maxMaterializedSkip(): { sequence: number; version: number } | null {
    const row = this.ctx.storage.sql
      .exec<{ sequence_number: number; cutoff_version: number }>(
        `SELECT w.sequence_number,s.cutoff_version FROM sold_out_rejections s
         JOIN waiting_entries w ON w.id=s.entry_id ORDER BY w.sequence_number DESC LIMIT 1`,
      )
      .toArray()[0];
    return row ? { sequence: row.sequence_number, version: row.cutoff_version } : null;
  }

  #earlierUnresolvedExists(sequence: number): boolean {
    return (
      this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM waiting_entries WHERE sequence_number<? AND status NOT IN ('CONFIRMED','REJECTED') LIMIT 1",
          sequence,
        )
        .toArray().length > 0
    );
  }

  /**
   * Applies a signed authority inventory snapshot under the same monotonic
   * version guard as notifications. A snapshot older than an applied
   * notification (or one describing the same version) changes nothing, so a
   * stale sold-out cutoff can never override a newer restock.
   */
  #applyAuthoritySnapshot(readiness: AdmissionReadiness): void {
    const version = readiness?.inventoryVersion;
    if (!Number.isSafeInteger(version) || (version as number) < 1 || (version as number) > 999_999_999_999)
      return;
    const sql = this.ctx.storage.sql;
    const previous = sql
      .exec<{ version: number }>("SELECT version FROM sale_notifications WHERE id=1")
      .toArray()[0];
    if (previous && (version as number) <= previous.version) return;
    const name = this.ctx.id.name ?? "";
    const [eventId, saleGeneration] = name.split(":");
    const payload = {
      id: `00000000-0000-4000-8000-${String(version).padStart(12, "0")}`,
      eventId,
      saleGeneration,
      type: "INVENTORY_CHANGED",
      version,
      availableSeats:
        readiness.availableSeats ??
        (readiness.inventoryAvailable ? 1 : readiness.soldOutCutoff?.sequenceNumber === 0 ? 0 : 1),
      ...(readiness.soldOutCutoff ? { soldOutCutoffSequence: readiness.soldOutCutoff.sequenceNumber } : {}),
    };
    // availableSeats must be exactly 0 for a cutoff snapshot.
    if (readiness.soldOutCutoff) payload.availableSeats = 0;
    sql.exec(
      "INSERT INTO sale_notifications(id,version,payload) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,payload=excluded.payload",
      version,
      JSON.stringify(payload),
    );
  }

  #unresolvedCount(): number {
    return this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM waiting_entries WHERE status NOT IN ('CONFIRMED','REJECTED')",
      )
      .one().count;
  }

  /**
   * Trusted internal RPC only. Persist the intent to drain accepted entries
   * before the coordinator pumps them; new joins stop immediately while
   * replay of an accepted entry still returns its position. The irreversible
   * fence is still only persisted by fenceForTransition at zero unresolved.
   */
  async beginTransitionDrain(input: { eventId: string; saleGeneration: string; transitionId: string }) {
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
    const transitionId = transition.data.toLowerCase();
    // Arm first, as in join: a wakeup for work that never persisted is harmless.
    await armAdmissionWakeup(this.ctx.storage, this.#admissionAlarmEnabled, Date.now() + 1_000);
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const intent = this.#drainIntent();
      if (intent && intent !== transitionId) return { kind: "conflict" as const };
      const fence = sql
        .exec<{ transition_id: string }>("SELECT transition_id FROM transition_fence WHERE id=1")
        .toArray()[0];
      if (fence && fence.transition_id !== transitionId) return { kind: "conflict" as const };
      const unresolved = this.#unresolvedCount();
      if (fence) return { kind: "fenced" as const, unresolved };
      if (!intent)
        sql.exec("INSERT INTO transition_drain_intent(id,transition_id) VALUES(1,?)", transitionId);
      return { kind: "draining" as const, unresolved };
    });
    if (result.kind !== "conflict") await this.ctx.storage.sync();
    return result;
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
      const intent = this.#drainIntent();
      if (intent && intent !== transitionId) return { kind: "conflict" as const };
      // Each fence attempt materializes one bounded batch first, so a
      // generation with unmaterialized sold-out entries can never be
      // falsely declared drained.
      const unresolved = this.#unresolvedCount();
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
        `SELECT w.id, w.requested_quantity, w.sequence_number, w.status, d.booking_request_id, r.payload AS result_payload,
                s.cutoff_version AS derived_cutoff_version
         FROM waiting_entries w LEFT JOIN admission_deliveries d ON d.waiting_entry_id = w.id
         LEFT JOIN result_receipts r ON r.entry_id = w.id
         LEFT JOIN sold_out_rejections s ON s.entry_id = w.id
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
    // Persisted sold-out materialization is terminal in its own right: it has
    // no booking request and must survive later restocks and eviction.
    if (row.status === "REJECTED" && row.derived_cutoff_version != null) {
      return {
        eventId: identity.eventId,
        saleGeneration: identity.saleGeneration,
        entryId: row.id,
        requestedQuantity: row.requested_quantity,
        status: "REJECTED",
        failureCode: "INSUFFICIENT_SEATS",
        bookingId: null,
        bookingRequestId: null,
        position: null,
        pollAfterMs: null,
      };
    }
    // Position counts entries still awaiting admission ahead of this one
    // (admitted/processing entries and terminal materialized rejections no
    // longer occupy a queue position).
    const position =
      this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM waiting_entries WHERE sequence_number<? AND status IN ('WAITING','ADMITTING')",
          row.sequence_number,
        )
        .one().count + 1;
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
    if (result.type === "INVENTORY_CHANGED") {
      await armAdmissionWakeup(this.ctx.storage, this.#admissionAlarmEnabled, Date.now() + 5_000);
      const outcome = this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql;
        sql.exec(
          "DELETE FROM result_nonces WHERE nonce IN (SELECT nonce FROM result_nonces WHERE expires_at < ? LIMIT 100)",
          Date.now(),
        );
        if (sql.exec("SELECT nonce FROM result_nonces WHERE nonce=?", nonce).toArray().length)
          return { kind: "replay" as const };
        sql.exec("INSERT INTO result_nonces(nonce,expires_at) VALUES(?,?)", nonce, (timestamp + 121) * 1000);
        const previous = sql
          .exec<{ version: number; payload: string }>(
            "SELECT version,payload FROM sale_notifications WHERE id=1",
          )
          .toArray()[0];
        const payload = JSON.stringify(result);
        if (previous && result.version < previous.version) return { kind: "duplicate" as const };
        // One payload exists per inventory version in PostgreSQL; an equal
        // version arriving again (including one first applied from a signed
        // authority snapshot) is a duplicate delivery, never a rollback.
        if (previous && result.version === previous.version) return { kind: "duplicate" as const };
        sql.exec(
          "INSERT INTO sale_notifications(id,version,payload) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version,payload=excluded.payload",
          result.version,
          payload,
        );
        // If this version is a sold-out cutoff, terminally materialize the
        // first bounded batch now; the alarm continues remaining batches.
        return { kind: "applied" as const };
      });
      await this.ctx.storage.sync();
      return outcome;
    }
    if (result.type !== "BOOKING_CONFIRMED" && result.type !== "BOOKING_REJECTED")
      return { kind: "conflict" };
    const payload = JSON.stringify(result);
    // A terminal result frees outstanding capacity; wake the pump after it.
    await armAdmissionWakeup(this.ctx.storage, this.#admissionAlarmEnabled, Date.now() + 5_000);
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
            this.#earlierUnresolvedExists(row.sequence_number) ||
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
    await armAdmissionWakeup(this.ctx.storage, this.#admissionAlarmEnabled, Date.now() + 5_000);
    const result = this.ctx.storage.transactionSync<WaitingRoomJoinResult>(() => {
      const existing = this.findJoin(intent);
      if (existing.kind !== "missing") return existing;

      if (this.#fenced() || this.#drainIntent()) return { kind: "sale_unavailable" };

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

  /**
   * Bounded admission pump. Cloudflare clears the one-shot alarm before
   * invoking this handler, so unfinished work re-arms explicitly: sooner for
   * at-capacity/bounded batches, slower for uncertain deliveries, and never
   * for an empty or paused room. Any missing or invalid configuration is
   * fail-closed and simply does not deliver.
   */
  async alarm(): Promise<void> {
    if (!this.#admissionAlarmEnabled) return;
    if (this.#fenced()) return;
    const origin = this.#admissionOrigin;
    const key = this.#admissionKey;
    if (!origin || !key) return;
    const [eventId, saleGeneration] = (this.ctx.id.name ?? "").split(":");
    if (!eventId || !saleGeneration) return;
    if (!uuidSchema.safeParse(eventId).success || !uuidSchema.safeParse(saleGeneration).success) return;
    const room = {
      prepareAdmission: (sale: SaleConfig, readiness: AdmissionReadiness) =>
        this.prepareAdmission(sale, readiness),
      acknowledgeAdmission: (ack: AdmissionAcknowledgment) => this.acknowledgeAdmission(ack),
    };
    try {
      await this.reconcilePending(
        eventId,
        saleGeneration,
        origin,
        key,
        (request) => fetch(request),
        this.#admissionLocal,
      );
      await this.authorizeSoldOutBatch(eventId, saleGeneration, origin, key, (request) => fetch(request));
      const outcome = await pumpAdmissions({
        fetchAuthority: () =>
          fetchSaleAuthority({
            eventId,
            saleGeneration,
            origin,
            key,
            forward: (request) => fetch(request),
            local: this.#admissionLocal,
          }),
        deliver: ({ sale, readiness }) =>
          deliverNextAdmission({
            room,
            sale,
            readiness,
            origin,
            key,
            forward: (request) => fetch(request),
            local: this.#admissionLocal,
          }),
      });
      const cutoff = this.#cutoff();
      const moreMaterialization =
        cutoff !== null &&
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM waiting_entries WHERE status='WAITING' AND sequence_number>? LIMIT 1",
            cutoff.sequence,
          )
          .toArray().length > 0;
      if (moreMaterialization) {
        await this.ctx.storage.setAlarm(Date.now() + 5_000);
      } else if (outcome.kind === "retry") {
        await this.ctx.storage.setAlarm(Date.now() + 15_000);
      } else if (outcome.kind === "bounded" || outcome.kind === "at_capacity") {
        await this.ctx.storage.setAlarm(Date.now() + 5_000);
      } else if (
        (outcome.kind === "paused" || outcome.kind === "empty" || outcome.kind === "sold_out") &&
        this.#unresolvedCount() > 0
      ) {
        // Transient pauses (worker heartbeat lost, sale not yet open) must not
        // strand the room: re-check slowly until readiness or the window arrives.
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
      }
    } catch {
      // Invalid authority/delivery configuration cannot admit anyone; retry
      // slowly instead of spinning, and a later join or drain re-arms sooner.
      await this.ctx.storage.setAlarm(Date.now() + 60_000).catch(() => {});
    }
  }

  /** Reports a newly advanced materialization watermark; failures retry next alarm. */
  async authorizeSoldOutBatch(
    eventId: string,
    saleGeneration: string,
    origin: string,
    key: InternalSigningKey,
    forward: (request: Request) => Promise<Response>,
  ): Promise<void> {
    let pending = this.ctx.storage.sql
      .exec<{ cutoff_sequence: number; cutoff_version: number; until_sequence: number }>(
        "SELECT cutoff_sequence,cutoff_version,until_sequence FROM pending_sold_out_grant WHERE id=1",
      )
      .toArray()[0];
    if (!pending) {
      const cutoff = this.#cutoff();
      if (!cutoff) return;
      const rows = this.ctx.storage.sql
        .exec<{ sequence_number: number; status: string }>(
          "SELECT sequence_number,status FROM waiting_entries WHERE sequence_number>? AND status NOT IN ('CONFIRMED','REJECTED') ORDER BY sequence_number LIMIT 100",
          cutoff.sequence,
        )
        .toArray();
      if (!rows.length || rows.some((row) => row.status !== "WAITING")) return;
      pending = {
        cutoff_sequence: cutoff.sequence,
        cutoff_version: cutoff.version,
        until_sequence: rows[rows.length - 1]!.sequence_number,
      };
      this.ctx.storage.sql.exec(
        "INSERT INTO pending_sold_out_grant(id,cutoff_sequence,cutoff_version,until_sequence) VALUES(1,?,?,?)",
        pending.cutoff_sequence,
        pending.cutoff_version,
        pending.until_sequence,
      );
      await this.ctx.storage.sync();
    }
    const recorded = await reportAdmissionSkip({
      eventId,
      saleGeneration,
      skipUntilSequence: pending.until_sequence,
      cutoffVersion: pending.cutoff_version,
      origin,
      key,
      forward,
      local: this.#admissionLocal,
    });
    if (recorded === null) return;
    this.ctx.storage.transactionSync(() => {
      if (recorded !== "denied")
        this.#materializeCutoffBatch({
          sequence: pending!.cutoff_sequence,
          version: pending!.cutoff_version,
          until: pending!.until_sequence,
        });
      this.ctx.storage.sql.exec("DELETE FROM pending_sold_out_grant WHERE id=1");
    });
    await this.ctx.storage.sync();
  }

  /** Bounded reconciliation is independent of notification delivery. */
  async reconcilePending(
    eventId: string,
    saleGeneration: string,
    origin: string,
    key: InternalSigningKey,
    forward: (request: Request) => Promise<Response>,
    local = false,
  ): Promise<void> {
    if (this.ctx.id.name !== waitingRoomName(eventId, saleGeneration)) return;
    const rows = this.ctx.storage.sql
      .exec<{ admission_id: string }>(
        `SELECT d.admission_id FROM waiting_entries w JOIN admission_deliveries d ON d.waiting_entry_id=w.id
       LEFT JOIN reconciliation_checks c ON c.admission_id=d.admission_id
       WHERE w.status IN ('ADMITTING','ADMITTED','PROCESSING') ORDER BY COALESCE(c.checked_at,0), w.sequence_number LIMIT 10`,
      )
      .toArray();
    for (const row of rows) {
      const notification = await reconcileAdmission({
        eventId,
        saleGeneration,
        admissionId: row.admission_id,
        origin,
        key,
        forward,
        local,
      });
      this.ctx.storage.sql.exec(
        `INSERT INTO reconciliation_checks(admission_id,checked_at) VALUES(?,?)
        ON CONFLICT(admission_id) DO UPDATE SET checked_at=excluded.checked_at`,
        row.admission_id,
        Date.now(),
      );
      if (notification)
        await this.receiveResult(notification, crypto.randomUUID(), Math.floor(Date.now() / 1000));
    }
  }

  // Readiness is supplied by the caller from the signed sale authority
  // snapshot; delivery goes through the signed admission protocol.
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
      this.#applyAuthoritySnapshot(readiness);
      // One bounded materialization batch first: entries beyond an active
      // cutoff become persistently terminal before head selection, so they
      // are skipped here without any PostgreSQL inventory transaction.
      if (this.ctx.storage.sql.exec("SELECT 1 FROM pending_sold_out_grant WHERE id=1").toArray().length)
        return { kind: "paused" };
      const now = Date.now();
      const sequence = this.#state().admission_cursor + 1;
      const head = this.ctx.storage.sql
        .exec<AdmissionRow>(
          `SELECT w.id, w.user_id, w.requested_quantity, w.sequence_number, w.payload_hash, w.status,
                d.admission_id, d.booking_request_id
         FROM waiting_entries w LEFT JOIN admission_deliveries d ON d.waiting_entry_id = w.id
         WHERE w.sequence_number >= ? AND w.status IN ('WAITING','ADMITTING')
         ORDER BY w.sequence_number LIMIT 1`,
          sequence,
        )
        .toArray()[0];
      const terminalSale =
        config.saleStatus === "CLOSED" ||
        config.saleStatus === "SOLD_OUT" ||
        (config.saleStatus === "SALE_OPEN" &&
          !!config.saleClosesAt &&
          now >= Date.parse(config.saleClosesAt));
      // During a transition the sale is PAUSED in PostgreSQL. Accepted entries
      // must still drain: inventory no longer gates preparation because the
      // execution worker rejects terminally when seats run out, and the
      // database admits draining requests only until its signed fence lands.
      const canPrepare =
        !this.#fenced() &&
        readiness?.backendHealthy === true &&
        Number.isInteger(limit) &&
        limit >= 1 &&
        limit <= 100 &&
        ((config.saleStatus === "SALE_OPEN" &&
          readiness.inventoryAvailable === true &&
          saleAcceptsJoins(config, now)) ||
          (this.#drainIntent() !== null &&
            readiness?.transitionDraining === true &&
            config.saleStatus === "PAUSED") ||
          (config.bookingMode === "QUEUED" && config.queuePolicy === "FIFO" && terminalSale));
      if (!head) return { kind: canPrepare ? "empty" : "paused" };
      // Beyond the sold-out cutoff the head was never admitted and must not
      // be prepared. Materialization above handles the first batch; if more
      // entries remain beyond the batch limit, report sold_out so the alarm
      // continues materializing instead of admitting them.
      const cutoff = this.#cutoff();
      if (
        head.status === "WAITING" &&
        cutoff &&
        head.sequence_number > cutoff.sequence &&
        this.#drainIntent() === null
      )
        return { kind: "sold_out" };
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
          sequenceNumber: head.sequence_number,
          quantity: head.requested_quantity,
          payloadHash: head.payload_hash,
        },
      };
    });
    if (result.kind === "prepared" || result.kind === "sold_out") await this.ctx.storage.sync();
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
      // The acknowledged entry must be the earliest unresolved entry;
      // terminally materialized sold-out entries before it do not block it.
      if (head.status !== "ADMITTING" || this.#earlierUnresolvedExists(head.sequence_number)) {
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

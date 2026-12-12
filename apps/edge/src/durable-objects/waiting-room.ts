import { DurableObject } from "cloudflare:workers";
import {
  type SaleConfig,
  saleConfigSchema,
  uuidSchema,
  type WaitingRoomStatus,
  waitingRoomJoinSchema,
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

type EntryRow = { id: string; requested_quantity: number; sequence_number: number };
type StateRow = { next_sequence: number; admission_cursor: number };

const encoder = new TextEncoder();
const maxSequence = Number.MAX_SAFE_INTEGER;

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
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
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
      `);
    });
  }

  #matchesObject(identity: WaitingRoomEntryIdentity): boolean {
    return this.ctx.id.name === waitingRoomName(identity.eventId, identity.saleGeneration);
  }

  #rowFor(userId: string): EntryRow | undefined {
    return this.ctx.storage.sql
      .exec<EntryRow>(
        "SELECT id, requested_quantity, sequence_number FROM waiting_entries WHERE user_id = ?",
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
    const position = Math.max(1, row.sequence_number - this.#state().admission_cursor);
    return {
      eventId: identity.eventId,
      saleGeneration: identity.saleGeneration,
      entryId: row.id,
      requestedQuantity: row.requested_quantity,
      status: "WAITING",
      position,
      bookingRequestId: null,
      bookingId: null,
      failureCode: null,
      pollAfterMs: position <= 10 ? 15_000 : 30_000,
    };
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
    const result = this.ctx.storage.transactionSync<WaitingRoomJoinResult>(() => {
      const existing = this.findJoin(intent);
      if (existing.kind !== "missing") return existing;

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
        }),
      };
    });
    if (result.kind === "entry" && result.created) await this.ctx.storage.sync();
    return result;
  }
}

import type { Pool } from "../../infrastructure/db/pool.js";
import { randomUUID } from "node:crypto";
import {
  queueResultNotificationSchema,
  signInternalRequest,
  type InternalSigningKey,
} from "@gather/contracts";

export interface OutboxClaim {
  id: string;
  owner: string;
  attempt: number;
  payload: unknown;
}

/** Claims one due message atomically. Attempt is a fencing token for acknowledgments. */
export async function claimOutbox(
  pool: Pool,
  owner: string,
  leaseSeconds: number,
): Promise<OutboxClaim | null> {
  if (
    !owner ||
    owner.length > 128 ||
    !Number.isInteger(leaseSeconds) ||
    leaseSeconds < 1 ||
    leaseSeconds > 300
  )
    throw new Error("Invalid outbox lease");
  const result = await pool.query<{ id: string; attempt_count: number; payload: unknown }>(
    `UPDATE booking_outbox SET lease_owner=$1,lease_expires_at=clock_timestamp()+($2 * interval '1 second'),
       attempt_count=attempt_count+1 WHERE id=(
         SELECT id FROM booking_outbox WHERE delivered_at IS NULL AND next_attempt_at <= clock_timestamp()
           AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
         ORDER BY next_attempt_at,id FOR UPDATE SKIP LOCKED LIMIT 1
       ) RETURNING id,attempt_count,payload`,
    [owner, leaseSeconds],
  );
  const row = result.rows[0];
  return row ? { id: row.id, owner, attempt: row.attempt_count, payload: row.payload } : null;
}

export async function markOutboxDelivered(pool: Pool, claim: OutboxClaim): Promise<boolean> {
  const result = await pool.query(
    `UPDATE booking_outbox SET delivered_at=clock_timestamp(),lease_owner=NULL,
    lease_expires_at=NULL,last_error=NULL WHERE id=$1 AND lease_owner=$2 AND attempt_count=$3
    AND delivered_at IS NULL AND lease_expires_at > clock_timestamp()`,
    [claim.id, claim.owner, claim.attempt],
  );
  return result.rowCount === 1;
}

export async function retryOutbox(pool: Pool, claim: OutboxClaim, delaySeconds: number): Promise<boolean> {
  if (!Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 3600)
    throw new Error("Invalid retry delay");
  const result = await pool.query(
    `UPDATE booking_outbox SET next_attempt_at=clock_timestamp()+($4 * interval '1 second'),
    lease_owner=NULL,lease_expires_at=NULL,last_error='delivery failed' WHERE id=$1 AND lease_owner=$2
    AND attempt_count=$3 AND delivered_at IS NULL AND lease_expires_at > clock_timestamp()`,
    [claim.id, claim.owner, claim.attempt, delaySeconds],
  );
  return result.rowCount === 1;
}

/** A successful response is only a transport acknowledgment, never a booking operation. */
export async function deliverOutbox(
  pool: Pool,
  claim: OutboxClaim,
  options: {
    origin: string;
    key: InternalSigningKey;
    send: (request: Request) => Promise<Response>;
    timeoutMs?: number;
    allowLocalHttp?: boolean;
  },
): Promise<"delivered" | "retry" | "lost_lease"> {
  const origin = new URL(options.origin);
  if (
    (origin.protocol !== "https:" &&
      !(
        options.allowLocalHttp &&
        origin.protocol === "http:" &&
        /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(origin.hostname)
      )) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Invalid outbox origin");
  const timeout = options.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000) throw new Error("Invalid timeout");
  const payload = queueResultNotificationSchema.safeParse(claim.payload);
  if (!payload.success || payload.data.id !== claim.id) {
    return (await retryOutbox(pool, claim, 30)) ? "retry" : "lost_lease";
  }
  const path = "/internal/queue/results";
  const body = new TextEncoder().encode(JSON.stringify(payload.data));
  const fields = await signInternalRequest(
    { sender: "api", recipient: "edge", method: "POST", path, body },
    options.key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: randomUUID() },
  );
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("timeout"));
    }, timeout);
  });
  let acknowledged = false;
  try {
    const response = await Promise.race([
      options.send(
        new Request(new URL(path, origin), {
          method: "POST",
          body,
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "content-type": "application/json",
            "x-gather-key-id": fields.keyId,
            "x-gather-timestamp": fields.timestamp,
            "x-gather-nonce": fields.nonce,
            "x-gather-signature": fields.signature,
          },
        }),
      ),
      deadline,
    ]);
    if (response.ok && response.body && Number(response.headers.get("content-length")) <= 4096) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const part = await Promise.race([reader.read(), deadline]);
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 4096) {
          void reader.cancel().catch(() => {});
          throw new Error("oversized acknowledgment");
        }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      acknowledged =
        typeof data === "object" &&
        data !== null &&
        Object.keys(data).length === 1 &&
        "id" in data &&
        data.id === claim.id;
    }
  } catch {
    /* uncertain sends are retried with the same outbox ID */
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (acknowledged) return (await markOutboxDelivered(pool, claim)) ? "delivered" : "lost_lease";
  return (await retryOutbox(pool, claim, Math.min(3600, 2 ** Math.min(claim.attempt, 11))))
    ? "retry"
    : "lost_lease";
}

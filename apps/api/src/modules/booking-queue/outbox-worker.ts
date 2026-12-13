import { randomUUID } from "node:crypto";
import type { InternalSigningKey } from "@gather/contracts";
import type { Pool } from "../../infrastructure/db/pool.js";
import { claimOutbox, deliverOutbox } from "./outbox.js";
import { startWorkerLoop } from "./worker-lifecycle.js";

export type OutboxTransport = {
  origin: string;
  key: InternalSigningKey;
  send: (request: Request) => Promise<Response>;
  allowLocalHttp?: boolean;
};

/** A separate directional key is mandatory for the API-to-edge channel. */
export function loadOutboxTransport(env: Record<string, string | undefined>): OutboxTransport {
  const origin = env.OUTBOX_EDGE_ORIGIN;
  const raw = env.OUTBOX_SIGNING_KEY;
  if (!origin || !raw) throw new Error("Missing outbox transport configuration");
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error("Invalid outbox origin");
  }
  const loopback = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
  const protocolAllowed =
    url.protocol === "https:" || (env.NODE_ENV === "development" && url.protocol === "http:" && loopback);
  if (
    !protocolAllowed ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.origin !== origin
  )
    throw new Error("Invalid outbox origin");
  const [id, secret, ...rest] = raw.split(":");
  if (
    !id ||
    !secret ||
    rest.length ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
    !/^(?:[0-9a-f]{2}){32,64}$/.test(secret)
  )
    throw new Error("Invalid outbox signing key");
  return {
    origin,
    key: { id, secret: Uint8Array.from(Buffer.from(secret, "hex")) },
    send: fetch,
    allowLocalHttp: env.NODE_ENV === "development",
  };
}

export async function runOutboxCycle(
  pool: Pool,
  owner: string,
  transport: OutboxTransport,
): Promise<boolean> {
  const claim = await claimOutbox(pool, owner, 30);
  if (!claim) return false;
  await deliverOutbox(pool, claim, transport);
  return true;
}

export function startOutboxWorker(
  pool: Pool,
  enabled: boolean,
  transport: OutboxTransport,
  onError: (error: unknown) => void,
) {
  const owner = `outbox-${randomUUID()}`;
  return startWorkerLoop({
    enabled,
    concurrency: 2,
    run: () => runOutboxCycle(pool, owner, transport),
    onError,
  });
}

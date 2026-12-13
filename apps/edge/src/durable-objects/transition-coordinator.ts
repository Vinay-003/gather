import { signInternalRequest, type InternalSigningKey } from "@gather/contracts";

export interface TransitionInput {
  eventId: string;
  saleGeneration: string;
  transitionId: string;
  nextSale: {
    saleGeneration: string;
    bookingMode: "DIRECT" | "QUEUED";
    queuePolicy: "FIFO" | "RANDOMIZED_PREQUEUE_FIFO";
    waitingRoomOpensAt: string | null;
    saleOpensAt: string | null;
    saleClosesAt: string | null;
    maxTicketsPerUser: number;
    admissionBatchSize: number;
  };
}

export interface TransitionRoom {
  fenceForTransition?(input: {
    eventId: string;
    saleGeneration: string;
    transitionId: string;
  }): Promise<{ kind: "fenced" | "draining" | "conflict"; unresolved?: number }>;
  beginTransitionDrain?(input: {
    eventId: string;
    saleGeneration: string;
    transitionId: string;
  }): Promise<{ kind: "fenced" | "draining" | "conflict"; unresolved?: number }>;
}

export async function coordinateSaleTransition(options: {
  input: TransitionInput;
  authorization: string;
  origin: string;
  local: boolean;
  key: InternalSigningKey;
  room: TransitionRoom;
  /** Bounded inline pump for already-accepted entries; the alarm pump continues between coordinator retries. */
  pump?: (() => Promise<unknown>) | undefined;
  forward(request: Request): Promise<Response>;
  timeoutMs: number;
}): Promise<{ status: number; body: unknown }> {
  const { input } = options;
  const origin = new URL(options.origin);
  if (
    (origin.protocol !== "https:" && !(options.local && origin.protocol === "http:")) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    !Number.isInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 30_000
  )
    throw new Error("Invalid transition coordinator configuration");

  const startBody = new TextEncoder().encode(
    JSON.stringify({
      saleGeneration: input.saleGeneration,
      transitionId: input.transitionId,
    }),
  );
  const startUrl = new URL(`/api/admin/events/${input.eventId}/sale-transition`, origin);
  const start = await options.forward(
    new Request(startUrl, {
      method: "POST",
      headers: { authorization: options.authorization, "content-type": "application/json" },
      body: startBody,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
    }),
  );
  if (!start.ok) return { status: start.status, body: await start.json().catch(() => null) };

  if (!options.room.fenceForTransition || !options.room.beginTransitionDrain)
    return { status: 503, body: { error: "TEMPORARILY_UNAVAILABLE" } };
  // The database sale is already PAUSED. Persist the Durable Object drain
  // intent before pumping so no new join can appear while entries drain.
  const drain = await options.room.beginTransitionDrain({
    eventId: input.eventId,
    saleGeneration: input.saleGeneration,
    transitionId: input.transitionId,
  });
  if (drain.kind === "conflict") return { status: 409, body: { error: "TRANSITION_CONFLICT" } };
  if (drain.kind === "draining" && options.pump) {
    // Best effort only: an inconclusive pump still leaves the fence probe to
    // report draining, and the alarm pump keeps progress between retries.
    await options.pump().catch(() => {});
  }
  const fence = await options.room.fenceForTransition({
    eventId: input.eventId,
    saleGeneration: input.saleGeneration,
    transitionId: input.transitionId,
  });
  if (fence.kind !== "fenced" || fence.unresolved !== 0)
    return { status: 409, body: { error: "TRANSITION_NOT_DRAINED" } };

  const paths = ["/internal/sales/transitions/fence", "/internal/sales/transitions/finalize"] as const;
  const bodies = [
    {
      eventId: input.eventId,
      saleGeneration: input.saleGeneration,
      transitionId: input.transitionId,
      unresolvedEntries: 0,
    },
    {
      eventId: input.eventId,
      saleGeneration: input.saleGeneration,
      transitionId: input.transitionId,
      nextSale: input.nextSale,
    },
  ];
  let final: Response | undefined;
  for (let index = 0; index < paths.length; index++) {
    const body = new TextEncoder().encode(JSON.stringify(bodies[index]));
    const path = paths[index]!;
    const fields = await signInternalRequest(
      { sender: "edge", recipient: "api", method: "POST", path, body },
      options.key,
      { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
    );
    final = await options.forward(
      new Request(new URL(path, origin), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-gather-key-id": fields.keyId,
          "x-gather-timestamp": fields.timestamp,
          "x-gather-nonce": fields.nonce,
          "x-gather-signature": fields.signature,
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(options.timeoutMs),
      }),
    );
    if (!final.ok) return { status: final.status, body: await final.json().catch(() => null) };
  }
  return { status: 200, body: await final?.json().catch(() => null) };
}

export function parseInternalKey(raw: string): InternalSigningKey | null {
  const match = /^([a-z0-9][a-z0-9_-]{0,63}):([0-9a-f]{64,128})$/.exec(raw);
  if (!match || match[2]!.length % 2) return null;
  return {
    id: match[1]!,
    secret: Uint8Array.from(match[2]!.match(/../g)!, (value) => Number.parseInt(value, 16)),
  };
}

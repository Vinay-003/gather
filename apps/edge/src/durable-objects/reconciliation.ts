import {
  queueResultNotificationSchema,
  signInternalRequest,
  type InternalSigningKey,
} from "@gather/contracts";

/** The result is still checked against the entry inside the Durable Object transaction. */
export async function reconcileAdmission(options: {
  eventId: string;
  saleGeneration: string;
  admissionId: string;
  origin: string;
  key: InternalSigningKey;
  forward: (request: Request) => Promise<Response>;
  local?: boolean;
}) {
  const origin = new URL(options.origin);
  const loopback = /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(origin.hostname);
  if (
    (origin.protocol !== "https:" && !(options.local && origin.protocol === "http:" && loopback)) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    return null;
  const path = "/internal/booking-requests/reconcile";
  const body = new TextEncoder().encode(
    JSON.stringify({
      eventId: options.eventId,
      saleGeneration: options.saleGeneration,
      admissionId: options.admissionId,
    }),
  );
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path, body },
    options.key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const deadline = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }),
  );
  try {
    const response = await Promise.race([
      options.forward(
        new Request(new URL(path, origin), {
          method: "POST",
          body,
          signal: controller.signal,
          redirect: "manual",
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
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > 4096) return null;
    const reader = response.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4096) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const row = value as Record<string, unknown>;
    if (row.admissionId !== options.admissionId || (row.status !== "CONFIRMED" && row.status !== "REJECTED"))
      return null;
    const result = queueResultNotificationSchema.safeParse(row.result);
    if (
      !result.success ||
      (result.data.type !== "BOOKING_CONFIRMED" && result.data.type !== "BOOKING_REJECTED") ||
      result.data.eventId !== options.eventId ||
      result.data.saleGeneration !== options.saleGeneration ||
      result.data.admissionId !== options.admissionId ||
      result.data.bookingRequestId !== row.bookingRequestId ||
      (row.status === "CONFIRMED") !== (result.data.type === "BOOKING_CONFIRMED")
    )
      return null;
    return result.data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

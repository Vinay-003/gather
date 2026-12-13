import { admissionSkipRequestSchema, signInternalRequest, type InternalSigningKey } from "@gather/contracts";

/**
 * Reports the Durable Object's terminal sold-out materialization watermark
 * to PostgreSQL over the signed internal channel. Returns the watermark
 * PostgreSQL recorded, or null when the report could not be confirmed; the
 * caller retries on a later alarm. Until this succeeds, post-restock
 * admissions after the skipped range remain fail-closed in PostgreSQL.
 */
export async function reportAdmissionSkip(options: {
  eventId: string;
  saleGeneration: string;
  skipUntilSequence: number;
  cutoffVersion: number;
  origin: string;
  key: InternalSigningKey;
  forward: (request: Request) => Promise<Response>;
  local?: boolean;
}): Promise<number | "denied" | null> {
  const identity = admissionSkipRequestSchema.safeParse({
    eventId: options.eventId,
    saleGeneration: options.saleGeneration,
    skipUntilSequence: options.skipUntilSequence,
    cutoffVersion: options.cutoffVersion,
  });
  if (!identity.success) return null;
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
  const path = "/internal/sales/admission-skip";
  const body = new TextEncoder().encode(JSON.stringify(identity.data));
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path, body },
    options.key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await options.forward(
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
    );
    if (response.status === 409) return "denied";
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > 4096) return null;
    const value: unknown = JSON.parse(await response.text());
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const until = (value as Record<string, unknown>).admissionSkipUntil;
    if (!Number.isSafeInteger(until) || (until as number) < options.skipUntilSequence) return null;
    return until as number;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

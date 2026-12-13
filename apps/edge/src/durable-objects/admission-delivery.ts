import {
  admissionResponseSchema,
  signInternalRequest,
  type InternalSigningKey,
  type SaleConfig,
} from "@gather/contracts";
import type {
  AdmissionAcknowledgment,
  AdmissionReadiness,
  AcknowledgeAdmissionResult,
  PrepareAdmissionResult,
} from "./waiting-room.js";

export interface AdmissionRoom {
  prepareAdmission(sale: SaleConfig, readiness: AdmissionReadiness): Promise<PrepareAdmissionResult>;
  acknowledgeAdmission(input: AdmissionAcknowledgment): Promise<AcknowledgeAdmissionResult>;
}

type Room = AdmissionRoom;
type Options = {
  room: Room;
  sale: SaleConfig;
  readiness: AdmissionReadiness;
  origin: string;
  key: InternalSigningKey;
  forward: (request: Request) => Promise<Response>;
  timeoutMs?: number;
  local?: boolean;
};

export type AdmissionDeliveryResult =
  | { kind: "delivered"; bookingRequestId: string }
  | { kind: "retry" | "paused" | "empty" | "at_capacity" | "sale_mismatch" | "sold_out" };

/** One ordered attempt. Scheduling, trustworthy readiness and retry backoff are separate responsibilities. */
export async function deliverNextAdmission(options: Options): Promise<AdmissionDeliveryResult> {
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
    throw new Error("Invalid admission origin");
  const timeout = options.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000)
    throw new Error("Invalid admission timeout");
  const prepared = await options.room.prepareAdmission(options.sale, options.readiness);
  if (prepared.kind !== "prepared") return prepared;
  const body = new TextEncoder().encode(JSON.stringify(prepared.admission));
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path: "/internal/booking-requests/admit", body },
    options.key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
  );
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Admission delivery timeout"));
    }, timeout);
  });
  try {
    const response = await Promise.race([
      options.forward(
        new Request(new URL("/internal/booking-requests/admit", origin), {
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
    if (!response.ok || !response.body) return { kind: "retry" };
    if (Number(response.headers.get("content-length")) > 4096) return { kind: "retry" };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const part = await Promise.race([reader.read(), deadline]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4096) {
        void reader.cancel().catch(() => {});
        return { kind: "retry" };
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    const responseBody = admissionResponseSchema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)),
    );
    if (!responseBody.success || responseBody.data.admissionId !== prepared.admission.admissionId)
      return { kind: "retry" };
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const ack = await options.room.acknowledgeAdmission({
      eventId: prepared.admission.eventId,
      saleGeneration: prepared.admission.saleGeneration,
      ...responseBody.data,
    });
    if (ack.kind !== "acknowledged") return { kind: "retry" };
    return { kind: "delivered", bookingRequestId: responseBody.data.bookingRequestId };
  } catch {
    return { kind: "retry" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

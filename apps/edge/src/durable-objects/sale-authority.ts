import {
  saleConfigSchema,
  signInternalRequest,
  type InternalSigningKey,
  type SaleConfig,
} from "@gather/contracts";

function isLoopback(hostname: string): boolean {
  return /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(hostname);
}

/** A snapshot is not a readiness signal or a fence against later sale changes. */
export async function fetchSaleAuthority(options: {
  eventId: string;
  saleGeneration: string;
  origin: string;
  key: InternalSigningKey;
  forward: (request: Request) => Promise<Response>;
  timeoutMs?: number;
  local?: boolean;
}): Promise<{
  sale: SaleConfig;
  inventoryAvailable: boolean;
  backendHealthy: boolean;
  transitionDraining: boolean;
} | null> {
  const origin = new URL(options.origin);
  if (
    (origin.protocol !== "https:" &&
      !(options.local && origin.protocol === "http:" && isLoopback(origin.hostname))) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("Invalid authority origin");
  const timeout = options.timeoutMs ?? 10_000;
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30_000)
    throw new Error("Invalid authority timeout");
  const body = new TextEncoder().encode(
    JSON.stringify({ eventId: options.eventId, saleGeneration: options.saleGeneration }),
  );
  const fields = await signInternalRequest(
    { sender: "edge", recipient: "api", method: "POST", path: "/internal/sales/authority", body },
    options.key,
    { timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID() },
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const deadline = new Promise<never>((_, reject) =>
    controller.signal.addEventListener("abort", () => reject(new Error("Authority timeout")), { once: true }),
  );
  try {
    const response = await Promise.race([
      options.forward(
        new Request(new URL("/internal/sales/authority", origin), {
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
    const chunks: Uint8Array[] = [];
    let size = 0;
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
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort().join(",");
    if (
      (keys !== "backendHealthy,inventoryAvailable,sale" &&
        keys !== "backendHealthy,inventoryAvailable,sale,transitionDraining") ||
      typeof record.inventoryAvailable !== "boolean" ||
      typeof record.backendHealthy !== "boolean" ||
      ("transitionDraining" in record && typeof record.transitionDraining !== "boolean")
    )
      return null;
    const sale = saleConfigSchema.safeParse(record.sale);
    if (
      !sale.success ||
      sale.data.eventId.toLowerCase() !== options.eventId.toLowerCase() ||
      sale.data.saleGeneration.toLowerCase() !== options.saleGeneration.toLowerCase()
    )
      return null;
    return {
      sale: sale.data,
      inventoryAvailable: record.inventoryAvailable,
      backendHealthy: record.backendHealthy,
      transitionDraining: record.transitionDraining === true,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

interface TurnstileConfig {
  secret: string;
  hostname: string;
  action: string;
}

interface TurnstileOptions {
  fetcher?: typeof fetch;
  remoteIp?: string;
  requestId?: string;
  timeoutMs?: number;
}

type TurnstileResult = "verified" | "invalid" | "unavailable";

const siteverifyUrl = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const tokenLimit = 2048;
const providerTimeoutMs = 2_000;
const challengeErrors = new Set(["missing-input-response", "invalid-input-response", "timeout-or-duplicate"]);
const idempotencyUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function classifyReply(reply: unknown, config: TurnstileConfig): TurnstileResult {
  if (!reply || typeof reply !== "object" || !("success" in reply)) return "unavailable";
  if (reply.success === true) {
    return "hostname" in reply &&
      reply.hostname === config.hostname &&
      "action" in reply &&
      reply.action === config.action
      ? "verified"
      : "invalid";
  }
  if (reply.success === false && "error-codes" in reply) {
    const errors = reply["error-codes"];
    if (
      Array.isArray(errors) &&
      errors.length > 0 &&
      errors.every((error) => typeof error === "string" && challengeErrors.has(error))
    )
      return "invalid";
  }
  return "unavailable";
}

export async function verifyTurnstile(
  token: string,
  config: TurnstileConfig,
  { fetcher = fetch, remoteIp, requestId, timeoutMs = providerTimeoutMs }: TurnstileOptions = {},
): Promise<TurnstileResult> {
  if (!token || token.length > tokenLimit || !token.trim()) return "invalid";
  if (!config.secret || !config.hostname || !config.action) return "unavailable";
  const body = {
    secret: config.secret,
    response: token,
    ...(remoteIp ? { remoteip: remoteIp } : {}),
    // Only a UUID scoped by the caller to this exact challenge attempt is valid.
    ...(requestId && idempotencyUuid.test(requestId) ? { idempotency_key: requestId } : {}),
  };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const request = new Request(siteverifyUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      redirect: "manual",
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    const deadline = new Promise<TurnstileResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("unavailable");
      }, timeoutMs);
    });
    const verify = async (): Promise<TurnstileResult> => {
      const response = await fetcher(request);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return "unavailable";
      }
      return classifyReply(await response.json(), config);
    };
    return await Promise.race([verify(), deadline]);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

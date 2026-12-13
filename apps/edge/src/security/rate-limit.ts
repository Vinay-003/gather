const scopeBindings = {
  login: "AUTH_RATE_LIMIT",
  register: "AUTH_RATE_LIMIT",
  "join-waiting-room": "WAITING_ROOM_JOIN_RATE_LIMIT",
  "waiting-room-status": "WAITING_ROOM_STATUS_RATE_LIMIT",
  book: "BOOKING_RATE_LIMIT",
  "cancel-booking": "BOOKING_RATE_LIMIT",
  "admin-events": "ADMIN_RATE_LIMIT",
  "create-event": "ADMIN_RATE_LIMIT",
  "update-event": "ADMIN_RATE_LIMIT",
  "delete-event": "ADMIN_RATE_LIMIT",
  "add-seats": "ADMIN_RATE_LIMIT",
} as const;

export type RateLimitScope = keyof typeof scopeBindings;

type OptionalRateLimitBindings = Partial<
  Record<(typeof scopeBindings)[RateLimitScope] | "AUTHENTICATED_IP_RATE_LIMIT", RateLimit>
>;

export interface RateLimitEnv extends OptionalRateLimitBindings {
  RATE_LIMIT_ENABLED?: string;
}

export const rateLimitWindowSeconds = 60;

function clientIp(headers: Headers): string | null {
  // Cloudflare sets this header for Internet requests. Forwarded variants are not trusted.
  const raw = headers.get("cf-connecting-ip") ?? "";
  if (/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(raw)) {
    return raw.split(".").every((part) => Number(part) <= 255) ? raw : null;
  }
  if (raw.length > 45 || !raw.includes(":") || !/^[0-9a-f:.]+$/i.test(raw)) return null;
  try {
    return new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

export async function checkRateLimit(
  env: RateLimitEnv,
  scope: RateLimitScope,
  headers: Headers,
  subject: string | undefined,
): Promise<"allowed" | "limited" | "unavailable"> {
  if (env.RATE_LIMIT_ENABLED === undefined || env.RATE_LIMIT_ENABLED === "false") return "allowed";
  if (env.RATE_LIMIT_ENABLED !== "true") return "unavailable";

  const primary = env[scopeBindings[scope]];
  const ip = clientIp(headers);
  const secondary = subject && ip ? env.AUTHENTICATED_IP_RATE_LIMIT : null;
  if (!primary || (subject && ip && !secondary)) return "unavailable";

  try {
    const key = subject ? `${scope}:user:${subject}` : `${scope}:ip:${ip ?? "unknown"}`;
    const primaryResult = await primary.limit({ key });
    if (!primaryResult.success) return "limited";
    if (secondary && !(await secondary.limit({ key: `${scope}:ip:${ip}` })).success) return "limited";
    return "allowed";
  } catch {
    return "unavailable";
  }
}

interface AccessTokenConfig {
  JWT_SECRET: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const bearerToken = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const decoded = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

function decodeObject(value: string): Record<string, unknown> | null {
  const decoded: unknown = JSON.parse(decoder.decode(decodeBase64Url(value)));
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : null;
}

function matchesAudience(audience: unknown, expected: string): boolean {
  return (
    audience === expected ||
    (Array.isArray(audience) &&
      audience.every((entry) => typeof entry === "string") &&
      audience.includes(expected))
  );
}

/** Verify Gather's current access token. Express still checks the user's database role. */
export async function verifyAccessToken(
  authorization: string | null,
  config: AccessTokenConfig,
): Promise<{ sub: string } | null> {
  if (!authorization || !config.JWT_SECRET || !config.JWT_ISSUER || !config.JWT_AUDIENCE) return null;
  if (config.JWT_SECRET.length < 32) return null;
  const match = bearerToken.exec(authorization);
  if (match?.[0] !== authorization) return null;
  const [, headerSegment, claimsSegment, signatureSegment] = match ?? [];
  if (!headerSegment || !claimsSegment || !signatureSegment) return null;

  try {
    const header = decodeObject(headerSegment);
    if (!header || header.alg !== "HS256" || "crit" in header || "b64" in header) return null;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(config.JWT_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(signatureSegment),
      encoder.encode(`${headerSegment}.${claimsSegment}`),
    );
    if (!valid) return null;
    const claims = decodeObject(claimsSegment);
    if (!claims) return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= now) return null;
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || claims.nbf > now)
    )
      return null;
    if (claims.iss !== config.JWT_ISSUER || !matchesAudience(claims.aud, config.JWT_AUDIENCE)) return null;
    if (typeof claims.sub !== "string" || !uuid.test(claims.sub)) return null;
    return { sub: claims.sub.toLowerCase() };
  } catch {
    return null;
  }
}

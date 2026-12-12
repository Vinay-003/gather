import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyAccessToken } from "../src/security/auth.js";

const config = {
  JWT_SECRET: "local-test-signing-secret-32-bytes",
  JWT_ISSUER: "gather",
  JWT_AUDIENCE: "gather-web",
};
const sub = "3402c34a-4745-4397-aded-878878e0eb1e";

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function sign(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = { alg: "HS256", typ: "JWT" },
  secret = config.JWT_SECRET,
): string {
  const payload = encode({
    sub,
    iss: config.JWT_ISSUER,
    aud: config.JWT_AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  });
  const message = `${encode(header)}.${payload}`;
  const signature = createHmac("sha256", secret).update(message).digest("base64url");
  return `Bearer ${message}.${signature}`;
}

describe("edge access token verification", () => {
  it("exposes the signed UUID subject without trusting role claims", async () => {
    await expect(verifyAccessToken(sign({ role: "ADMIN" }), config)).resolves.toEqual({ sub });
    await expect(
      verifyAccessToken(sign({ aud: ["another-application", config.JWT_AUDIENCE] }), config),
    ).resolves.toEqual({ sub });
  });

  it("rejects missing, malformed, and incorrectly signed tokens", async () => {
    const [header, , signature] = sign().slice(7).split(".");
    const invalid = [
      null,
      "",
      "Basic abc",
      "Bearer abc.abc.abc",
      `Bearer ${header}.${encode({ sub, role: "ADMIN" })}.${signature}`,
      sign({}, undefined, "other-test-signing-secret"),
      `${sign()} extra`,
      `${sign()}=`,
      `${sign()}\n`,
    ];
    for (const authorization of invalid) {
      await expect(verifyAccessToken(authorization, config)).resolves.toBeNull();
    }
  });

  it("rejects other algorithms and unsupported critical JWT parameters", async () => {
    for (const header of [{ alg: "none" }, { alg: "HS384" }, { alg: "HS256", crit: ["unknown"] }]) {
      await expect(verifyAccessToken(sign({}, header), config)).resolves.toBeNull();
    }
  });

  it("rejects expired, premature, and incorrect identity claims", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { exp: now },
      { exp: undefined },
      { exp: `${now + 60}` },
      { nbf: now + 60 },
      { nbf: "bad" },
      { iss: "other-issuer" },
      { aud: "other-app" },
      { aud: [config.JWT_AUDIENCE, 123] },
      { sub: undefined },
      { sub: "not-a-uuid" },
    ]) {
      await expect(verifyAccessToken(sign(claims), config)).resolves.toBeNull();
    }
  });

  it("fails closed when issuer, audience, or a strong signing secret is missing", async () => {
    for (const overrides of [{ JWT_ISSUER: "" }, { JWT_AUDIENCE: "" }, { JWT_SECRET: "short" }]) {
      await expect(verifyAccessToken(sign(), { ...config, ...overrides })).resolves.toBeNull();
    }
  });
});

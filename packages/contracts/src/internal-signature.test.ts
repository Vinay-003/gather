import { describe, expect, it } from "vitest";
import * as contracts from "./index.js";

const timestamp = 1_798_000_000;
const nonce = "00000000-0000-4000-8000-000000000001";
const key = { id: "edge-2026-12", secret: new Uint8Array(32).fill(123) };
const oldKey = { id: "edge-2026-11", secret: new Uint8Array(32).fill(124) };
const request = {
  sender: "edge" as const,
  recipient: "api" as const,
  method: "POST" as const,
  path: "/internal/booking-requests/admit",
  body: new TextEncoder().encode('{"quantity":2}'),
};

describe("internal HTTP signatures", () => {
  it("authenticates the same wire request and reports its validated nonce", async () => {
    const fields = await contracts.signInternalRequest(request, key, { timestamp, nonce });
    expect(fields).toMatchObject({ keyId: key.id, timestamp: String(timestamp), nonce });
    expect(fields.signature).toMatch(/^[0-9a-f]{64}$/);
    await expect(
      contracts.verifyInternalRequest(request, fields, { keys: [key], now: timestamp }),
    ).resolves.toEqual({ nonce, keyId: key.id, timestamp });
  });

  it("rejects changes to any signed request or signature field", async () => {
    const fields = await contracts.signInternalRequest(request, key, { timestamp, nonce });
    for (const changed of [
      { ...request, sender: "api" as const, recipient: "edge" as const },
      { ...request, url: undefined, path: "/internal/booking-requests/other" },
      { ...request, method: "GET" as const },
      { ...request, body: new TextEncoder().encode('{"quantity":3}') },
    ]) {
      await expect(
        contracts.verifyInternalRequest(changed, fields, { keys: [key], now: timestamp }),
      ).resolves.toBeNull();
    }
    for (const changed of [
      { ...fields, nonce: "00000000-0000-4000-8000-000000000002" },
      { ...fields, timestamp: String(timestamp + 1) },
      { ...fields, keyId: oldKey.id },
      { ...fields, signature: "0".repeat(64) },
    ]) {
      await expect(
        contracts.verifyInternalRequest(request, changed, { keys: [key, oldKey], now: timestamp }),
      ).resolves.toBeNull();
    }
  });

  it("accepts an explicitly retained rotation key and rejects expired or future messages", async () => {
    const fields = await contracts.signInternalRequest(request, oldKey, { timestamp, nonce });
    await expect(
      contracts.verifyInternalRequest(request, fields, { keys: [key, oldKey], now: timestamp + 60 }),
    ).resolves.not.toBeNull();
    for (const [keys, now] of [
      [[key], timestamp],
      [[oldKey], timestamp + 61],
      [[oldKey], timestamp - 61],
    ] as const) {
      await expect(contracts.verifyInternalRequest(request, fields, { keys, now })).resolves.toBeNull();
    }
  });

  it("rejects unsupported targets, malformed wire fields and oversized requests", async () => {
    const fields = await contracts.signInternalRequest(request, key, { timestamp, nonce });
    for (const path of [
      "/api/events",
      "/internal/booking-requests/admit?key=not-signed",
      "/internal//booking-requests",
      "/internal/../api/events",
      "/internal/%62ooking-requests",
      "/internal/" + "a".repeat(1024),
    ]) {
      await expect(
        contracts.signInternalRequest({ ...request, path }, key, { timestamp, nonce }),
      ).rejects.toThrow();
    }
    await expect(
      contracts.signInternalRequest({ ...request, body: new Uint8Array(32 * 1024 + 1) }, key, {
        timestamp,
        nonce,
      }),
    ).rejects.toThrow();
    await expect(
      contracts.signInternalRequest(request, { ...key, secret: new Uint8Array(31) }, { timestamp, nonce }),
    ).rejects.toThrow();
    for (const changed of [
      { ...fields, nonce: nonce.toUpperCase().replace("0001", "000A") },
      { ...fields, timestamp: `0${timestamp}` },
      { ...fields, signature: "0".repeat(65) },
      { ...fields, keyId: ` ${key.id}` },
    ]) {
      await expect(
        contracts.verifyInternalRequest(request, changed, { keys: [key], now: timestamp }),
      ).resolves.toBeNull();
    }
  });
});

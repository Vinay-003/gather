import { describe, expect, it, vi } from "vitest";
import { verifyTurnstile } from "../src/security/turnstile.js";

const config = { secret: "local-fixture-secret", hostname: "frontend.example.com", action: "queue_join" };
const success = { success: true, hostname: config.hostname, action: config.action };
const token = "XXXX.DUMMY.TOKEN.XXXX";
const requestId = "0395be5f-6d28-4a65-9aed-1197bc80d74d";

describe("Turnstile verification", () => {
  it("posts once to the fixed Siteverify endpoint and accepts matching claims", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(success));
    await expect(verifyTurnstile(token, config, { fetcher, remoteIp: "192.0.2.1", requestId })).resolves.toBe(
      "verified",
    );
    expect(fetcher).toHaveBeenCalledOnce();
    const request = fetcher.mock.calls[0]?.[0] as Request;
    expect(request.url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(request.method).toBe("POST");
    expect(request.redirect).toBe("manual");
    expect(await request.json()).toEqual({
      secret: config.secret,
      response: token,
      remoteip: "192.0.2.1",
      idempotency_key: requestId,
    });
  });

  it("does not call Siteverify for blank, oversized or missing-configuration input", async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(verifyTurnstile("", config, { fetcher })).resolves.toBe("invalid");
    await expect(verifyTurnstile("x".repeat(2049), config, { fetcher })).resolves.toBe("invalid");
    await expect(verifyTurnstile(token, { ...config, secret: "" }, { fetcher })).resolves.toBe("unavailable");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects Siteverify success from the wrong hostname or action, including the dummy response", async () => {
    for (const result of [
      { ...success, hostname: "wrong.example.com" },
      { ...success, action: "signup" },
      { success: true, hostname: "example.com" },
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: false, "error-codes": ["timeout-or-duplicate"] },
    ]) {
      const fetcher: typeof fetch = async () => Response.json(result);
      await expect(verifyTurnstile(token, config, { fetcher })).resolves.toBe("invalid");
    }
  });

  it("returns unavailable for bad provider responses and never retries a verification", async () => {
    for (const response of [
      () => new Response("busy", { status: 503 }),
      () => Response.redirect("https://other.example.com", 307),
      () => new Response("not json"),
      () => Response.json({ success: "true" }),
      () => Response.json({ success: false, "error-codes": ["internal-error"] }),
      () => Response.json({ success: false, "error-codes": ["invalid-input-secret"] }),
    ]) {
      const fetcher = vi.fn<typeof fetch>(async () => response());
      await expect(verifyTurnstile(token, config, { fetcher })).resolves.toBe("unavailable");
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it("bounds both the network request and a stalled response body", async () => {
    const stalledFetch = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    await expect(verifyTurnstile(token, config, { fetcher: stalledFetch, timeoutMs: 10 })).resolves.toBe(
      "unavailable",
    );
    expect((stalledFetch.mock.calls[0]?.[0] as Request).signal.aborted).toBe(true);

    const stalledBody: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>());
    await expect(verifyTurnstile(token, config, { fetcher: stalledBody, timeoutMs: 10 })).resolves.toBe(
      "unavailable",
    );
  });
});

import { expect, it } from "vitest";
import { verifyInternalRequest } from "@gather/contracts";
import { reportAdmissionSkip } from "../src/durable-objects/admission-skip.js";

const key = { id: "edge1", secret: new Uint8Array(32).fill(3) };

function setup(responseBody: unknown, status = 200) {
  const calls: Request[] = [];
  const forward = async (request: Request) => {
    calls.push(request);
    const body = new Uint8Array(await request.clone().arrayBuffer());
    const fields = {
      keyId: request.headers.get("x-gather-key-id")!,
      timestamp: request.headers.get("x-gather-timestamp")!,
      nonce: request.headers.get("x-gather-nonce")!,
      signature: request.headers.get("x-gather-signature")!,
    };
    expect(
      await verifyInternalRequest(
        { sender: "edge", recipient: "api", method: "POST", path: "/internal/sales/admission-skip", body },
        fields,
        { keys: [key], now: Math.floor(Date.now() / 1000) },
      ),
    ).not.toBeNull();
    return Response.json(responseBody, { status });
  };
  return {
    calls,
    options: {
      eventId: crypto.randomUUID(),
      saleGeneration: crypto.randomUUID(),
      skipUntilSequence: 42,
      cutoffVersion: 3,
      origin: "https://api.example.com",
      key,
      forward,
    },
  };
}

it("reports the skip watermark over a signed request and returns the recorded value", async () => {
  const { options, calls } = setup({ admissionSkipUntil: 42 });
  expect(await reportAdmissionSkip(options)).toBe(42);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe("https://api.example.com/internal/sales/admission-skip");
});

it("rejects short, malformed, or lower-than-requested acknowledgments", async () => {
  expect(await reportAdmissionSkip(setup({ admissionSkipUntil: 41 }).options)).toBeNull();
  expect(await reportAdmissionSkip(setup({ admissionSkipUntil: "42" }).options)).toBeNull();
  expect(await reportAdmissionSkip(setup({ admissionSkipUntil: 42 }, 500).options)).toBeNull();
  expect(
    await reportAdmissionSkip({ ...setup({ admissionSkipUntil: 42 }).options, cutoffVersion: 0 }),
  ).toBeNull();
});

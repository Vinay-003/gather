import { describe, expect, it, vi } from "vitest";
import { verifyInternalRequest } from "@gather/contracts";
import {
  coordinateSaleTransition,
  parseInternalKey,
  type TransitionInput,
} from "../src/durable-objects/transition-coordinator.js";

const input: TransitionInput = {
  eventId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  saleGeneration: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  transitionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  nextSale: {
    saleGeneration: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    bookingMode: "QUEUED",
    queuePolicy: "FIFO",
    waitingRoomOpensAt: null,
    saleOpensAt: "2027-01-01T00:00:00.000Z",
    saleClosesAt: "2027-01-02T00:00:00.000Z",
    maxTicketsPerUser: 4,
    admissionBatchSize: 5,
  },
};
const key = { id: "edge1", secret: new Uint8Array(32).fill(8) };

describe("signed sale transition coordinator", () => {
  it("starts with the admin token, fences the room, then signs drain and successor finalization", async () => {
    const forward = vi.fn(async (request: Request) => {
      if (request.url.includes("/api/admin/")) {
        expect(request.headers.get("authorization")).toBe("Bearer admin-token");
        expect(JSON.parse(await request.text())).toEqual({
          saleGeneration: input.saleGeneration,
          transitionId: input.transitionId,
        });
      } else {
        const path = new URL(request.url).pathname;
        const body = new Uint8Array(await request.arrayBuffer());
        const verified = await verifyInternalRequest(
          { sender: "edge", recipient: "api", method: "POST", path, body },
          {
            keyId: request.headers.get("x-gather-key-id")!,
            timestamp: request.headers.get("x-gather-timestamp")!,
            nonce: request.headers.get("x-gather-nonce")!,
            signature: request.headers.get("x-gather-signature")!,
          },
          { keys: [key], now: Math.floor(Date.now() / 1000) },
        );
        expect(verified).not.toBeNull();
        if (path.endsWith("/fence"))
          expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({ unresolvedEntries: 0 });
        if (path.endsWith("/finalize"))
          expect(JSON.parse(new TextDecoder().decode(body)).nextSale).toEqual(input.nextSale);
      }
      return Response.json({ ok: true });
    });
    const fenceForTransition = vi.fn(async () => ({ kind: "fenced" as const, unresolved: 0 }));
    const beginTransitionDrain = vi.fn(async () => ({ kind: "draining" as const, unresolved: 0 }));
    const result = await coordinateSaleTransition({
      input,
      authorization: "Bearer admin-token",
      origin: "https://api.example.test",
      local: false,
      key,
      room: { fenceForTransition, beginTransitionDrain },
      forward,
      timeoutMs: 2_000,
    });
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(beginTransitionDrain).toHaveBeenCalledOnce();
    expect(fenceForTransition).toHaveBeenCalledOnce();
    expect(beginTransitionDrain.mock.invocationCallOrder[0]!).toBeLessThan(
      fenceForTransition.mock.invocationCallOrder[0]!,
    );
    expect(forward).toHaveBeenCalledTimes(3);
  });

  it("does not post drain proof or finalize unless the Durable Object reports zero unresolved entries", async () => {
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const result = await coordinateSaleTransition({
      input,
      authorization: "Bearer admin-token",
      origin: "https://api.example.test",
      local: false,
      key,
      room: {
        fenceForTransition: async () => ({ kind: "draining", unresolved: 1 }),
        beginTransitionDrain: async () => ({ kind: "draining", unresolved: 1 }),
      },
      forward,
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(409);
    expect(forward).toHaveBeenCalledOnce();
  });

  it("pumps accepted admissions after recording drain intent and before fencing", async () => {
    const order: string[] = [];
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const result = await coordinateSaleTransition({
      input,
      authorization: "Bearer admin-token",
      origin: "https://api.example.test",
      local: false,
      key,
      room: {
        beginTransitionDrain: async () => {
          order.push("begin");
          return { kind: "draining", unresolved: 1 };
        },
        fenceForTransition: async () => {
          order.push("fence");
          return { kind: "fenced", unresolved: 0 };
        },
      },
      pump: async () => {
        order.push("pump");
        return { kind: "empty", delivered: 1 };
      },
      forward,
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(200);
    expect(order).toEqual(["begin", "pump", "fence"]);
  });

  it("stops on a drain-intent conflict without fencing or posting proof", async () => {
    const forward = vi.fn(async () => Response.json({ ok: true }));
    const fenceForTransition = vi.fn(async () => ({ kind: "fenced" as const, unresolved: 0 }));
    const result = await coordinateSaleTransition({
      input,
      authorization: "Bearer admin-token",
      origin: "https://api.example.test",
      local: false,
      key,
      room: {
        beginTransitionDrain: async () => ({ kind: "conflict" as const }),
        fenceForTransition,
      },
      forward,
      timeoutMs: 2_000,
    });
    expect(result).toEqual({ status: 409, body: { error: "TRANSITION_CONFLICT" } });
    expect(fenceForTransition).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledOnce();
  });

  it("does not fence the Durable Object when the admin start request is rejected", async () => {
    const forward = vi.fn(async () => Response.json({ error: "FORBIDDEN" }, { status: 403 }));
    const fenceForTransition = vi.fn(async () => ({ kind: "fenced" as const, unresolved: 0 }));
    const beginTransitionDrain = vi.fn(async () => ({ kind: "draining" as const, unresolved: 0 }));
    const result = await coordinateSaleTransition({
      input,
      authorization: "Bearer customer-token",
      origin: "https://api.example.test",
      local: false,
      key,
      room: { fenceForTransition, beginTransitionDrain },
      forward,
      timeoutMs: 2_000,
    });
    expect(result.status).toBe(403);
    expect(beginTransitionDrain).not.toHaveBeenCalled();
    expect(fenceForTransition).not.toHaveBeenCalled();
    expect(forward).toHaveBeenCalledOnce();
  });

  it("rejects malformed internal signing key configuration", () => {
    expect(parseInternalKey("bad:key")).toBeNull();
    expect(parseInternalKey(`edge1:${"08".repeat(32)}`)).toEqual(key);
  });
});

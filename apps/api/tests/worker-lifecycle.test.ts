import { afterEach, expect, it, vi } from "vitest";
import { startWorkerLoop } from "../src/modules/booking-queue/worker-lifecycle.js";

afterEach(() => vi.useRealTimers());

it("does not start when disabled and stops without running work", async () => {
  vi.useFakeTimers();
  const run = vi.fn(async () => {});
  const worker = startWorkerLoop({ enabled: false, run });
  await vi.advanceTimersByTimeAsync(10_000);
  await worker.stop();
  expect(run).not.toHaveBeenCalled();
});

it("bounds parallel work, does not overlap cycles, and waits for in-flight work on stop", async () => {
  vi.useFakeTimers();
  const releases: (() => void)[] = [];
  const run = vi.fn(() => new Promise<void>((resolve) => releases.push(resolve)));
  const worker = startWorkerLoop({ enabled: true, run, concurrency: 2, intervalMs: 100 });
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  expect(run).toHaveBeenCalledTimes(2);
  let stopped = false;
  const stopping = worker.stop().then(() => {
    stopped = true;
  });
  await Promise.resolve();
  expect(stopped).toBe(false);
  for (const release of releases) release();
  await stopping;
  await vi.advanceTimersByTimeAsync(1000);
  expect(run).toHaveBeenCalledTimes(2);
});

it("backs off after errors and resets after success", async () => {
  vi.useFakeTimers();
  const run = vi.fn().mockRejectedValueOnce(new Error("failure")).mockResolvedValue(undefined);
  const worker = startWorkerLoop({ enabled: true, run, concurrency: 1, intervalMs: 100, maxBackoffMs: 400 });
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(199);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledTimes(3);
  await worker.stop();
});

it("backs off when all slots report no work and resets when work appears", async () => {
  vi.useFakeTimers();
  const run = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValue(false);
  const worker = startWorkerLoop({ enabled: true, run, concurrency: 1, intervalMs: 100, maxBackoffMs: 400 });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(199);
  expect(run).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(run).toHaveBeenCalledTimes(3);
  await worker.stop();
});

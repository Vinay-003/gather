export interface WorkerLoopOptions {
  enabled: boolean;
  run: () => Promise<void | boolean>;
  concurrency?: number;
  intervalMs?: number;
  maxBackoffMs?: number;
  onError?: (error: unknown) => void;
}

/** Lifecycle only: callers must supply durable claiming and fenced execution. */
export function startWorkerLoop(options: WorkerLoopOptions): { stop: () => Promise<void> } {
  const concurrency = options.concurrency ?? 2;
  const interval = options.intervalMs ?? 1_000;
  const maxBackoff = options.maxBackoffMs ?? 30_000;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 10 ||
    !Number.isInteger(interval) ||
    interval < 1 ||
    !Number.isInteger(maxBackoff) ||
    maxBackoff < interval
  ) {
    throw new Error("Invalid worker settings");
  }
  let stopped = !options.enabled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let failures = 0;
  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      active = cycle();
    }, delay);
    timer.unref();
  };
  const cycle = async () => {
    const outcomes = await Promise.allSettled(
      Array.from({ length: concurrency }, () => Promise.resolve().then(options.run)),
    );
    const errors = outcomes.filter(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    for (const error of errors) {
      try {
        options.onError?.(error.reason);
      } catch {
        /* Error reporting must not kill the loop. */
      }
    }
    const idle = outcomes.every((outcome) => outcome.status === "fulfilled" && outcome.value === false);
    failures = errors.length || idle ? Math.min(failures + 1, 30) : 0;
    if (!stopped) schedule(Math.min(maxBackoff, interval * 2 ** failures));
  };
  if (!stopped) schedule(0);
  return {
    stop: async () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      await active;
    },
  };
}

import { describe, expect, it } from "vitest";
import { armAdmissionWakeup } from "../src/durable-objects/alarm.js";

describe("durable admission wakeup", () => {
  it("does not arm while disabled", async () => {
    let set = false;
    await armAdmissionWakeup(
      {
        getAlarm: async () => null,
        setAlarm: async () => {
          set = true;
        },
      },
      false,
      Date.now() + 60_000,
    );
    expect(set).toBe(false);
  });

  it("keeps the earlier alarm and only moves a later alarm forward", async () => {
    const target = Date.now() + 60_000;
    let current = target + 60_000;
    let calls = 0;
    const storage = {
      getAlarm: async () => current,
      setAlarm: async (when: number | Date) => {
        current = Number(when);
        calls++;
      },
    };
    await armAdmissionWakeup(storage, true, target);
    expect(current).toBe(target);
    await armAdmissionWakeup(storage, true, target + 10_000);
    expect(calls).toBe(1);
  });
});

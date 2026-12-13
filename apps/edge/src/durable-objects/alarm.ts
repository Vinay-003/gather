export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

/** Arm before accepting durable work; a harmless orphan alarm is safer than an un-wakeable entry. */
export async function armAdmissionWakeup(
  storage: AlarmStorage,
  enabled: boolean,
  scheduledAt: number,
): Promise<void> {
  if (!enabled) return;
  if (!Number.isSafeInteger(scheduledAt) || scheduledAt <= Date.now()) {
    throw new Error("Invalid admission alarm time");
  }
  const current = await storage.getAlarm();
  if (current === null || current > scheduledAt) await storage.setAlarm(scheduledAt);
}

import { expect, it } from "vitest";
import { dateInputToIso } from "./format.js";

it("includes the whole selected IST day using an exclusive next-midnight cutoff", () => {
  expect(dateInputToIso("2026-12-31", true)).toBe("2027-01-01T00:00:00+05:30");
  expect(dateInputToIso("2027-01-01")).toBe("2027-01-01T00:00:00+05:30");
});

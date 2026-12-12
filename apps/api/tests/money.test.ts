import { describe, expect, it } from "vitest";
import { paiseToRupees, rupeesToPaise } from "../src/shared/money.js";

describe("money conversion", () => {
  it("converts decimal rupees to integer paise exactly", () => {
    expect(rupeesToPaise("499")).toBe(49900n);
    expect(rupeesToPaise("499.5")).toBe(49950n);
    expect(rupeesToPaise("499.05")).toBe(49905n);
    expect(rupeesToPaise("0.01")).toBe(1n);
    expect(rupeesToPaise("0")).toBe(0n);
    expect(rupeesToPaise("1000000.00")).toBe(100000000n);
  });

  it("formats paise back to two-decimal rupees", () => {
    expect(paiseToRupees(49900n)).toBe("499.00");
    expect(paiseToRupees(5n)).toBe("0.05");
    expect(paiseToRupees(49950n)).toBe("499.50");
    expect(paiseToRupees(0n)).toBe("0.00");
  });

  it("round-trips exactly, including large totals", () => {
    for (const s of ["0.01", "123456.78", "9999999.99"]) {
      expect(paiseToRupees(rupeesToPaise(s))).toBe(
        s.includes(".") && s.split(".")[1]!.length === 2 ? s : `${s}.00`,
      );
    }
  });
});

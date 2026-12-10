/** Money is integer paise (bigint) internally; the API speaks decimal
 *  rupee strings. No floating-point arithmetic anywhere. */

/** "499" -> 49900n, "499.5" -> 49950n, "499.05" -> 49905n. Input must
 *  already match /^\d+(\.\d{1,2})?$/ (validated at the boundary). */
export function rupeesToPaise(value: string): bigint {
  const [whole, frac = ""] = value.split(".");
  const paiseFrac = (frac + "00").slice(0, 2);
  return BigInt(whole ?? "0") * 100n + BigInt(paiseFrac || "0");
}

/** 49900n -> "499.00", 5n -> "0.05". */
export function paiseToRupees(paise: bigint): string {
  const negative = paise < 0n;
  const abs = negative ? -paise : paise;
  const whole = abs / 100n;
  const frac = abs % 100n;
  return `${negative ? "-" : ""}${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

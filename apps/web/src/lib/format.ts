/** Display formatting. Money stays decimal strings from the API (integer
 *  paise server-side); formatting splits the string instead of using
 *  floating-point arithmetic for the value itself. */

export function priceToPaise(price: string): bigint {
  const [whole = "0", frac = ""] = price.split(".");
  return BigInt(whole) * 100n + BigInt((frac + "00").slice(0, 2) || "0");
}

export function formatPaise(paise: bigint): string {
  const whole = paise / 100n;
  const frac = paise % 100n;
  return `₹${whole.toLocaleString("en-IN", { maximumFractionDigits: 0 })}.${frac.toString().padStart(2, "0")}`;
}

export function formatPrice(price: string): string {
  const [wholeRaw = "0", fracRaw = ""] = price.split(".");
  const whole = Number(wholeRaw);
  const grouped = whole.toLocaleString("en-IN", { maximumFractionDigits: 0 });
  const frac = (fracRaw + "00").slice(0, 2);
  return `₹${grouped}.${frac}`;
}

const istDateTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

export function formatDateTimeIST(iso: string): string {
  return `${istDateTime.format(new Date(iso))} IST`;
}

const istDate = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
});

export function formatDateIST(iso: string): string {
  return istDate.format(new Date(iso));
}

/** ISO instant → `datetime-local` value in Asia/Kolkata wall time. */
export function isoToLocalInput(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

/** `datetime-local` value (Asia/Kolkata wall time) → ISO with +05:30 offset. */
export function localInputToIso(value: string): string {
  return `${value.length === 16 ? `${value}:00` : value}+05:30`;
}

/** Convert an IST calendar filter to an inclusive start or exclusive end. */
export function dateInputToIso(value: string, endOfDay = false): string {
  if (!endOfDay) return `${value}T00:00:00+05:30`;
  const nextDay = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(nextDay.getTime())) return value;
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  return `${nextDay.toISOString().slice(0, 10)}T00:00:00+05:30`;
}

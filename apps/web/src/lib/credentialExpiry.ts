function localClock(time: Date) {
  const digits = (n: number, width = 2) => String(n).padStart(width, "0");
  const date = [digits(time.getFullYear(), 4), digits(time.getMonth() + 1), digits(time.getDate())].join("-");
  const minute = digits(time.getHours()) + ":" + digits(time.getMinutes());
  const fraction = time.getMilliseconds() ? "." + digits(time.getMilliseconds(), 3).replace(/0+$/, "") : "";
  const seconds = time.getSeconds() || fraction ? ":" + digits(time.getSeconds()) + fraction : "";
  return date + "T" + minute + seconds;
}

export function localExpiry(instant: string | null) {
  return instant ? localClock(new Date(instant)) : "";
}

// datetime-local has no offset. Preserve the exact stored instant even when
// two different instants share the same local time at the end of daylight saving.
export function expiryInstant(value: string, original: string | null): string | null | undefined {
  if (!value) return null;
  if (original && localExpiry(original) === value) return original;
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || localClock(time) !== value) return undefined;
  const instant = time.toISOString();
  return instant.length === 24 ? instant : undefined;
}

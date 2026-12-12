/**
 * Pakistan business calendar helpers.
 *
 * DB stores UTC wall-clock in `timestamp` (no TZ) via BaseEntity.
 * Filters / reports / "today" must use Asia/Karachi calendar days — not UTC DATE().
 */

export const PAKISTAN_TIMEZONE = "Asia/Karachi";

/** YYYY-MM-DD for an instant in Asia/Karachi. */
export function formatYmdInPakistan(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: PAKISTAN_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** Today (YYYY-MM-DD) in Asia/Karachi. */
export function todayYmdInPakistan(): string {
  return formatYmdInPakistan(new Date());
}

/**
 * SQL expression: calendar date of a UTC-stored timestamp column in Asia/Karachi.
 * Use instead of DATE(column) when column holds UTC wall-clock (`timestamp` without TZ).
 *
 * Example: sqlUtcTimestampAsPktDate("donation.created_at")
 *       → (donation.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Karachi')::date
 */
export function sqlUtcTimestampAsPktDate(columnExpr: string): string {
  const col = String(columnExpr || "").trim();
  if (!col) {
    throw new Error("sqlUtcTimestampAsPktDate: column expression required");
  }
  return `(${col} AT TIME ZONE 'UTC' AT TIME ZONE '${PAKISTAN_TIMEZONE}')::date`;
}

/**
 * SQL: COALESCE of timestamp columns → PKT calendar date.
 * Example: sqlUtcTimestampCoalesceAsPktDate(["inst.paid_at", "inst.created_at"])
 */
export function sqlUtcTimestampCoalesceAsPktDate(
  columnExprs: string[],
): string {
  const parts = columnExprs.map((c) => String(c || "").trim()).filter(Boolean);
  if (!parts.length) {
    throw new Error("sqlUtcTimestampCoalesceAsPktDate: columns required");
  }
  if (parts.length === 1) {
    return sqlUtcTimestampAsPktDate(parts[0]);
  }
  return sqlUtcTimestampAsPktDate(`COALESCE(${parts.join(", ")})`);
}

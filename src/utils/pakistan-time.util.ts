/**
 * Single business timezone for the whole ERP.
 *
 * Change APP_TIMEZONE (or set env APP_TIMEZONE) to retarget all date filters,
 * display helpers, entity defaults, and cron schedules. DB timestamps stay UTC;
 * business calendar days are always interpreted in this zone.
 */

export const APP_TIMEZONE =
  (typeof process !== "undefined" &&
    String(process.env.APP_TIMEZONE || "").trim()) ||
  "Asia/Karachi";

/** @deprecated Prefer APP_TIMEZONE — kept for existing imports. */
export const PAKISTAN_TIMEZONE = APP_TIMEZONE;

/** SQL fragment: today's calendar date in APP_TIMEZONE (entity DEFAULT / CURRENT_DATE replacement). */
export const SQL_APP_TODAY = `(timezone('${APP_TIMEZONE}', now()))::date`;

/** YYYY-MM-DD for an instant in APP_TIMEZONE. */
export function formatYmdInPakistan(date: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: APP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** Today (YYYY-MM-DD) in APP_TIMEZONE. */
export function todayYmdInPakistan(): string {
  return formatYmdInPakistan(new Date());
}

/**
 * SQL expression: calendar date of a UTC-stored timestamp column in APP_TIMEZONE.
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
  return `(${col} AT TIME ZONE 'UTC' AT TIME ZONE '${APP_TIMEZONE}')::date`;
}

/**
 * SQL: COALESCE of timestamp columns → APP_TIMEZONE calendar date.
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

/** SQL: today's calendar date in APP_TIMEZONE (prefer over CURRENT_DATE). */
export function sqlPktToday(): string {
  return SQL_APP_TODAY;
}

/**
 * SQL: row matches a business day via DATE column OR APP_TZ day of created_at.
 * Use with params `{ [paramName]: 'YYYY-MM-DD' }`.
 */
export function sqlDateOrCreatedAtMatchesPktDay(
  alias: string,
  paramName = "pktDay",
  dateColumn = "date",
  createdColumn = "created_at",
): string {
  const a = String(alias || "").trim() || "entity";
  const pktCreated = sqlUtcTimestampAsPktDate(`${a}.${createdColumn}`);
  return `(${a}.${dateColumn} = :${paramName} OR ${pktCreated} = :${paramName})`;
}

/**
 * SQL: DATE column OR APP_TZ created_at falls in [startParam, endParam] inclusive.
 */
export function sqlDateOrCreatedAtBetweenPktDays(
  alias: string,
  startParam = "startDate",
  endParam = "endDate",
  dateColumn = "date",
  createdColumn = "created_at",
): string {
  const a = String(alias || "").trim() || "entity";
  const pktCreated = sqlUtcTimestampAsPktDate(`${a}.${createdColumn}`);
  return `(${a}.${dateColumn} BETWEEN :${startParam} AND :${endParam} OR ${pktCreated} BETWEEN :${startParam} AND :${endParam})`;
}

/** Add calendar days to a YYYY-MM-DD (APP_TZ-safe arithmetic via UTC noon). */
export function addDaysYmdInPakistan(ymd: string, days: number): string {
  const raw = String(ymd || "").slice(0, 10);
  const [y, m, d] = raw.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(days || 0), 12, 0, 0));
  return formatYmdInPakistan(dt);
}

/** Calendar Y/M/D parts in APP_TIMEZONE. */
export function getAppTzDateParts(date: Date = new Date()) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: APP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== "literal") map[part.type] = part.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
  };
}

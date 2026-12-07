export const TASK_REMINDER_TIMEZONE = "Asia/Karachi";

export function formatDateOnlyPkt(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TASK_REMINDER_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function getPktHour(d: Date = new Date()): number {
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: TASK_REMINDER_TIMEZONE,
    hour: "2-digit",
    hour12: false,
  }).format(d);
  return parseInt(hour, 10);
}

export function dueDateToPktDateString(dueDate: Date | string): string {
  if (typeof dueDate === "string") {
    return dueDate.slice(0, 10);
  }
  return formatDateOnlyPkt(dueDate);
}

export function computeReminderOffsetDays(
  dueDate: Date | string,
  remindOnDate: string,
): number | null {
  if (dueDate instanceof Date && !Number.isFinite(dueDate.getTime())) {
    return null;
  }

  const dateToUtcDay = (date: string): number | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const [year, month, day] = date.split("-").map(Number);
    const timestamp = Date.UTC(year, month - 1, day);
    const parsed = new Date(timestamp);
    if (
      parsed.getUTCFullYear() !== year ||
      parsed.getUTCMonth() !== month - 1 ||
      parsed.getUTCDate() !== day
    ) {
      return null;
    }
    return timestamp;
  };

  const dueTimestamp = dateToUtcDay(dueDateToPktDateString(dueDate));
  const remindTimestamp = dateToUtcDay(remindOnDate);
  if (dueTimestamp === null || remindTimestamp === null) return null;
  return (dueTimestamp - remindTimestamp) / 86_400_000;
}

/** Calendar date offset_days before due date (PKT calendar days). */
export function computeRemindOnDate(
  dueDate: Date | string,
  offsetDays: number,
): string {
  const dueStr = dueDateToPktDateString(dueDate);
  const [y, m, d] = dueStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - offsetDays);
  return dt.toISOString().slice(0, 10);
}

export function isReminderSlotInPast(
  remindOnDate: string,
  remindAtHour: number,
): boolean {
  const now = new Date();
  const today = formatDateOnlyPkt(now);
  const hour = getPktHour(now);
  if (remindOnDate < today) return true;
  if (remindOnDate === today && remindAtHour < hour) return true;
  return false;
}

export function dueReminderLabel(offsetDays: number): string {
  if (offsetDays === 0) return "due today";
  if (offsetDays === 1) return "due tomorrow";
  return `due in ${offsetDays} days`;
}

export function formatPktHourLabel(hour: number): string {
  const h = Math.max(0, Math.min(23, hour));
  if (h === 0) return "12:00 AM";
  if (h < 12) return `${h}:00 AM`;
  if (h === 12) return "12:00 PM";
  return `${h - 12}:00 PM`;
}

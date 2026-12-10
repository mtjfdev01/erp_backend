import {
  USER_AUDIT_SECRET_KEYS,
  USER_AUDIT_TRACKED_FIELDS,
} from "./user-audit.constants";
import { UserAuditChange } from "./user-audit.types";

export function serializeUserAuditValue(
  value: unknown,
): string | number | boolean | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value) || typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function normalizeForCompare(value: unknown): string {
  const s = serializeUserAuditValue(value);
  if (s === null) return "";
  return String(s);
}

/** Stable snapshot of a user entity (+ optional permissions jsonb). */
export function snapshotUserForAudit(
  user: Record<string, any> | null | undefined,
  permissionsJson?: Record<string, any> | null,
): Record<string, unknown> {
  if (!user) return {};
  const managerIds = Array.isArray(user.managers)
    ? user.managers
        .map((m: any) => Number(m?.id ?? m))
        .filter((n: number) => Number.isFinite(n) && n > 0)
        .sort((a: number, b: number) => a - b)
    : Array.isArray(user.manager_ids)
      ? [...user.manager_ids]
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => a - b)
      : user.manager_id
        ? [Number(user.manager_id)]
        : [];

  const snap: Record<string, unknown> = {};
  for (const field of USER_AUDIT_TRACKED_FIELDS) {
    if (field === "manager_ids") {
      snap.manager_ids = managerIds;
      continue;
    }
    if (field === "permissions") {
      snap.permissions =
        permissionsJson ??
        user.permissions?.permissions ??
        user.permissions ??
        null;
      continue;
    }
    snap[field] = user[field] ?? null;
  }
  return snap;
}

export function buildUserFieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): UserAuditChange[] {
  const changes: UserAuditChange[] = [];
  const keys = new Set([
    ...Object.keys(before || {}),
    ...Object.keys(after || {}),
  ]);

  for (const key of keys) {
    if (USER_AUDIT_SECRET_KEYS.has(key)) continue;
    if (
      !(USER_AUDIT_TRACKED_FIELDS as readonly string[]).includes(key) &&
      key !== "password_changed"
    ) {
      continue;
    }
    const oldRaw = before?.[key];
    const newRaw = after?.[key];
    if (normalizeForCompare(oldRaw) === normalizeForCompare(newRaw)) {
      continue;
    }
    changes.push({
      field: key,
      old_value: serializeUserAuditValue(oldRaw),
      new_value: serializeUserAuditValue(newRaw),
    });
  }

  return changes;
}

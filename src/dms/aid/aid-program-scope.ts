import { Department, User } from "../../users/user.entity";
import { AidRequestType } from "./aid.enums";

/** Program department users (except super admin) do not see Health applications. */
export function isProgramDepartmentUser(user?: User | null): boolean {
  return String(user?.department || "").toLowerCase() === Department.PROGRAM;
}

export function excludeHealthAidApplications<
  T extends { andWhere: (sql: string, params?: Record<string, unknown>) => T },
>(qb: T, alias: string, hideHealth: boolean): T {
  if (!hideHealth) return qb;
  return qb.andWhere(`${alias}.requested_aid_type != :hideHealthProgram`, {
    hideHealthProgram: AidRequestType.HEALTH,
  });
}

export function isHealthAidApplication(
  requestedAidType?: string | null,
): boolean {
  return String(requestedAidType || "").toLowerCase() === AidRequestType.HEALTH;
}

import { Department, User } from "../../users/user.entity";
import { AidRequestType } from "./aid.enums";

/** Program department users (except super admin) do not see unassigned Health applications. */
export function isProgramDepartmentUser(user?: User | null): boolean {
  return String(user?.department || "").toLowerCase() === Department.PROGRAM;
}

export function excludeHealthAidApplications<
  T extends { andWhere: (sql: string, params?: Record<string, unknown>) => T },
>(qb: T, alias: string, hideHealth: boolean): T {
  if (!hideHealth) return qb;
  // Program users still see Health cases assigned to a program-department user.
  return qb.andWhere(
    `(${alias}.requested_aid_type != :hideHealthProgram OR EXISTS (
      SELECT 1 FROM "user" health_program_assignee
      WHERE health_program_assignee.id = ${alias}.assigned_to_user_id
        AND health_program_assignee.department = :healthProgramAssigneeDept
    ))`,
    {
      hideHealthProgram: AidRequestType.HEALTH,
      healthProgramAssigneeDept: Department.PROGRAM,
    },
  );
}

export function isHealthAidApplication(
  requestedAidType?: string | null,
): boolean {
  return String(requestedAidType || "").toLowerCase() === AidRequestType.HEALTH;
}

export function isHealthDepartmentUser(user?: User | null): boolean {
  return String(user?.department || "").toLowerCase() === Department.HEALTH;
}

/** Health department may consider a Health draft without assigning an investigator. */
export function canSkipHealthVerificationAssignment(
  user: User | null | undefined,
  requestedAidType?: string | null,
): boolean {
  return (
    isHealthDepartmentUser(user) && isHealthAidApplication(requestedAidType)
  );
}

export const HEALTH_ASSIGNMENT_SKIPPED_FLAG =
  "_assignment_skipped_at_consideration";

export function isHealthAssignmentSkipped(
  checklist?: Record<string, unknown> | null,
): boolean {
  return Boolean(checklist && checklist[HEALTH_ASSIGNMENT_SKIPPED_FLAG]);
}

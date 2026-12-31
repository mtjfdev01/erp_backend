export const INITIATIVE_ENTITIES = [
  "MTJF",
  "AAS Lab",
  "AAS Clinics",
  "Alhasanain College",
] as const;

export const INITIATIVE_TYPE_NEW = "new_initiative";
export const INITIATIVE_TYPE_ONGOING = "ongoing_system";

export const INITIATIVE_TYPES = [
  INITIATIVE_TYPE_NEW,
  INITIATIVE_TYPE_ONGOING,
] as const;

export const NEW_INITIATIVE_STATUSES = [
  "Not started",
  "In progress",
  "Done",
  "Blocked",
  "On hold",
] as const;

export const ONGOING_SYSTEM_STATUSES = [
  "Running",
  "Has issues",
  "Down",
  "Retired",
] as const;

export type InitiativeType = (typeof INITIATIVE_TYPES)[number];

export function initiativeTypeLabel(type: string): string {
  return type === INITIATIVE_TYPE_ONGOING ? "Ongoing system" : "New initiative";
}

export function statusesForType(type: string): readonly string[] {
  return type === INITIATIVE_TYPE_ONGOING
    ? ONGOING_SYSTEM_STATUSES
    : NEW_INITIATIVE_STATUSES;
}

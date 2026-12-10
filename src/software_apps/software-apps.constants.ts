/** Stable internal app IDs (assignment keys). OIDC client IDs are separate. */
export const SOFTWARE_APP_KEYS = {
  AAS_CLINICS: "aas_clinics",
  BILL_MANAGEMENT: "bill_management",
  INTERNAL_CHAT: "internal_chat",
  DMS: "dms",
  HRMS: "hrms",
  LMS: "lms",
  AAS_LAB_LIMS: "aas_lab_lims",
} as const;

export type SoftwareAppKey =
  (typeof SOFTWARE_APP_KEYS)[keyof typeof SOFTWARE_APP_KEYS];

export const SOFTWARE_ASSIGNMENTS_ADMIN_GUARD = [
  "super_admin",
  "admin.software_assignments.list_view",
  "admin.software_assignments.view",
  "admin.software_assignments.update",
  "admin.users.update",
  "users.update",
] as const;

export const SOFTWARE_ASSIGNMENTS_UPDATE_GUARD = [
  "super_admin",
  "admin.software_assignments.update",
  "admin.users.update",
  "users.update",
] as const;

export const SOFTWARE_APPS_ADMIN_GUARD = [
  "super_admin",
  "admin.software_apps.list_view",
  "admin.software_apps.update",
  "admin.software_assignments.update",
] as const;

export const SOFTWARE_BACKFILL_GUARD = [
  "super_admin",
  "admin.software_assignments.update",
] as const;

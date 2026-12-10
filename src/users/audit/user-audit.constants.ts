export const USER_AUDIT_ACTIONS = {
  CREATED: "created",
  UPDATED: "updated",
  ARCHIVED: "archived",
  PASSWORD_CHANGED: "password_changed",
  PASSWORD_REVEALED: "password_revealed",
  PERMISSIONS_UPDATED: "permissions_updated",
} as const;

export const USER_AUDIT_SOURCES = {
  STAFF_UI: "staff_ui",
  SYSTEM: "system",
  ADMIN_API: "admin_api",
} as const;

/** Never persist these secrets/tokens in audit JSON. */
export const USER_AUDIT_SECRET_KEYS = new Set([
  "password",
  "password_enc",
  "password_enc_version",
  "resetToken",
  "resetTokenExpiry",
]);

/** Fields included in full before/after snapshots (plus derived manager_ids / permissions). */
export const USER_AUDIT_TRACKED_FIELDS = [
  "email",
  "role",
  "department",
  "isActive",
  "is_archived",
  "first_name",
  "last_name",
  "phone",
  "dob",
  "address",
  "cnic",
  "gender",
  "joining_date",
  "emergency_contact",
  "blood_group",
  "assigned_countries",
  "assigned_regions",
  "assigned_districts",
  "assigned_tehsils",
  "assigned_cities",
  "assigned_routes",
  "geographic_off",
  "manager_id",
  "manager_ids",
  "permission_role_id",
  "referral_code",
  "permissions",
] as const;

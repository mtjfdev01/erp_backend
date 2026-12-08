/** Permissions for Individual → CSR donor conversion. */

const MODULE = "fund_raising.donor_csr_migrations";

export const DONOR_CSR_MIGRATIONS_LIST_VIEW_PERMISSIONS = [
  `${MODULE}.list_view`,
] as const;
export const DONOR_CSR_MIGRATIONS_VIEW_PERMISSIONS = [`${MODULE}.view`] as const;
export const DONOR_CSR_MIGRATIONS_CREATE_PERMISSIONS = [
  `${MODULE}.create`,
] as const;
export const DONOR_CSR_MIGRATIONS_REVERSE_PERMISSIONS = [
  `${MODULE}.reverse`,
] as const;

const ELEVATED = [
  "super_admin",
  "fund_raising_manager",
  "fund_raising.donors.update",
  "fund_raising.online_donors.update",
  "fund_raising.offline_donors.update",
  "fund_raising.organizations.create",
  "fund_raising.organizations.update",
] as const;

export const DONOR_CSR_MIGRATIONS_LIST_VIEW_GUARD = [
  ...DONOR_CSR_MIGRATIONS_LIST_VIEW_PERMISSIONS,
  ...DONOR_CSR_MIGRATIONS_VIEW_PERMISSIONS,
  ...ELEVATED,
] as const;

export const DONOR_CSR_MIGRATIONS_VIEW_GUARD = [
  ...DONOR_CSR_MIGRATIONS_VIEW_PERMISSIONS,
  ...DONOR_CSR_MIGRATIONS_LIST_VIEW_PERMISSIONS,
  ...ELEVATED,
] as const;

export const DONOR_CSR_MIGRATIONS_HISTORY_GUARD = [
  ...DONOR_CSR_MIGRATIONS_VIEW_GUARD,
  "fund_raising.donors.view",
  "fund_raising.donors.list_view",
  "fund_raising.online_donors.view",
  "fund_raising.online_donors.list_view",
  "fund_raising.offline_donors.view",
  "fund_raising.offline_donors.list_view",
] as const;

export const DONOR_CSR_MIGRATIONS_CREATE_GUARD = [
  ...DONOR_CSR_MIGRATIONS_CREATE_PERMISSIONS,
  ...ELEVATED,
] as const;

export const DONOR_CSR_MIGRATIONS_REVERSE_GUARD = [
  ...DONOR_CSR_MIGRATIONS_REVERSE_PERMISSIONS,
  "super_admin",
  "fund_raising_manager",
] as const;

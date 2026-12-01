/** Permissions for Donor Merge / Deduplication module. */

const MODULE = "fund_raising.donor_merges";

export const DONOR_MERGES_LIST_VIEW_PERMISSIONS = [`${MODULE}.list_view`] as const;
export const DONOR_MERGES_VIEW_PERMISSIONS = [`${MODULE}.view`] as const;
export const DONOR_MERGES_CREATE_PERMISSIONS = [`${MODULE}.create`] as const;
export const DONOR_MERGES_UNMERGE_PERMISSIONS = [`${MODULE}.unmerge`] as const;

const ELEVATED = [
  "super_admin",
  "fund_raising_manager",
  "fund_raising.donors.update",
  "fund_raising.online_donors.update",
  "fund_raising.offline_donors.update",
] as const;

export const DONOR_MERGES_LIST_VIEW_GUARD = [
  ...DONOR_MERGES_LIST_VIEW_PERMISSIONS,
  ...DONOR_MERGES_VIEW_PERMISSIONS,
  ...ELEVATED,
] as const;

export const DONOR_MERGES_VIEW_GUARD = [
  ...DONOR_MERGES_VIEW_PERMISSIONS,
  ...DONOR_MERGES_LIST_VIEW_PERMISSIONS,
  ...ELEVATED,
] as const;

/** History on a donor profile — anyone who can view that donor. */
export const DONOR_MERGES_HISTORY_GUARD = [
  ...DONOR_MERGES_VIEW_GUARD,
  "fund_raising.donors.view",
  "fund_raising.donors.list_view",
  "fund_raising.online_donors.view",
  "fund_raising.online_donors.list_view",
  "fund_raising.offline_donors.view",
  "fund_raising.offline_donors.list_view",
] as const;

export const DONOR_MERGES_CREATE_GUARD = [
  ...DONOR_MERGES_CREATE_PERMISSIONS,
  ...ELEVATED,
] as const;

export const DONOR_MERGES_UNMERGE_GUARD = [
  ...DONOR_MERGES_UNMERGE_PERMISSIONS,
  "super_admin",
  "fund_raising_manager",
] as const;

/** Bank Reconciliation + Reconciliation Workbench / Desk permissions. */

const BANK = "fund_raising.reconciliation";
const WORKBENCH = "fund_raising.reconciliation_workbench";
const DESK = "fund_raising.reconciliation_desk";

const ELEVATED = ["super_admin", "fund_raising_manager"] as const;

export const RECONCILIATION_LIST_VIEW_PERMISSIONS = [
  `${BANK}.list_view`,
  `${BANK}.view`,
] as const;

export const RECONCILIATION_CREATE_PERMISSIONS = [
  `${BANK}.create`,
] as const;

export const RECONCILIATION_LIST_VIEW_GUARD = [
  ...RECONCILIATION_LIST_VIEW_PERMISSIONS,
  ...ELEVATED,
] as const;

export const RECONCILIATION_VIEW_GUARD = [
  `${BANK}.view`,
  `${BANK}.list_view`,
  ...ELEVATED,
] as const;

export const RECONCILIATION_CREATE_GUARD = [
  ...RECONCILIATION_CREATE_PERMISSIONS,
  ...ELEVATED,
] as const;

export const RECONCILIATION_WORKBENCH_PERMISSIONS = [
  `${WORKBENCH}.list_view`,
  `${WORKBENCH}.view`,
] as const;

/** Menu + workbench API — explicit workbench flags (not channel reconciler alone). */
export const RECONCILIATION_WORKBENCH_ACCESS_GUARD = [
  ...RECONCILIATION_WORKBENCH_PERMISSIONS,
  ...ELEVATED,
] as const;

export const RECONCILIATION_DESK_PERMISSIONS = [
  `${DESK}.list_view`,
  `${DESK}.view`,
] as const;

export const RECONCILIATION_DESK_ACCESS_GUARD = [
  ...RECONCILIATION_DESK_PERMISSIONS,
  ...ELEVATED,
] as const;

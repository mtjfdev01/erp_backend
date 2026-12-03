/**
 * Timesheets / work logs.
 * Dept path: tasking.timesheets.*
 * Falls back to task viewers so staff with Tasking access can log time without a new seed.
 */
const MODULE = "tasking.timesheets";
const LEGACY_TASKS = "tasking.tasks";
const FLAT_TASKS = "tasks";

const STAFF = ["super_admin"] as const;

export const TIMESHEETS_CREATE_GUARD = [
  `${MODULE}.create`,
  `${MODULE}.list_view`,
  `${LEGACY_TASKS}.view`,
  `${LEGACY_TASKS}.list_view`,
  `${LEGACY_TASKS}.create`,
  `${FLAT_TASKS}.view`,
  `${FLAT_TASKS}.list_view`,
  `${FLAT_TASKS}.create`,
  ...STAFF,
] as const;

export const TIMESHEETS_LIST_GUARD = [
  `${MODULE}.list_view`,
  `${MODULE}.view`,
  `${MODULE}.create`,
  `${LEGACY_TASKS}.view`,
  `${LEGACY_TASKS}.list_view`,
  `${FLAT_TASKS}.view`,
  `${FLAT_TASKS}.list_view`,
  ...STAFF,
] as const;

export const TIMESHEETS_VIEW_GUARD = [
  `${MODULE}.view`,
  `${MODULE}.list_view`,
  `${LEGACY_TASKS}.view`,
  `${LEGACY_TASKS}.list_view`,
  `${FLAT_TASKS}.view`,
  `${FLAT_TASKS}.list_view`,
  ...STAFF,
] as const;

export const TIMESHEETS_UPDATE_GUARD = [
  `${MODULE}.update`,
  `${MODULE}.create`,
  `${LEGACY_TASKS}.update`,
  `${LEGACY_TASKS}.view`,
  `${FLAT_TASKS}.update`,
  `${FLAT_TASKS}.view`,
  ...STAFF,
] as const;

export const TIMESHEETS_DELETE_GUARD = [
  `${MODULE}.delete`,
  `${MODULE}.update`,
  `${LEGACY_TASKS}.update`,
  `${FLAT_TASKS}.update`,
  ...STAFF,
] as const;

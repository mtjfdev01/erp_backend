/**
 * Runtime toggles for notification channels.
 * Set a flag to `false` to disable that notification category.
 */
export const NOTIFICATION_FEATURE_FLAGS: Record<string, boolean> = {
  /** Send task assignment emails. */
  NOTIFY_TASK_ASSIGNMENT_EMAIL: false,
  /** Send task approval request emails. */
  NOTIFY_TASK_APPROVAL_REQUEST_EMAIL: false,
  /** Send task comment mention emails. */
  NOTIFY_TASK_COMMENT_MENTION_EMAIL: false,
  /** Send scheduled task due-date reminder emails. */
  NOTIFY_TASK_DUE_REMINDER_EMAIL: false,
  /** Send task overdue escalation emails. */
  NOTIFY_TASK_OVERDUE_EMAIL: false,
  /** Notify task creator when an MOV checklist item is completed. */
  NOTIFY_ON_MOV_COMPLETE: false,
  /** Notify donation creator when a reconciler marks the donation completed. */
  NOTIFY_ON_DONATION_RECONCILED: false,
};

export type NotificationFeatureFlag =
  keyof typeof NOTIFICATION_FEATURE_FLAGS;

export function isNotificationFeatureEnabled(
  flag: NotificationFeatureFlag,
): boolean {
  return Boolean(NOTIFICATION_FEATURE_FLAGS[flag]);
}

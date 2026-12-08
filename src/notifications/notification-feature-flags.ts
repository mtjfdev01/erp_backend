/**
 * Runtime toggles for notification channels that are wired but not enabled yet.
 * Flip a flag to `true` when the product wants that alert live.
 */
export const NOTIFICATION_FEATURE_FLAGS: Record<string, boolean> = {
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

import { NOTIFICATION_KIND_META } from "./catalog";
import type {
  AppNotification,
  NotificationKindMeta,
  NotificationPolicy,
  NotificationPreference,
} from "./types";

/**
 * The inbox follows the same quiet-hours gate as push delivery.
 *
 * A per-user preference wins over the business policy; the policy wins over
 * the bundled/catalogue default. Keeping this pure makes the bell, the
 * Notifications page and the runtime use one rule.
 */
export function visibleNotificationsInQuietHours(
  notifications: AppNotification[],
  quiet: boolean,
  options?: {
    kinds?: NotificationKindMeta[];
    policies?: NotificationPolicy[];
    preferences?: NotificationPreference[];
  },
): AppNotification[] {
  if (!quiet) return notifications;

  const kinds = new Map(
    (options?.kinds ?? NOTIFICATION_KIND_META).map((kind) => [kind.kind, kind]),
  );
  const policies = new Map(
    (options?.policies ?? []).map((policy) => [policy.kind, policy]),
  );
  const preferences = new Map(
    (options?.preferences ?? []).map((preference) => [preference.kind, preference]),
  );

  return notifications.filter((notification) => {
    // Attendance is an operational daytime task, never an overnight alert.
    // This is intentional even if an old policy or preference incorrectly
    // marked the kind as quiet-hours exempt.
    if (notification.kind === "attendance.missing") return false;
    const preference = preferences.get(notification.kind);
    if (preference?.quietHoursExempt !== null && preference?.quietHoursExempt !== undefined) {
      return preference.quietHoursExempt;
    }
    return (
      policies.get(notification.kind)?.quietHoursExempt ??
      kinds.get(notification.kind)?.quietHoursExempt ??
      false
    );
  });
}

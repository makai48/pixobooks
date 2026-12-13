import { describe, expect, it } from "vitest";
import { visibleNotificationsInQuietHours } from "./visibility";
import type { AppNotification } from "./types";

const notification = (kind: AppNotification["kind"], id = kind): AppNotification =>
  ({
    id,
    businessId: "b",
    kind,
    severity: "info",
    title: kind,
    body: "",
    link: null,
    meta: {},
    dedupeKey: id,
    source: "system",
    createdAt: "2026-12-12T20:00:00Z",
    readAt: null,
    dismissedAt: null,
    deliveredAt: null,
  }) as AppNotification;

describe("notification quiet-hours visibility", () => {
  it("hides non-exempt notifications, including attendance", () => {
    const rows = [
      notification("attendance.missing"),
      notification("closing.variance"),
    ];
    expect(visibleNotificationsInQuietHours(rows, true)).toEqual([
      rows[1],
    ]);
  });

  it("keeps all notifications outside quiet hours", () => {
    const rows = [notification("attendance.missing"), notification("stock.low")];
    expect(visibleNotificationsInQuietHours(rows, false)).toEqual(rows);
  });

  it("honours a user exemption, then the policy, then the catalogue", () => {
    const row = notification("po.overdue");
    expect(
      visibleNotificationsInQuietHours([row], true, {
        preferences: [
          { kind: "po.overdue", inAppEnabled: true, pushEnabled: true, quietHoursExempt: true },
        ],
      }),
    ).toEqual([row]);
    expect(
      visibleNotificationsInQuietHours([row], true, {
        preferences: [
          { kind: "po.overdue", inAppEnabled: true, pushEnabled: true, quietHoursExempt: null },
        ],
        policies: [
          {
            businessId: "b",
            kind: "po.overdue",
            minRole: "manager",
            requiredPermission: "employees.attendance",
            inAppEnabled: true,
            pushEnabled: true,
            quietHoursExempt: true,
            enabled: true,
          },
        ],
      }),
    ).toEqual([row]);
  });
});

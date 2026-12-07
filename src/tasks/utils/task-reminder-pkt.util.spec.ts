import { computeReminderOffsetDays } from "./task-reminder-pkt.util";

describe("computeReminderOffsetDays", () => {
  it("calculates the offset for reminders before and after the due date", () => {
    expect(computeReminderOffsetDays("2026-12-10", "2026-12-08")).toBe(2);
    expect(computeReminderOffsetDays("2026-12-10", "2026-12-12")).toBe(-2);
  });

  it("returns null for invalid calendar dates", () => {
    expect(computeReminderOffsetDays("2026-02-30", "2026-02-20")).toBeNull();
    expect(computeReminderOffsetDays("2026-12-10", "2026-02-30")).toBeNull();
  });
});

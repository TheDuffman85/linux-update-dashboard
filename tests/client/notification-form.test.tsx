import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { NotificationChannel } from "../../client/lib/notifications";

const mutation = vi.hoisted(() => () => ({ mutate: vi.fn(), isPending: false }));

vi.mock("../../client/lib/schedules", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/schedules")>(),
  useCreateSchedule: mutation,
  useSchedules: () => ({
    data: [
      { id: 1, name: "Morning", type: "notification_digest", config: { cron: "0 8 * * 1", notificationIds: [] }, configUnreadable: false },
      { id: 2, name: "Damaged", type: "notification_digest", config: { cron: "0 9 * * 1", notificationIds: [] }, configUnreadable: true },
    ],
  }),
}));
vi.mock("../../client/lib/notifications", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/notifications")>(),
  useTestNotificationConfig: mutation,
}));
vi.mock("../../client/lib/systems", () => ({ useVisibleSystems: () => ({ data: [] }) }));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));

import { NotificationForm } from "../../client/pages/Notifications";

function renderScheduleOption(name: string, scheduleIds: number[]): string {
  const channel = {
    id: 1, name: "Ops", type: "gotify", enabled: true, notifyOn: ["updates"], systemIds: null, config: {}, scheduleIds, schedules: [],
  } as unknown as NotificationChannel;
  const html = renderToStaticMarkup(
    <MemoryRouter><NotificationForm initial={channel} onSubmit={vi.fn()} onCancel={vi.fn()} loading={false} /></MemoryRouter>,
  );
  return html.split("<label").find((label) => label.includes(`>${name}</span>`)) ?? "";
}

describe("the schedules a notification channel can be assigned to", () => {
  test("show a damaged one as invalid, which cannot be selected", () => {
    const damaged = renderScheduleOption("Damaged", [1]);
    expect(damaged).toContain("disabled");
    expect(damaged).toContain("Invalid config");
    // Its time is only a stand-in.
    expect(damaged).not.toContain("0 9 * * 1");

    const intact = renderScheduleOption("Morning", [1]);
    expect(intact).not.toContain("disabled=");
    expect(intact).toContain("0 8 * * 1");
  });

  test("let one that got damaged while it was selected be deselected", () => {
    const damaged = renderScheduleOption("Damaged", [1, 2]);
    expect(damaged).toContain("checked");
    expect(damaged).not.toContain("disabled=");
  });
});

test("WxPusher keeps a stored SPT out of the password field", () => {
  const channel = {
    id: 1, name: "Ops", type: "wxpusher", enabled: true, notifyOn: ["updates"], systemIds: null,
    config: { wxpusherSpt: "(stored)" }, scheduleIds: [], schedules: [],
  } as unknown as NotificationChannel;
  const html = renderToStaticMarkup(
    <MemoryRouter><NotificationForm initial={channel} onSubmit={vi.fn()} onCancel={vi.fn()} loading={false} /></MemoryRouter>,
  );
  expect(html).toContain('value="wxpusher"');
  expect(html).toContain('id="wxpusherSpt"');
  expect(html).toContain('type="password"');
  expect(html).toContain('placeholder="(unchanged)"');
  expect(html).not.toContain("(stored)");
});

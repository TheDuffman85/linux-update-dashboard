import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { filterBySearch } from "../../client/lib/list-search";

const state = vi.hoisted(() => ({
  search: "",
  items: [] as unknown[],
  language: "en" as "en" | "de",
  notificationPage: false,
  mutation: { mutate: vi.fn(), isPending: false },
  systems: [1, 2, 3].map((id) => ({ id, name: `Host ${id}` })),
  channels: [1, 2, 3].map((id) => ({ id, name: `Channel ${id}` })),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === "") return [state.search, vi.fn()];
      if (Array.isArray(initial) && initial.length === 0) return [state.items, vi.fn()];
      return actual.useState(initial);
    },
  };
});
vi.mock("../../client/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/lib/i18n")>();
  return {
    ...actual,
    useI18n: () => ({ language: state.language, t: (key: string, values?: Record<string, string | number>) => actual.translateForLanguage(state.language, key, values) }),
  };
});
vi.mock("../../client/lib/credentials", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/credentials")>(),
  useCredentials: () => ({ data: state.items }),
  useCredential: () => ({ data: undefined }),
  useCreateCredential: () => state.mutation,
  useUpdateCredential: () => state.mutation,
  useDeleteCredential: () => state.mutation,
  useReorderCredentials: () => state.mutation,
}));
vi.mock("../../client/lib/schedules", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/schedules")>(),
  useSchedules: () => ({ data: state.items }),
  useCreateSchedule: () => state.mutation,
  useUpdateSchedule: () => state.mutation,
  useDeleteSchedule: () => state.mutation,
  useReorderSchedules: () => state.mutation,
}));
vi.mock("../../client/lib/notifications", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/notifications")>(),
  useNotifications: () => ({ data: state.notificationPage ? state.items : state.channels }),
  useCreateNotification: () => state.mutation,
  useUpdateNotification: () => state.mutation,
  useDeleteNotification: () => state.mutation,
  useReorderNotifications: () => state.mutation,
  useResetNotificationUpdateDedupe: () => state.mutation,
  useTestNotification: () => state.mutation,
}));
vi.mock("../../client/lib/systems", () => ({ useVisibleSystems: () => ({ data: state.systems }) }));
vi.mock("../../client/lib/scripts", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../client/lib/scripts")>(),
  useScripts: () => ({
    data: { scripts: [{ id: "custom:7", name: "Recreate Nextcloud", operation: "custom_action" }] },
  }),
}));
vi.mock("../../client/lib/date-time", () => ({ useDateTime: () => ({ timeFormat: "24h", formatDateTime: () => "date" }) }));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock("../../client/components/Layout", () => ({ Layout: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("../../client/components/Modal", () => ({ Modal: () => null }));
vi.mock("../../client/components/ConfirmDialog", () => ({ ConfirmDialog: () => null }));

import Credentials from "../../client/pages/Credentials";
import Schedules from "../../client/pages/Schedules";
import Notifications from "../../client/pages/Notifications";

const credentials = [
  { id: 1, name: "Alpha credential", kind: "sshKey", referenceCount: 1, references: [{ name: "Host 3" }], payload: { privateKey: "secret-value" } },
  { id: 2, name: "Beta credential", kind: "usernamePassword", referenceCount: 0, references: [] },
];
const schedules = [
  { id: 1, name: "Alpha schedule", type: "refresh", enabled: true, systemIds: [1, 2, 3], config: { cron: "0 3 * * *", cacheDurationHours: 0 }, lastRunStatus: "warning", lastRunMessage: null },
  { id: 2, name: "Beta schedule", type: "notification_digest", enabled: false, systemIds: null, config: { cron: "0 9 * * 1", notificationIds: [1, 2, 3] }, lastRunStatus: null, lastRunMessage: null },
];
const notifications = [
  { id: 1, name: "Alpha notification", type: "email", enabled: true, systemIds: [1, 2, 3], notifyOn: ["updates"], schedule: null, scheduleNames: ["Morning", "Midday", "Evening"], schedules: [], config: { password: "secret-value" } },
  { id: 2, name: "Beta notification", type: "webhook", enabled: false, systemIds: null, notifyOn: ["unreachable"], schedule: null, scheduleNames: [], schedules: [], config: {} },
];

describe("list page search", () => {
  beforeEach(() => {
    state.search = "";
    state.language = "en";
    state.notificationPage = false;
  });

  test("handles literal, case-insensitive queries, whitespace, and null fields", () => {
    const items = [{ name: "Alpha [node]", extra: null }, { name: "Beta node", extra: undefined }];
    expect(filterBySearch(items, "  ALPHA\u00a0 [node]  ", (item) => [item.name, item.extra])).toEqual([items[0]]);
    expect(filterBySearch(items, ".*", (item) => [item.name])).toEqual([]);
    expect(filterBySearch(items, " \t ", () => { throw new Error("Empty queries should not inspect fields"); })).toBe(items);
  });

  test("the notification list says how to fix a Telegram channel that cannot deliver", () => {
    const telegram = { ...notifications[0], type: "telegram", config: { botStatus: "invalid-token" } };
    state.notificationPage = true;
    state.items = [telegram];
    expect(renderToStaticMarkup(<Notifications />)).toContain("Telegram rejected the bot token.");
    state.items = [{ ...telegram, config: { botStatus: "ok" } }];
    expect(renderToStaticMarkup(<Notifications />)).toContain("No chat connected yet.");
    state.items = [{ ...telegram, config: { botStatus: "ok", chatId: "42" } }];
    expect(renderToStaticMarkup(<Notifications />)).not.toContain("No chat connected yet.");
  });

  for (const [Page, items, label, noun, emptyMessage] of [
    [Credentials, credentials, "Search credentials", "credentials", "No reusable credentials yet"],
    [Schedules, schedules, "Search schedules", "schedules", "No schedules configured yet"],
    [Notifications, notifications, "Search notifications", "notifications", "No notification channels configured yet"],
  ] as const) {
    test(`${noun} defaults to list view and restores its own grid preference`, () => {
      state.items = [...items];
      state.notificationPage = Page === Notifications;
      const render = () => renderToStaticMarkup(<Page />);
      const list = render();
      expect(list).toContain('aria-label="List view" aria-pressed="true"');
      expect(list).toContain('aria-label="Grid view" aria-pressed="false"');
      expect(list).toContain("<table");
      vi.stubGlobal("window", {
        localStorage: { getItem: (key: string) => key === `ludash.${noun}.grid-view` ? "true" : null },
      });
      try {
        const grid = render();
        expect(grid).toContain('aria-label="Grid view" aria-pressed="true"');
        expect(grid).not.toContain("<table");
        expect(grid.match(/<article/g)).toHaveLength(2);
        expect(grid.indexOf(items[0].name)).toBeLessThan(grid.indexOf(items[1].name));
        expect(grid).toContain('aria-disabled="false"');
        expect(grid).not.toContain("secret-value");
        expect(grid).toContain(`title="Edit ${noun.slice(0, -1)}"`);
        if (Page === Credentials) {
          expect(grid).toContain("Host 3");
          expect(grid).toContain("Credential is in use and cannot be deleted");
        } else {
          expect(grid).toContain('role="switch" aria-checked="true"');
          expect(grid).toContain('role="switch" aria-checked="false"');
          expect(grid).toContain(Page === Schedules ? "Last run" : "Send test notification");
        }

        state.search = "alpha";
        const filtered = render();
        expect(filtered).toContain(items[0].name);
        expect(filtered).not.toContain(items[1].name);
        expect(filtered).toContain('aria-disabled="true"');
        state.search = "no-such-record";
        expect(render()).toContain(`No ${noun} match your search.`);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    test(`${noun}: accessible search, filtered rows, no matches, and restored ordering`, () => {
      state.items = [...items];
      state.notificationPage = Page === Notifications;
      const render = () => renderToStaticMarkup(<Page />);
      let html = render();
      expect(html).toContain(`aria-label="${label}"`);
      expect(html.indexOf(items[0].name)).toBeLessThan(html.indexOf(items[1].name));
      state.search = "  ALPHA  ";
      html = render();
      expect(html).toContain(items[0].name);
      expect(html).not.toContain(items[1].name);
      expect(html).toContain('aria-disabled="true"');
      expect(html).toContain('aria-label="Clear');
      expect(html).not.toContain("Showing ");
      expect(html).not.toContain("Clear search to reorder");
      state.search = "no-such-record";
      expect(render()).toContain(`No ${noun} match your search.`);
      state.search = " \t ";
      html = render();
      expect(html).toContain(items[1].name);
      expect(html).not.toContain('aria-disabled="true"');
      state.items = [];
      state.search = "";
      expect(render()).toContain(emptyMessage);
    });
  }

  test("the schedule list shows the package managers an update schedule is limited to", () => {
    const update = { ...schedules[0], type: "update", config: { cron: "0 3 * * *", pkgManagers: ["apt", "snap"] } };
    state.items = [update];
    expect(renderToStaticMarkup(<Schedules />)).toContain("apt, snap · Daily at 03:00");
    // The stand-in values of a damaged configuration are not shown as if they were its own.
    state.items = [{ ...update, configUnreadable: true }];
    const damaged = renderToStaticMarkup(<Schedules />);
    expect(damaged).toContain("Invalid config");
    expect(damaged).not.toContain("Daily at 03:00");
    state.items = [{ ...update, config: { cron: "0 3 * * *" } }];
    expect(renderToStaticMarkup(<Schedules />)).not.toContain(" · Daily at 03:00");
  });

  test("credential cards shorten long reference lists, which the list view keeps in full", () => {
    const names = Array.from({ length: 8 }, (_, index) => `Host ${index + 1}`);
    state.items = [{ ...credentials[0], referenceCount: 8, references: names.map((name, id) => ({ type: "system", id, name })) }];
    expect(renderToStaticMarkup(<Credentials />)).toContain(names.join(", "));
    vi.stubGlobal("window", { localStorage: { getItem: () => "true" } });
    try {
      const grid = renderToStaticMarkup(<Credentials />);
      expect(grid).toContain("Host 1, Host 2, Host 3, Host 4<");
      expect(grid).not.toContain("Host 5");
      expect(grid).toContain("+4 more");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("credentials match translated types, references, and unused status without searching payloads", () => {
    state.items = credentials;
    state.language = "de";
    for (const query of ["ssh", "host 3"]) {
      state.search = query;
      const html = renderToStaticMarkup(<Credentials />);
      expect(html).toContain("Alpha credential");
      expect(html).not.toContain("Beta credential");
    }
    state.search = "secret-value";
    expect(renderToStaticMarkup(<Credentials />)).not.toContain("Alpha credential");
    state.search = "benutzer / passwort";
    expect(renderToStaticMarkup(<Credentials />)).toContain("Beta credential");
    state.language = "en";
    state.search = "unused";
    expect(renderToStaticMarkup(<Credentials />)).toContain("Beta credential");
  });

  test("schedules match all target names, cron, and translated status and types", () => {
    state.items = schedules;
    for (const [query, name] of [["host 3", "Alpha"], ["channel 3", "Beta"], ["0 3 * * *", "Alpha"], ["disabled", "Beta"]]) {
      state.search = query;
      const html = renderToStaticMarkup(<Schedules />);
      expect(html).toContain(`${name} schedule`);
      expect(html).not.toContain(`${name === "Alpha" ? "Beta" : "Alpha"} schedule`);
    }
    state.language = "de";
    state.search = "warnung";
    expect(renderToStaticMarkup(<Schedules />)).toContain("Alpha schedule");
  });

  test("schedules match the name of the custom action they run", () => {
    state.items = [
      ...schedules,
      { id: 3, name: "Gamma schedule", type: "custom_action", enabled: true, systemIds: null, config: { cron: "0 4 * * *", scriptId: "custom:7" }, lastRunStatus: null, lastRunMessage: null },
    ];
    state.search = "nextcloud";
    const html = renderToStaticMarkup(<Schedules />);
    expect(html).toContain("Gamma schedule");
    expect(html).toContain("Recreate Nextcloud");
    expect(html).not.toContain("Alpha schedule");
  });

  test("notifications match hidden scope and delivery names, translated events, and exclude configuration", () => {
    state.items = notifications;
    state.notificationPage = true;
    for (const query of ["host 3", "evening", "email"]) {
      state.search = query;
      const html = renderToStaticMarkup(<Notifications />);
      expect(html).toContain("Alpha notification");
      expect(html).not.toContain("Beta notification");
    }
    state.language = "de";
    state.search = "nicht erreichbar";
    expect(renderToStaticMarkup(<Notifications />)).toContain("Beta notification");
    state.search = "secret-value";
    expect(renderToStaticMarkup(<Notifications />)).not.toContain("Alpha notification");
  });
});

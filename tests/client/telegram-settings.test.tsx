import { beforeEach, describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import type { ReactNode } from "react";
import type { TelegramAccountState, TelegramSettings } from "../../shared/telegram";

const { state, mutation } = vi.hoisted(() => ({
  state: {
    settings: undefined as unknown,
    account: undefined as unknown,
    connect: undefined as unknown,
    authMethod: "password",
  },
  mutation: () => ({ isPending: false, mutate: vi.fn(), variables: undefined }),
}));

vi.mock("../../client/lib/telegram", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../client/lib/telegram")>()),
  useTelegramSettings: () => ({ data: state.settings }),
  useAccountTelegram: () => ({ data: state.account }),
  useTelegramConnectState: () => ({ data: state.connect }),
  useUpdateTelegramSettings: mutation,
  useStartTelegramConnect: mutation,
  useConfirmTelegramAccount: mutation,
  useUpdateTelegramLink: mutation,
  useDisconnectTelegram: mutation,
}));
vi.mock("../../client/lib/systems", () => ({ useVisibleSystems: () => ({ data: [] }) }));
vi.mock("../../client/context/ToastContext", () => ({ useToast: () => ({ addToast: vi.fn() }) }));
vi.mock("../../client/context/AuthContext", () => ({
  useAuth: () => ({ user: { authMethod: state.authMethod }, totpEnabled: false }),
}));
vi.mock("../../client/lib/date-time", () => ({
  useDateTime: () => ({ formatDate: (date: Date) => date.toISOString().slice(0, 10) }),
}));
vi.mock("../../client/components/Modal", () => ({
  Modal: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <div>{children}</div> : null,
}));

import { AccountTelegramSettings } from "../../client/components/AccountTelegramSettings";
import { TelegramBotSettings } from "../../client/components/TelegramBotSettings";
import { TelegramChatField } from "../../client/components/TelegramChatField";
import { TelegramConnectDialog } from "../../client/components/TelegramConnectDialog";

const render = (node: ReactNode) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);

const SETTINGS: TelegramSettings = {
  enabled: true,
  tokenStored: true,
  botUsername: "ops_bot",
  botStatus: "ok",
  commandsEnabled: true,
  upgradesEnabled: false,
  accessDays: 90,
  ownBotChannels: [],
  connectionCount: 2,
};

const ACCOUNT: TelegramAccountState = {
  available: true,
  botUsername: "ops_bot",
  upgradesAvailable: true,
  links: [{
    id: 1,
    account: { id: "55", name: "Alice", username: "alice" },
    linkedAt: "2026-05-01 10:00:00",
    allowUpgrades: false,
    systemIds: [1, 2],
    pausesAt: "2026-08-01T10:00:00.000Z",
    paused: false,
    migrated: false,
    editable: true,
  }],
};
const withLink = (changes: Partial<TelegramAccountState["links"][number]>, account = {}) => ({
  ...ACCOUNT,
  ...account,
  links: [{ ...ACCOUNT.links[0], ...changes }],
});

beforeEach(() => {
  Object.assign(state, { settings: SETTINGS, account: ACCOUNT, connect: undefined, authMethod: "password" });
});

describe("Telegram bot settings", () => {
  test("show the bot and what users can do through it", () => {
    const html = render(<TelegramBotSettings />);
    expect(html).toContain('href="https://t.me/ops_bot"');
    expect(html).toContain("Allow installing updates");
    expect(html).toContain("Connected accounts: 2");
    expect(html).toMatch(/<option value="90" selected="">After 90 days/);
    expect(html).not.toContain("Notifications with their own bot");
  });

  test("are only a switch that is off until there is a bot", () => {
    state.settings = {
      ...SETTINGS,
      tokenStored: false,
      botUsername: null,
      botStatus: "not-configured",
      commandsEnabled: false,
    };
    const html = render(<TelegramBotSettings />);
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Telegram"/);
    expect(html).not.toContain('id="telegram-bot-token"');
    // There is nothing to keep yet.
    expect(html).not.toContain("The settings are kept.");
  });

  test("show whether notifications with their own bot work, also without the bot of the settings", () => {
    const legacy = {
      ...SETTINGS,
      tokenStored: false,
      botUsername: null,
      botStatus: "not-configured",
      ownBotChannels: [{ id: 3, name: "Old channel" }],
    };
    state.settings = legacy;
    expect(render(<TelegramBotSettings />)).toMatch(/role="switch" aria-checked="true" aria-label="Telegram"/);
    state.settings = { ...legacy, enabled: false };
    const html = render(<TelegramBotSettings />);
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Telegram"/);
    expect(html).toContain("Turned off");
    expect(html).toContain("Old channel");
  });

  test("show the switch, and keep everything when it is off", () => {
    expect(render(<TelegramBotSettings />)).toMatch(/role="switch" aria-checked="true" aria-label="Telegram"/);
    state.settings = { ...SETTINGS, enabled: false, botStatus: "disabled" };
    const html = render(<TelegramBotSettings />);
    expect(html).toMatch(/role="switch" aria-checked="false" aria-label="Telegram"/);
    expect(html).toContain("The settings are kept.");
    expect(html).toContain("Remove bot");
    expect(html).not.toContain("Needs attention");
    expect(html).not.toContain("Set up<");
  });

  test("say what is wrong and which notifications use another bot", () => {
    state.settings = {
      ...SETTINGS,
      botStatus: "conflict",
      accessDays: 45,
      ownBotChannels: [{ id: 3, name: "Old channel" }],
    };
    const html = render(<TelegramBotSettings />);
    expect(html).toContain("Another app or instance is using this bot");
    expect(html).toContain("Old channel");
    expect(html).toMatch(/<option value="45" selected="">/);
  });
});

describe("Telegram accounts in the profile", () => {
  test("stay hidden while there is nothing to connect to", () => {
    state.account = { ...ACCOUNT, available: false, links: [] };
    expect(render(<AccountTelegramSettings />)).toBe("");
  });

  test("show each connection with its limits", () => {
    const html = render(<AccountTelegramSettings />);
    expect(html).toContain("Alice (@alice)");
    expect(html).toContain("Connected on 2026-05-01 · Systems: 2 · Pauses on 2026-08-01 if unused");
    expect(html).toContain("Allow installing updates");
    expect(html).toContain("Changing your password disconnects");
    expect(html).not.toContain("Taken over");
  });

  test("offer upgrades only when they could work", () => {
    state.account = { ...ACCOUNT, upgradesAvailable: false };
    expect(render(<AccountTelegramSettings />)).not.toContain("Allow installing updates");
    state.account = withLink({ editable: false });
    expect(render(<AccountTelegramSettings />)).not.toContain("Allow installing updates");
  });

  test("explain paused, taken over, and switched off connections", () => {
    state.account = withLink({ paused: true, migrated: true }, { available: false });
    const html = render(<AccountTelegramSettings />);
    expect(html).toContain("Paused");
    expect(html).toContain("This is my account");
    expect(html).toContain("turned Telegram commands off");
    expect(html).not.toContain("Connect another account");
    expect(html).toContain(">Disconnect<");
  });
});

describe("connecting a chat", () => {
  const dialog = () => render(
    <TelegramConnectDialog
      kind="chat"
      title="Connect"
      start={{ id: "x", url: "https://t.me/ops_bot?start=code", expiresAt: "" }}
      question="Is it you?"
      confirmLabel="Yes"
      onConfirm={() => {}}
      onClose={() => {}}
    />,
  );

  test("shows the link, then who used it, or that it expired", () => {
    state.connect = { status: "waiting", botStatus: "ok" };
    expect(dialog()).toContain('href="https://t.me/ops_bot?start=code"');
    expect(dialog()).toContain("Waiting for Telegram");
    state.connect = { status: "waiting", botStatus: "conflict" };
    expect(dialog()).toContain("Another app or instance");
    state.connect = { status: "found", account: { id: "55", name: "Alice", username: null } };
    expect(dialog()).toContain("Is it you?");
    expect(dialog()).toContain("Telegram ID: 55");
    state.connect = { status: "expired" };
    expect(dialog()).toContain("has expired");
    expect(dialog()).not.toContain("t.me");
  });

  test("the notification form shows the chat and where the bot is missing", () => {
    const field = (value = {}) => render(
      <TelegramChatField value={{ chatId: "55", chatDisplayName: "Alice", ownBot: false, ...value }} onChange={() => {}} />,
    );
    expect(field()).toContain("Alice");
    expect(field()).toContain("Change chat");
    expect(field()).not.toContain("its own bot");
    expect(field({ ownBot: true })).toContain("its own bot");
    expect(field({ chatId: "" })).toContain("No chat connected");
    expect(field()).not.toContain("turned off");
    state.settings = { ...SETTINGS, enabled: false };
    expect(field()).toContain("Telegram is turned off.");
    expect(field()).toMatch(/<button[^>]*disabled=""[^>]*>Change chat/);
    state.settings = { ...SETTINGS, tokenStored: false };
    expect(field({ chatId: "" })).toContain('href="/settings?tab=integrations"');
  });
});

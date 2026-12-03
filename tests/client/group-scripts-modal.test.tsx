import { describe, expect, test, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { GroupScriptsModal } from "../../client/components/dashboard/GroupScriptsModal";
import type { ScriptDefinition } from "../../client/lib/scripts";
import type { DashboardGroup } from "../../client/lib/systems";

function script(id: string, name: string, operation: ScriptDefinition["operation"]): ScriptDefinition {
  return {
    id,
    readonly: false,
    name,
    description: null,
    type: "system",
    operation,
    pkgManager: null,
    steps: [],
    parserConfig: null,
    systemInfoConfig: null,
    sourceScriptId: null,
  };
}

const group: DashboardGroup = {
  id: 1,
  name: "db",
  sortOrder: 0,
  updatePriority: 1,
  preUpgradeScriptId: "custom:1",
  preUpgradeSystemId: 3,
  postUpgradeScriptId: null,
  postUpgradeSystemId: null,
  createdAt: "",
  updatedAt: "",
};

function render(scripts: ScriptDefinition[], shown: DashboardGroup = group) {
  return renderToStaticMarkup(
    <MemoryRouter>
      <GroupScriptsModal
        group={shown}
        scripts={scripts}
        systems={[
          { id: 2, name: "zz-node", dashboardGroupId: 1 },
          { id: 3, name: "cluster-manager", dashboardGroupId: null },
          { id: 4, name: "locked", readOnly: 1, dashboardGroupId: 1 },
        ]}
        saving={false}
        onClose={vi.fn()}
        onSave={vi.fn()}
      />
    </MemoryRouter>,
  );
}

describe("GroupScriptsModal", () => {
  test("offers only scripts of each phase and systems that are not read-only, group members first", () => {
    const html = render([
      script("custom:1", "Stop cluster manager", "pre_upgrade"),
      script("custom:2", "Start cluster manager", "post_upgrade"),
      script("custom:3", "Recreate stack", "custom_action"),
    ]);

    const pre = html.slice(html.indexOf('data-group-script-select="pre"'), html.indexOf('data-group-script-system="pre"'));
    expect(pre).toContain("Stop cluster manager");
    expect(pre).not.toContain("Start cluster manager");
    expect(html).not.toContain("Recreate stack");
    expect(html).not.toContain(">locked<");
    expect(html.indexOf("zz-node")).toBeLessThan(html.indexOf("cluster-manager (outside this group)"));
    expect(html).toContain("Group scripts: db");
    expect(html).not.toContain("There are no pre- or post-upgrade scripts yet");
  });

  test("points to the Scripts page when there are no upgrade scripts", () => {
    const html = render([script("custom:3", "Recreate stack", "custom_action")]);

    expect(html).toContain("There are no pre- or post-upgrade scripts yet");
    expect(html).toContain('href="/scripts"');
  });

  test("offers to run a script on each of the group's systems and selects it when set", () => {
    const scripts = [
      script("custom:1", "Stop cluster manager", "pre_upgrade"),
      script("custom:2", "Start cluster manager", "post_upgrade"),
    ];

    const html = render(scripts);
    const preSystems = html.slice(html.indexOf('data-group-script-system="pre"'), html.indexOf("</select>", html.indexOf('data-group-script-system="pre"')));
    expect(preSystems).toContain('<option value="all">Each system of this group in the batch</option>');
    expect(html).not.toContain("data-group-script-all-systems-help");

    const each = render(scripts, {
      ...group,
      preUpgradeSystemId: null,
      preUpgradeAllSystems: 1,
      postUpgradeScriptId: "custom:2",
      postUpgradeAllSystems: 1,
    });
    expect(each).toContain('<option value="all" selected="">Each system of this group in the batch</option>');
    expect(each).toContain('data-group-script-all-systems-help="pre"');
    expect(each).toContain('data-group-script-all-systems-help="post"');
  });
});

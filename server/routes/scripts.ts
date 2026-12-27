import { Hono } from "hono";
import * as notificationRuntime from "../services/notification-runtime";
import { clearPackageInfoCache } from "../services/package-info-service";
import * as scriptService from "../services/script-service";
import { setPackageManagerEnabled } from "../services/system-service";
import { asObject } from "../utils/request-input";

const scripts = new Hono();
const MAX_PARSER_SAMPLE_OUTPUT_LENGTH = 50_000;

/**
 * Added when a script just became the default for its operation: the systems that keep
 * their own choice, which the new default does not reach.
 */
function ownChoicesAfter(
  before: scriptService.ScriptDefinition | null,
  script: scriptService.ScriptDefinition,
): { systemsKeepingOwnChoice?: Array<{ systemId: number; systemName: string }> } {
  if (!script.isDefault || before?.isDefault || script.operation === "custom_action") return {};
  return { systemsKeepingOwnChoice: scriptService.listSystemsKeepingOwnChoice(script.id) };
}

scripts.get("/", (c) => {
  return c.json(scriptService.listScripts());
});

scripts.post("/", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    const script = scriptService.createScript(body as Partial<scriptService.ScriptDefinition>);
    return c.json({ script, ...ownChoicesAfter(null, script) }, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to create script" }, 400);
  }
});

scripts.post("/package-managers", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    const manager = scriptService.createCustomPackageManager({
      name: typeof body.name === "string" ? body.name : "",
      label: typeof body.label === "string" ? body.label : "",
      parserConfig: asObject(body.parserConfig) as scriptService.CustomParserConfig | null,
      configEntries: Array.isArray(body.configEntries) ? body.configEntries : undefined,
    });
    return c.json({ manager }, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to create package manager" }, 400);
  }
});

scripts.get("/package-managers/:name/export", (c) => {
  try {
    const bundle = scriptService.exportCustomPackageManagerBundle(c.req.param("name"));
    c.header("Content-Disposition", `attachment; filename="${bundle.packageManager.name}-package-manager.json"`);
    return c.json(bundle);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to export package manager" }, 400);
  }
});

scripts.post("/package-managers/import", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    const bundle = scriptService.normalizeCustomPackageManagerBundle(body);
    const managerName = bundle.packageManager.name;
    // Replacing is opt-in so an import never overwrites a manager by accident.
    const replace = c.req.query("replace") === "true";
    const existing = scriptService.listPackageManagerDefinitions().find((manager) => manager.name === managerName);
    if (existing?.builtin) {
      return c.json({
        error: `Package manager key "${managerName}" belongs to a built-in package manager. Choose a different key.`,
      }, 409);
    }
    if (existing && !replace) {
      return c.json({
        error: `Package manager key "${managerName}" already exists. Choose a different key.`,
      }, 409);
    }
    const result = scriptService.importCustomPackageManagerBundle(bundle);
    return c.json(result);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to import package manager" }, 400);
  }
});

scripts.put("/package-managers/:name", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    const manager = scriptService.updateCustomPackageManager(c.req.param("name"), {
      label: typeof body.label === "string" ? body.label : "",
      parserConfig: asObject(body.parserConfig) as scriptService.CustomParserConfig | null,
      configEntries: Array.isArray(body.configEntries) ? body.configEntries : undefined,
    });
    return c.json({ manager });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to update package manager" }, 400);
  }
});

// Turns a package manager, built-in or custom, on or off for all systems.
scripts.put("/package-managers/:name/enabled", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (typeof body?.enabled !== "boolean") return c.json({ error: "enabled must be a boolean" }, 400);
  const name = c.req.param("name").trim().toLowerCase();
  if (!scriptService.listPackageManagerDefinitions().some((manager) => manager.name === name)) {
    return c.json({ error: "Package manager not found" }, 404);
  }
  const manager = setPackageManagerEnabled(name, body.enabled);
  clearPackageInfoCache();
  await notificationRuntime.syncSystemState();
  return c.json({ manager });
});

scripts.delete("/package-managers/:name", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  try {
    scriptService.deleteCustomPackageManager(c.req.param("name"), {
      deleteScripts: body?.deleteScripts === true,
    });
    return c.json({ status: "ok" });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to delete package manager" }, 400);
  }
});

scripts.post("/validate-parser", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const output = typeof body.output === "string" ? body.output : "";
  if (output.length > MAX_PARSER_SAMPLE_OUTPUT_LENGTH) {
    return c.json({ error: `output must be ${MAX_PARSER_SAMPLE_OUTPUT_LENGTH} characters or less` }, 400);
  }
  const pkgManager = typeof body.pkgManager === "string" ? body.pkgManager : "custom";
  const parserConfig = asObject(body.parserConfig) as scriptService.CustomParserConfig | null;
  try {
    const updates = scriptService.parseCustomUpdates(pkgManager, parserConfig, [{
      command: "sample",
      stdout: output,
      stderr: "",
      exitCode: 0,
    }]);
    return c.json({ updates });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Parser validation failed" }, 400);
  }
});

scripts.post("/format", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  const command = typeof body.command === "string" ? body.command : "";
  try {
    return c.json({ command: await scriptService.formatShellCommand(command) });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to format command" }, 400);
  }
});

scripts.put("/:id", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    const before = scriptService.getScriptById(c.req.param("id"));
    const script = scriptService.updateScript(c.req.param("id"), body as Partial<scriptService.ScriptDefinition>);
    return c.json({ script, ...ownChoicesAfter(before, script) });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to update script" }, 400);
  }
});

// Switches the systems that keep their own choice for a default script's operation to
// Standard, so they run the default.
scripts.post("/:id/switch-systems-to-default", async (c) => {
  try {
    const raw = await c.req.text();
    const body = raw ? asObject(JSON.parse(raw)) : {};
    if (!body) return c.json({ error: "Invalid request body" }, 400);
    const ids = body.systemIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id) && id > 0))) {
      return c.json({ error: "systemIds must be an array of positive integers" }, 400);
    }
    const updated = scriptService.switchSystemsToDefault(c.req.param("id"), ids);
    return c.json({ updated });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to switch systems to the default" }, 400);
  }
});

scripts.delete("/:id", (c) => {
  try {
    scriptService.deleteScript(c.req.param("id"));
    return c.json({ status: "ok" });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : "Failed to delete script" }, 400);
  }
});

export default scripts;

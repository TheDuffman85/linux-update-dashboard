import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { randomBytes } from "crypto";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { spawnSync } from "node:child_process";
import { watchtowerCommand } from "../../server/ssh/parsers/containers";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { closeDatabase, getDb, initDatabase } from "../../server/db";
import { credentials, systems } from "../../server/db/schema";
import { initEncryptor } from "../../server/security";
import {
  normalizePackageManagerConfigs,
  normalizePackageManagerSecretRefs,
  validateCustomPackageManagerConfigEntries,
  validatePackageManagerConfigsInput,
  validatePackageManagerSecretRefsInput,
} from "../../server/package-manager-configs";
import {
  createCredential,
  deleteCredential,
  listCredentials,
  validateCredentialInput,
} from "../../server/services/credential-service";
import {
  createCustomPackageManager,
  createScript,
  deleteCustomPackageManager,
  exportCustomPackageManagerBundle,
  listPackageManagerDefinitions,
  renderCommandTemplate,
  updateCustomPackageManager,
} from "../../server/services/script-service";
import {
  resolveSecretInput,
  validateSecretRefCredentials,
  withSecretEnvNote,
} from "../../server/services/package-manager-secret-service";
import { buildCommandReference } from "../../server/services/command-reference";
import { buildSudoersPreview } from "../../server/services/sudoers-preview";

const TOKEN = "ghp_exampleTokenValue1234567890";
const SECRET_ENTRY = {
  key: "githubToken",
  description: "GitHub token for API rate limits",
  defaultValue: "",
  secret: true,
  envVar: "RELEASE_TOOL_TOKEN",
  sudoEnvKeep: true,
};

describe("secret config entry validation", () => {
  test("requires a safe environment variable name and an empty default", () => {
    expect(validateCustomPackageManagerConfigEntries([SECRET_ENTRY])).toBeNull();
    expect(validateCustomPackageManagerConfigEntries([{ ...SECRET_ENTRY, envVar: undefined }]))
      .toContain("envVar");
    expect(validateCustomPackageManagerConfigEntries([{ ...SECRET_ENTRY, envVar: "lower" }]))
      .toContain("envVar");
    for (const reserved of ["PATH", "LD_PRELOAD", "BASH_ENV", "SUDO_USER", "LUDASH_X", "PYTHONPATH"]) {
      expect(validateCustomPackageManagerConfigEntries([{ ...SECRET_ENTRY, envVar: reserved }]))
        .toContain("reserved");
    }
    expect(validateCustomPackageManagerConfigEntries([{ ...SECRET_ENTRY, defaultValue: "plain" }]))
      .toContain("defaultValue must be empty");
    expect(validateCustomPackageManagerConfigEntries([
      SECRET_ENTRY,
      { ...SECRET_ENTRY, key: "otherToken" },
    ])).toContain("Duplicate secret environment variable");
  });

  test("never stores plaintext values for secret entries", () => {
    const definitions = [{ name: "release-tool", configEntries: [SECRET_ENTRY, { key: "channel", defaultValue: "stable" }] }];

    expect(normalizePackageManagerConfigs({
      "release-tool": { githubToken: TOKEN, channel: "beta" },
    }, definitions)).toEqual({ "release-tool": { channel: "beta" } });
    expect(validatePackageManagerConfigsInput({
      "release-tool": { githubToken: TOKEN },
    }, definitions)).toContain("secret entry");
  });

  test("validates and normalizes secret references", () => {
    const definitions = [{ name: "release-tool", configEntries: [SECRET_ENTRY, { key: "channel", defaultValue: "stable" }] }];

    expect(validatePackageManagerSecretRefsInput({ "release-tool": { githubToken: 3 } }, definitions)).toBeNull();
    expect(validatePackageManagerSecretRefsInput({ "release-tool": { channel: 3 } }, definitions))
      .toContain("not a secret config entry");
    expect(validatePackageManagerSecretRefsInput({ apt: { githubToken: 3 } }, definitions))
      .toContain("no secret config entries");
    expect(validatePackageManagerSecretRefsInput({ "release-tool": { githubToken: "3; rm" } }, definitions))
      .toContain("credential ID");
    expect(normalizePackageManagerSecretRefs({
      "release-tool": { githubToken: 3, channel: 4 },
      apt: { githubToken: 5 },
    }, definitions)).toEqual({ "release-tool": { githubToken: 3 } });
  });

  test("accepts single-line secret credentials only", () => {
    expect(validateCredentialInput({ name: "token", kind: "secret", payload: { value: TOKEN } })).toBeNull();
    expect(validateCredentialInput({ name: "token", kind: "secret", payload: {} })).toContain("required");
    expect(validateCredentialInput({ name: "token", kind: "secret", payload: { value: "a\nb" } }))
      .toContain("single line");
  });
});

describe("package manager secrets", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ludash-pm-secrets-"));
    initEncryptor(randomBytes(32).toString("base64"));
    initDatabase(join(tempDir, "dashboard.db"));
    createCustomPackageManager({
      name: "release-tool",
      label: "release-tool",
      configEntries: [SECRET_ENTRY, { key: "channel", defaultValue: "stable" }],
    });
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  let systemCounter = 0;
  function insertSystem(secretRefs: unknown, detected: string[] = []): number {
    systemCounter += 1;
    return getDb().insert(systems).values({
      name: `desktop-${systemCounter}`,
      hostname: `desktop-${systemCounter}.local`,
      port: 22,
      authType: "password",
      username: "updater",
      detectedPkgManagers: JSON.stringify(detected),
      pkgManagerSecretRefs: secretRefs ? JSON.stringify(secretRefs) : null,
    }).returning({ id: systems.id }).get().id;
  }

  test("stores secret credentials encrypted and never lists their values", () => {
    const id = createCredential({ name: "release-tool token", kind: "secret", payload: { value: TOKEN } });
    const row = getDb().select().from(credentials).where(eq(credentials.id, id)).get();

    expect(row?.payload).not.toContain(TOKEN);
    expect(JSON.stringify(listCredentials())).not.toContain(TOKEN);
  });

  test("resolves the secret environment for the manager that owns it", () => {
    const credentialId = createCredential({ name: "release-tool token", kind: "secret", payload: { value: TOKEN } });
    const systemId = insertSystem({ "release-tool": { githubToken: credentialId } });
    const system = getDb().select().from(systems).where(eq(systems.id, systemId)).get();

    const secretInput = resolveSecretInput(system, "release-tool");
    expect(secretInput?.envVars).toEqual(["RELEASE_TOOL_TOKEN"]);
    expect(secretInput?.stdinPrefix()).toBe(`${TOKEN}\n`);
    expect(resolveSecretInput(system, "apt")).toBeNull();
    expect(withSecretEnvNote("release-tool show x", secretInput)).toBe(
      "# Secret environment (via stdin): RELEASE_TOOL_TOKEN\nrelease-tool show x",
    );
  });

  test.each(["docker", "podman"] as const)("delivers registry logins only to %s Watchtower runs", engine => {
    const id = createCredential({ name: "Robot", kind: "usernamePassword", payload: { username: "robot", password: TOKEN } });
    const assignments = { [engine]: { "registry:docker.io": id, "registry:ghcr.io": id } };
    expect(validateSecretRefCredentials(assignments)).toBeNull();
    insertSystem(assignments);
    expect(deleteCredential(id).references).toHaveLength(2);
    const system = { pkgManagerSecretRefs: JSON.stringify(assignments) };
    expect(resolveSecretInput(system, engine)).toBeNull();
    expect(resolveSecretInput(system, engine === "docker" ? "podman" : "docker", true)).toBeNull();
    const input = resolveSecretInput(system, engine, true)!;
    const auth = Buffer.from(`robot:${TOKEN}`).toString("base64");
    expect(JSON.parse(input.stdinPrefix())).toEqual({
      auths: { "https://index.docker.io/v1/": { auth }, "ghcr.io": { auth } },
    });
    expect(input.redact(`${auth} ${TOKEN}`)).toBe("*** ***");
    expect(JSON.stringify(input)).not.toContain(auth);

    // Check the actual shell arguments, including both halves of a cooldown upgrade.
    const stub = `${engine}() {
      [ "$9" = "--mount" ] && [ "\${10}" = "type=bind,source=$registry_file,target=/config.json,readonly" ] || return 23
      [ -z "$LUDASH_WATCHTOWER_CONFIG" ] || return 24
      echo "$registry_file" >&2
      cat "$registry_file" >&2
      echo >&2
      printf '{\\n  "containers": []\\n}\\n'
      return "$exit_code"
    }`;
    for (const exitCode of [0, 17]) {
      const command = watchtowerCommand(engine, "all", { watchtowerEnabled: true, watchtowerMinImageAgeHours: 48 });
      const script = input.preamble() + stub + "\n" + command.replace(/^test -S .*$/m, "");
      expect(script).not.toContain(auth);
      expect(script).not.toContain(TOKEN);
      const result = spawnSync("sh", ["-c", script], {
        encoding: "utf8", input: input.stdinPrefix(), env: { ...process.env, exit_code: String(exitCode) },
      });
      expect(result.status, result.stderr).toBe(exitCode);
      const [file, contents, secondFile] = result.stderr.trim().split("\n");
      expect(contents).toBe(input.stdinPrefix().trim());
      if (!exitCode) expect(secondFile).toBe(file);
      expect(existsSync(file)).toBe(false);
    }
  });

  test("uses a secret credential as a registry token, except for Docker Hub", () => {
    const id = createCredential({ name: "PAT", kind: "secret", payload: { value: TOKEN } });
    const assignments = { docker: { "registry:ghcr.io": id } };
    expect(validateSecretRefCredentials(assignments)).toBeNull();
    const input = resolveSecretInput({ pkgManagerSecretRefs: JSON.stringify(assignments) }, "docker", true)!;
    const auth = Buffer.from(`token:${TOKEN}`).toString("base64");
    expect(JSON.parse(input.stdinPrefix())).toEqual({ auths: { "ghcr.io": { auth } } });
    expect(input.redact(`${auth} ${TOKEN}`)).toBe("*** ***");

    for (const host of ["docker.io", "index.docker.io"]) {
      const hub = { docker: { [`registry:${host}`]: id } };
      expect(validateSecretRefCredentials(hub)).toContain("Docker Hub needs a username");
      expect(() => resolveSecretInput({ pkgManagerSecretRefs: JSON.stringify(hub) }, "docker", true))
        .toThrow("Docker Hub needs a username");
    }
    expect(validateSecretRefCredentials({ docker: { "registry:notdocker.io": id } })).toBeNull();
  });

  test("names the colon when a registry username cannot be used", () => {
    const id = createCredential({ name: "Robot", kind: "usernamePassword", payload: { username: "org:robot", password: TOKEN } });
    const assignments = { docker: { "registry:ghcr.io": id } };
    expect(validateSecretRefCredentials(assignments)).toContain("cannot contain a colon");
    expect(() => resolveSecretInput({ pkgManagerSecretRefs: JSON.stringify(assignments) }, "docker", true))
      .toThrow("Registry credential for ghcr.io: the username of a registry login cannot contain a colon");
  });

  test("rejects SSH credentials as secret references", () => {
    const sshCredentialId = createCredential({
      name: "ssh",
      kind: "usernamePassword",
      payload: { username: "root", password: "pw" },
    });

    expect(validateSecretRefCredentials({ "release-tool": { githubToken: sshCredentialId } }))
      .toContain("not a secret credential");
    expect(validateSecretRefCredentials({ "release-tool": { githubToken: 999 } }))
      .toContain("does not exist");
  });

  test("blocks deleting a secret credential that a system references", () => {
    const credentialId = createCredential({ name: "release-tool token", kind: "secret", payload: { value: TOKEN } });
    insertSystem({ "release-tool": { githubToken: credentialId } });

    const result = deleteCredential(credentialId);
    expect(result.ok).toBe(false);
    expect(result.references).toEqual([
      expect.objectContaining({ type: "packageManagerSecret", pkgManager: "release-tool", key: "githubToken" }),
    ]);
  });

  test("rejects config placeholders for secret entries in scripts", () => {
    expect(() => renderCommandTemplate("release-tool --token {{config.githubToken}}", { pkgManager: "release-tool" }))
      .toThrow("secret entry");
    expect(renderCommandTemplate("release-tool --channel {{config.channel}}", { pkgManager: "release-tool" }))
      .toBe("release-tool --channel stable");
    expect(() => createScript({
      name: "Check",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "release-tool",
      steps: [{ label: "Check", command: "echo {{config.githubToken}}" }],
    })).toThrow("secret entry");
  });

  test("exports secret entry definitions without any values", () => {
    const credentialId = createCredential({ name: "release-tool token", kind: "secret", payload: { value: TOKEN } });
    insertSystem({ "release-tool": { githubToken: credentialId } });

    const bundle = exportCustomPackageManagerBundle("release-tool");
    expect(bundle.packageManager.configEntries).toContainEqual(SECRET_ENTRY);
    expect(JSON.stringify(bundle)).not.toContain(TOKEN);
  });

  test("prunes references when an entry stops being secret or the manager is deleted", () => {
    const credentialId = createCredential({ name: "release-tool token", kind: "secret", payload: { value: TOKEN } });
    const systemId = insertSystem({ "release-tool": { githubToken: credentialId } });

    updateCustomPackageManager("release-tool", {
      label: "release-tool",
      configEntries: [{ key: "githubToken", defaultValue: "" }],
    });
    expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.pkgManagerSecretRefs)
      .toBeNull();

    updateCustomPackageManager("release-tool", { label: "release-tool", configEntries: [SECRET_ENTRY] });
    getDb().update(systems)
      .set({ pkgManagerSecretRefs: JSON.stringify({ "release-tool": { githubToken: credentialId } }) })
      .where(eq(systems.id, systemId))
      .run();
    deleteCustomPackageManager("release-tool");
    expect(getDb().select().from(systems).where(eq(systems.id, systemId)).get()?.pkgManagerSecretRefs)
      .toBeNull();
    expect(listPackageManagerDefinitions().some((manager) => manager.name === "release-tool")).toBe(false);
  });

  test("adds an env_keep rule for active managers without changing command rules", () => {
    const withoutSecret = (() => {
      const systemId = insertSystem(null, ["apt"]);
      return buildCommandReference({
        ...getDb().select().from(systems).where(eq(systems.id, systemId)).get()!,
      });
    })();
    expect(withoutSecret.envKeep).toEqual([]);
    expect(buildSudoersPreview({ username: "updater", commandReference: withoutSecret }).content)
      .not.toContain("env_keep");

    createScript({
      name: "Check release-tool",
      type: "package_manager",
      operation: "check_updates",
      pkgManager: "release-tool",
      isDefault: true,
      steps: [{ label: "Check", command: "{{sudo:release-tool show obsidian}}" }],
      parserConfig: { updateRegex: "^(?<packageName>\\S+) (?<currentVersion>\\S+) (?<newVersion>\\S+)$" },
    });
    const systemId = insertSystem(null, ["apt", "release-tool"]);
    const reference = buildCommandReference(getDb().select().from(systems).where(eq(systems.id, systemId)).get()!);
    const preview = buildSudoersPreview({ username: "updater", commandReference: reference });

    expect(reference.envKeep).toEqual([{ envVar: "RELEASE_TOOL_TOKEN", pkgManager: "release-tool", key: "githubToken" }]);
    expect(preview.content).toContain('Defaults:updater env_keep += "RELEASE_TOOL_TOKEN"');
    expect(preview.content).toContain("release-tool show obsidian");
    expect(preview.content).not.toContain(TOKEN);
  });
});

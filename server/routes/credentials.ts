import { Hono } from "hono";
import { isSystemConnectionUniqueConstraintError } from "../db";
import * as credentialService from "../services/credential-service";
import { clearPackageInfoCache } from "../services/package-info-service";
import { asObject, parseId } from "../utils/request-input";

const credentialsRouter = new Hono<{ Variables: { apiToken?: boolean } }>();

const API_ACCESS_ERROR = "apiAccess must be a boolean";

function parseCredentialIdList(input: unknown): number[] | null {
  if (!Array.isArray(input)) return null;

  const ids = input.map((value) => Number(value));
  if (!ids.every((id) => Number.isInteger(id) && id > 0)) return null;

  return ids;
}

credentialsRouter.get("/", (c) => {
  const kind = c.req.query("kind");
  const credentials = credentialService.listCredentials({
    kind: kind as credentialService.CredentialKind | undefined,
    apiAccessOnly: c.get("apiToken") === true,
  });
  return c.json({ credentials });
});

credentialsRouter.put("/reorder", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  const credentialIds = parseCredentialIdList(body?.credentialIds);

  if (!credentialIds) {
    return c.json({ error: "credentialIds must be an array of positive integers" }, 400);
  }

  try {
    credentialService.reorderCredentials(credentialIds);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reorder credentials";
    return c.json({ error: message }, 400);
  }

  return c.json({ status: "ok" });
});

credentialsRouter.get("/:id", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid credential ID" }, 400);
  const credential = credentialService.getCredential(id);
  // A token is not told that a credential it may not use exists.
  if (!credential || (c.get("apiToken") === true && !credential.apiAccess)) return c.json({ error: "Credential not found" }, 404);
  return c.json({ credential });
});

credentialsRouter.post("/", async (c) => {
  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }

  if (body.apiAccess !== undefined && typeof body.apiAccess !== "boolean") {
    return c.json({ error: API_ACCESS_ERROR }, 400);
  }

  const kind = body.kind as credentialService.CredentialKind;
  const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
    ? body.payload as Record<string, string>
    : {};
  const error = credentialService.validateCredentialInput({
    name: String(body.name || ""),
    kind,
    payload,
  });
  if (error) return c.json({ error }, 400);

  const id = credentialService.createCredential({
    name: String(body.name),
    kind,
    payload,
    apiAccess: body.apiAccess,
  });
  return c.json({ id }, 201);
});

credentialsRouter.put("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid credential ID" }, 400);

  const existing = credentialService.getCredentialRow(id);
  if (!existing) return c.json({ error: "Credential not found" }, 404);

  const body = asObject(await c.req.json().catch(() => null));
  if (!body) {
    return c.json({ error: "Invalid request body" }, 400);
  }
  if (body.apiAccess !== undefined && typeof body.apiAccess !== "boolean") {
    return c.json({ error: API_ACCESS_ERROR }, 400);
  }

  const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
    ? body.payload as Record<string, string>
    : {};
  const error = credentialService.validateCredentialInput({
    name: String(body.name || ""),
    kind: existing.kind as credentialService.CredentialKind,
    payload,
  }, credentialService.parseCredentialPayload(existing.payload))
    ?? credentialService.validateCredentialUse(id, payload);
  if (error) return c.json({ error }, 400);

  try {
    credentialService.updateCredential(id, {
      name: String(body.name),
      payload,
      apiAccess: body.apiAccess,
    });
  } catch (error) {
    if (isSystemConnectionUniqueConstraintError(error)) {
      return c.json({
        error: "This username would duplicate an existing system with the same hostname, port and ProxyJump host. Choose another username or edit the linked systems first.",
      }, 409);
    }
    throw error;
  }
  // A changed login can reach another account or host; read package details again.
  clearPackageInfoCache();
  return c.json({ ok: true });
});

credentialsRouter.delete("/:id", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid credential ID" }, 400);

  const result = credentialService.deleteCredential(id);
  if (!result.ok) {
    if (result.references) {
      return c.json({
        error: "Credential is still in use",
        references: result.references,
      }, 409);
    }
    return c.json({ error: "Credential not found" }, 404);
  }

  return c.json({ ok: true });
});

export default credentialsRouter;

import { Hono, type Context } from "hono";
import * as customLinkService from "../services/custom-link-service";
import { CUSTOM_LINK_PLACEHOLDERS, CustomLinkValidationError } from "../../shared/custom-links";

const customLinks = new Hono();

function parseId(value: string): number | null {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function errorResponse(c: Context, error: unknown) {
  if (error instanceof CustomLinkValidationError) {
    // The code and values let the client show the error in the user's language.
    return c.json({ error: error.message, code: error.code, values: error.values }, 400);
  }
  if (error instanceof customLinkService.CustomLinkNotFoundError) {
    return c.json({ error: error.message }, 404);
  }
  if (error instanceof customLinkService.CustomLinkOrderError) {
    return c.json({ error: error.message }, 400);
  }
  throw error;
}

customLinks.get("/", (c) => {
  return c.json({
    links: customLinkService.listCustomLinks(),
    placeholders: CUSTOM_LINK_PLACEHOLDERS,
  });
});

customLinks.post("/", async (c) => {
  const body = await readBody(c);
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  try {
    return c.json({ link: customLinkService.createCustomLink(body) }, 201);
  } catch (error) {
    return errorResponse(c, error);
  }
});

// Before "/:id", which would take "reorder" for an ID.
customLinks.put("/reorder", async (c) => {
  const body = await readBody(c);
  const linkIds = body?.linkIds;
  if (!Array.isArray(linkIds) || !linkIds.every((id) => Number.isSafeInteger(id) && id > 0)) {
    return c.json({ error: "linkIds must be an array of positive integers" }, 400);
  }
  try {
    customLinkService.reorderCustomLinks(linkIds as number[]);
    return c.json({ status: "ok" });
  } catch (error) {
    return errorResponse(c, error);
  }
});

customLinks.put("/:id", async (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid custom link ID" }, 400);
  const body = await readBody(c);
  if (!body) return c.json({ error: "Invalid request body" }, 400);
  if (body.isDefault !== undefined && typeof body.isDefault !== "boolean") {
    return c.json({ error: "isDefault must be a boolean" }, 400);
  }
  try {
    return c.json({ link: customLinkService.updateCustomLink(id, body) });
  } catch (error) {
    return errorResponse(c, error);
  }
});

customLinks.delete("/:id", (c) => {
  const id = parseId(c.req.param("id"));
  if (!id) return c.json({ error: "Invalid custom link ID" }, 400);
  try {
    customLinkService.deleteCustomLink(id);
    return c.json({ status: "ok" });
  } catch (error) {
    return errorResponse(c, error);
  }
});

export default customLinks;

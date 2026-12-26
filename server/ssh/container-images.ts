import type { ContainerEngine } from "../../shared/containers";

export interface ContainerImage {
  /** Image ID without the "sha256:" prefix. */
  id: string;
  /** References such as "ghcr.io/owner/app@sha256:…". Empty for most images built locally. */
  digests: string[];
  /** The version label, if it can be trusted. */
  version: string | null;
}

/** Images by short ID. */
export type ContainerImages = Map<string, ContainerImage>;

/** The 12 characters that engines and Watchtower show of an ID. */
export function shortId(id: string): string {
  return id.replace(/^sha256:/, "").slice(0, 12);
}

/** The end of a reference with a digest. SHA-256 is the usual algorithm, but not the only one. */
const DIGEST = /@([a-z0-9]+(?:[+._-][a-z0-9]+)*):([a-f0-9]{32,})$/;
const IMAGE_LINE = /^@image (.*)$/gm;
const VERSION_LABEL = "org.opencontainers.image.version";
const SOURCE_LABEL = "org.opencontainers.image.source";

/** Split the opening braces across shell quotes, so that the dashboard does not expand them as its own template. */
export function goTemplate(format: string): string {
  return format.replaceAll("{{", "{''{");
}

/**
 * A command that prints an "@image" line with a JSON array for each local image. It never
 * contacts a registry. Images that no longer exist are left out without an error. The line
 * has no tabs, because older Podman versions replace them with spaces. `redirect` can send
 * the lines elsewhere, such as ">&2".
 */
export function inspectImagesCommand(engine: ContainerEngine, images: string, redirect = ""): string {
  const format = goTemplate(
    `@image ["{{.Id}}",{{json .RepoDigests}}{{with .Config}}{{with .Labels}},{{json (index . "${VERSION_LABEL}")}},{{json (index . "${SOURCE_LABEL}")}}{{end}}{{end}}]`,
  );
  return `${engine} image inspect --format '${format}' ${images}${redirect && ` ${redirect}`} 2>/dev/null || :`;
}

/**
 * Images inherit the labels of their base image. A base such as Ubuntu sets a version but no
 * source, so a version without a source is not the application's. Names such as "latest" say nothing.
 */
function trustedVersion(version: unknown, source: unknown): string | null {
  return typeof version === "string" && typeof source === "string" && source.trim()
    && /^(?=.*\d)[\w.+:~-]{1,64}$/.test(version.trim())
    ? version.trim()
    : null;
}

/** Remove the "@image" lines from command output and return what they say. */
export function extractImages(stdout: string): { rest: string; images: ContainerImages } {
  const images: ContainerImages = new Map();
  const rest = stdout.replace(IMAGE_LINE, (_, json: string) => {
    try {
      const [id, digests, version, source] = JSON.parse(json);
      if (typeof id === "string" && id) {
        images.set(shortId(id), {
          id: id.replace(/^sha256:/, ""),
          digests: Array.isArray(digests) ? digests.filter(digest => typeof digest === "string" && DIGEST.test(digest)) : [],
          version: trustedVersion(version, source),
        });
      }
    } catch {
      // Without details, the caller falls back to what it knows about the container.
    }
    return "";
  });
  return { rest, images };
}

/** "nginx:1" and "docker.io/library/nginx@sha256:…" name the same repository. */
function repository(reference: string): string {
  return reference
    .replace(/@.*$/, "")
    .replace(/:[^/:]*$/, "")
    .replace(/^(?:index\.)?docker\.io\//, "")
    .replace(/^library\//, "");
}

/**
 * The digest of an image in its registry, or its ID if it has none, shortened like an image ID.
 * An image can have several digests, even in one repository. The one the reference pins is always
 * right, also if the engine does not list it.
 */
export function imageDigest(image: Pick<ContainerImage, "id" | "digests">, reference: string): string {
  const digest = DIGEST.test(reference)
    ? reference
    : image.digests.find(entry => repository(entry) === repository(reference)) ?? image.digests[0];
  const [, algorithm, hash] = DIGEST.exec(digest ?? "") ?? ["", "sha256", image.id];
  return `${algorithm}:${shortId(hash)}`;
}

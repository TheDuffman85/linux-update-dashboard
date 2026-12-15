const DEFAULT_IMAGE = "docker.io/nickfedor/watchtower";
// Pinned, so a new Watchtower release is only used after it was tested here.
const DEFAULT_TAG = "1.25.0";

// Both values end up in a shell command on the managed systems, so only plain
// image references are accepted: an optional registry host and port, then the path.
const IMAGE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?(?::\d{1,5})?\/)?[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/;
const TAG = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/;

/** The Watchtower image to run, with its tag. Throws when an override is invalid. */
export function getWatchtowerImage(env: NodeJS.ProcessEnv = process.env): string {
  const image = env.LUDASH_WATCHTOWER_IMAGE?.trim() || DEFAULT_IMAGE;
  const tag = env.LUDASH_WATCHTOWER_TAG?.trim() || DEFAULT_TAG;
  if (!IMAGE.test(image)) {
    throw new Error(
      "LUDASH_WATCHTOWER_IMAGE must be an image name without a tag, such as registry.example.com/nickfedor/watchtower. Set the tag with LUDASH_WATCHTOWER_TAG.",
    );
  }
  if (!TAG.test(tag)) {
    throw new Error(`LUDASH_WATCHTOWER_TAG must be an image tag, such as ${DEFAULT_TAG}`);
  }
  return `${image}:${tag}`;
}

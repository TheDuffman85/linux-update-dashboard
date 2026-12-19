/** Release or dev build label, linked to its release or commit, with the build date as tooltip. */
export function AppVersion({ linkClass = "hover:text-blue-300" }: { linkClass?: string }) {
  if (!__APP_VERSION__) return null;

  const isDev = __APP_BRANCH__ === "dev";
  const label = isDev ? __APP_VERSION__ : `v${__APP_VERSION__}`;
  const title = __APP_BUILD_DATE__ || undefined;

  if (!__APP_REPO_URL__) {
    return <span title={title}>{label}</span>;
  }

  const href = isDev
    ? `${__APP_REPO_URL__}/commit/${__APP_COMMIT_HASH__}`
    : `${__APP_REPO_URL__}/releases/tag/${__APP_VERSION__.replace(/^dev-/, "")}`;

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={title}
      className={`transition-colors ${linkClass}`}
    >
      {label}
    </a>
  );
}

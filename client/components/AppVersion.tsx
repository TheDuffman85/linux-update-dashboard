/** Release or dev build label, linked to its release or commit, with the build date as tooltip. */
export function AppVersion({ className }: { className?: string }) {
  if (!__APP_VERSION__) return null;

  const isDev = __APP_BRANCH__ === "dev";
  const label = isDev ? __APP_VERSION__ : `v${__APP_VERSION__}`;
  const title = __APP_BUILD_DATE__ || undefined;

  if (!__APP_REPO_URL__) {
    return <span className={className} title={title}>{label}</span>;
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
      className={`hover:text-blue-300 transition-colors ${className ?? ""}`}
    >
      {label}
    </a>
  );
}

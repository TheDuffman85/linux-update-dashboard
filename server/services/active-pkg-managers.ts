/** The package managers found on a system that are not turned off. */
export function getActivePkgManagers(system: {
  detectedPkgManagers: string | null;
  disabledPkgManagers: string | null;
  pkgManager: string | null;
}): string[] {
  const detected: string[] = system.detectedPkgManagers
    ? JSON.parse(system.detectedPkgManagers)
    : system.pkgManager
      ? [system.pkgManager]
      : [];
  const disabled: string[] = system.disabledPkgManagers
    ? JSON.parse(system.disabledPkgManagers)
    : [];
  return detected.filter((m) => !disabled.includes(m));
}

/** The package managers the dashboard supports out of the box, in display order. */
export const BUILTIN_PACKAGE_MANAGERS: readonly string[] = [
  "apt",
  "dnf",
  "yum",
  "pacman",
  "apk",
  "flatpak",
  "snap",
  "deb-get",
];

export const BUILTIN_PACKAGE_MANAGER_LABELS: Readonly<Record<string, string>> = {
  apt: "APT",
  dnf: "DNF",
  yum: "YUM",
  pacman: "Pacman",
  apk: "APK",
  flatpak: "Flatpak",
  snap: "Snap",
  "deb-get": "deb-get",
};

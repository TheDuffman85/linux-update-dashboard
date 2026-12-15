/** The package managers the dashboard supports out of the box, in display order. */
export const BUILTIN_PACKAGE_MANAGERS: readonly string[] = [
  "apt",
  "dnf",
  "yum",
  "pacman",
  "apk",
  "pkg",
  "flatpak",
  "snap",
  "deb-get",
  "docker",
  "podman",
];

export const BUILTIN_PACKAGE_MANAGER_LABELS: Readonly<Record<string, string>> = {
  apt: "APT",
  dnf: "DNF",
  yum: "YUM",
  pacman: "Pacman",
  apk: "APK",
  pkg: "pkg",
  flatpak: "Flatpak",
  snap: "Snap",
  "deb-get": "deb-get",
  docker: "Docker",
  podman: "Podman",
};

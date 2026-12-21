import {
  createContext,
  useContext,
  useState,
  useCallback,
  type ReactNode,
} from "react";
import {
  useUpgradeAll,
  useUpgradePackage,
  useUpgradePackages,
  type DefaultUpgradeModeOverride,
} from "../lib/updates";

interface UpgradeEntry {
  type: "all" | "package";
  packageName?: string;
  packageNames?: string[];
  addedAt: number;
}

interface UpgradeCallbacks {
  onSuccess?: (data: any) => void;
  onError?: (err: Error) => void;
}

interface UpgradeAllOptions {
  /** Upgrades only the packages of this manager. */
  pkgManager?: string;
  defaultUpgradeModeOverride?: DefaultUpgradeModeOverride;
}

interface UpgradeContextType {
  upgradingSystems: Map<number, UpgradeEntry>;
  upgradeAll: (
    systemId: number,
    optionsOrCallbacks?: UpgradeAllOptions | UpgradeCallbacks,
    callbacks?: UpgradeCallbacks
  ) => Promise<void>;
  upgradePackage: (
    systemId: number,
    packageName: string,
    callbacks?: UpgradeCallbacks
  ) => void;
  upgradePackages: (
    systemId: number,
    packageNames: string[],
    callbacks?: UpgradeCallbacks,
    options?: Pick<UpgradeAllOptions, "pkgManager">
  ) => void;
  isUpgrading: (systemId: number) => boolean;
  removeUpgrading: (systemId: number) => void;
  upgradingCount: number;
}

const UpgradeContext = createContext<UpgradeContextType | null>(null);

export function UpgradeProvider({ children }: { children: ReactNode }) {
  const [upgradingSystems, setUpgradingSystems] = useState<
    Map<number, UpgradeEntry>
  >(new Map());

  const upgradeAllMutation = useUpgradeAll();
  const upgradePackageMutation = useUpgradePackage();
  const upgradePackagesMutation = useUpgradePackages();

  const addUpgrading = useCallback(
    (systemId: number, entry: UpgradeEntry) => {
      setUpgradingSystems((prev) => new Map(prev).set(systemId, entry));
    },
    []
  );

  const removeUpgrading = useCallback((systemId: number) => {
    setUpgradingSystems((prev) => {
      const next = new Map(prev);
      next.delete(systemId);
      return next;
    });
  }, []);

  const upgradeAll = useCallback(
    async (
      systemId: number,
      optionsOrCallbacks?: UpgradeAllOptions | UpgradeCallbacks,
      callbacks?: UpgradeCallbacks
    ) => {
      const options =
        optionsOrCallbacks &&
        ("onSuccess" in optionsOrCallbacks || "onError" in optionsOrCallbacks)
          ? undefined
          : optionsOrCallbacks as UpgradeAllOptions | undefined;
      const resolvedCallbacks =
        optionsOrCallbacks &&
        ("onSuccess" in optionsOrCallbacks || "onError" in optionsOrCallbacks)
          ? optionsOrCallbacks as UpgradeCallbacks
          : callbacks;
      addUpgrading(systemId, { type: "all", addedAt: Date.now() });
      try {
        const data = await upgradeAllMutation.mutateAsync({
          systemId,
          defaultUpgradeModeOverride: options?.defaultUpgradeModeOverride,
          pkgManager: options?.pkgManager,
        });
        removeUpgrading(systemId);
        resolvedCallbacks?.onSuccess?.(data);
      } catch (err) {
        removeUpgrading(systemId);
        resolvedCallbacks?.onError?.(err as Error);
      }
    },
    [upgradeAllMutation, addUpgrading, removeUpgrading]
  );

  const upgradePackage = useCallback(
    (systemId: number, packageName: string, callbacks?: UpgradeCallbacks) => {
      addUpgrading(systemId, {
        type: "package",
        packageName,
        packageNames: [packageName],
        addedAt: Date.now(),
      });
      upgradePackageMutation.mutate(
        { systemId, packageName },
        {
          onSuccess: (data) => {
            removeUpgrading(systemId);
            callbacks?.onSuccess?.(data);
          },
          onError: (err) => {
            removeUpgrading(systemId);
            callbacks?.onError?.(err);
          },
        }
      );
    },
    [upgradePackageMutation, addUpgrading, removeUpgrading]
  );

  const upgradePackages = useCallback(
    (
      systemId: number,
      packageNames: string[],
      callbacks?: UpgradeCallbacks,
      options?: Pick<UpgradeAllOptions, "pkgManager">
    ) => {
      const normalizedPackageNames = Array.from(new Set(packageNames));
      addUpgrading(systemId, {
        type: "package",
        packageName: normalizedPackageNames[0],
        packageNames: normalizedPackageNames,
        addedAt: Date.now(),
      });
      upgradePackagesMutation.mutate(
        { systemId, packageNames: normalizedPackageNames, pkgManager: options?.pkgManager },
        {
          onSuccess: (data) => {
            removeUpgrading(systemId);
            callbacks?.onSuccess?.(data);
          },
          onError: (err) => {
            removeUpgrading(systemId);
            callbacks?.onError?.(err);
          },
        }
      );
    },
    [upgradePackagesMutation, addUpgrading, removeUpgrading]
  );

  const isUpgrading = useCallback(
    (systemId: number) => upgradingSystems.has(systemId),
    [upgradingSystems]
  );

  return (
    <UpgradeContext.Provider
      value={{
        upgradingSystems,
        upgradeAll,
        upgradePackage,
        upgradePackages,
        isUpgrading,
        removeUpgrading,
        upgradingCount: upgradingSystems.size,
      }}
    >
      {children}
    </UpgradeContext.Provider>
  );
}

export function useUpgrade() {
  const ctx = useContext(UpgradeContext);
  if (!ctx)
    throw new Error("useUpgrade must be used within UpgradeProvider");
  return ctx;
}

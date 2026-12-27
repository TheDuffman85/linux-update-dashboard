import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useToast } from "../../context/ToastContext";
import { CredentialForm } from "../credentials/CredentialForm";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Badge } from "../Badge";
import { TabPanel, Tabs, tabId, tabPanelId } from "../Tabs";
import {
  useCreateCredential,
  useCredentials,
  type CredentialInput,
} from "../../lib/credentials";
import { SSH_CREDENTIAL_KINDS } from "../../lib/credential-form";
import { validateSystemForm } from "../../lib/system-form-validation";
import { useRevokeHostKey, useSystems, useTestConnection } from "../../lib/systems";
import type { PackageManagerConfigs, PackageManagerSecretRefs } from "../../lib/package-manager-configs";
import {
  getHostKeyStatusBadgeLabel,
  type HostKeyStatus,
} from "../../lib/host-key-status";
import { useScripts } from "../../lib/scripts";
import { ScriptDefinitionsLoadError } from "./ScriptDefinitionsLoadError";
import { PackageManagerSecretModal } from "./PackageManagerSettingsFields";
import { SystemFormPackageManagers } from "./SystemFormPackageManagers";
import { SystemFormScripts } from "./SystemFormScripts";
import { SystemFormCustomLinks } from "./SystemFormCustomLinks";
import { ContainerDetectionWarnings } from "./ContainerDetectionWarnings";
import { usePackageManagerDraft } from "../../hooks/usePackageManagerDraft";
import { useScriptOverridesDraft } from "../../hooks/useScriptOverridesDraft";
import { useCustomLinksDraft } from "../../hooks/useCustomLinksDraft";
import { useCustomLinksEnabled, type SystemCustomLinkChoices } from "../../lib/custom-links";
import type { ContainerDetectionWarning } from "../../../shared/containers";
import {
  getChangedPackageManagerFields,
  getDetectionSettings,
  getDetectionToSave,
  managersChangedSinceDetection,
  keepsConnectionAndOptions,
  PACKAGE_MANAGER_ORDER,
} from "../../lib/system-package-managers";
import { useI18n } from "../../lib/i18n";

interface SystemFormData {
  name: string;
  hostname: string;
  port: number;
  credentialId: number;
  proxyJumpSystemId?: number | null;
  hostKeyVerificationEnabled: boolean;
  validatedConfigToken?: string;
  sudoPassword?: string;
  disabledPkgManagers?: string[];
  detectedPkgManagers?: string[];
  detectionRevision?: string;
  redetectPkgManagers?: boolean;
  pkgManagerConfigs?: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
  /** Managers to forget on an existing system: the server drops their script overrides too. */
  removedPkgManagers?: string[];
  autoHideKeptBackUpdates?: boolean;
  hidden?: boolean;
  repositorySourceEditingEnabled?: boolean;
  serviceRestartEnabled?: boolean;
  serviceRestartNeedrestart?: boolean;
  readOnly?: boolean;
  /** For a new system: all of its script overrides. */
  scriptOverrides?: Record<string, string | null | undefined>;
  /** For an existing system: the overrides that changed, with null for one to remove. */
  scriptOverrideChanges?: Record<string, string | null>;
  customLinks?: SystemCustomLinkChoices;
  sourceSystemId?: number;
  /** For a new system: false leaves the first check for later. */
  checkForUpdates?: boolean;
}

/** What a form saves that left the connection and options as they were. */
export type SystemSettingsData = ReturnType<typeof getChangedPackageManagerFields>
  & Pick<SystemFormData, "scriptOverrideChanges" | "customLinks">;

type SystemFormTab = "connection" | "packageManagers" | "scripts" | "customLinks" | "options";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

function isHostKeyErrorMessage(message: string | null | undefined): boolean {
  return /HostKeyVerificationError|SSH host key approval required|SSH host key verification failed/i.test(
    message ?? ""
  );
}

export function SystemForm({
  initial,
  systemId,
  sourceSystemId,
  onSubmit,
  onSubmitWithoutConnection,
  onCancel,
  loading = false,
}: {
  initial?: Omit<Partial<SystemFormData>, "autoHideKeptBackUpdates"> & {
    detectedPkgManagers?: string[] | null;
    disabledPkgManagers?: string[] | null;
    pkgManagerConfigs?: PackageManagerConfigs | null;
    pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
    pkgManagersDetectionStale?: number;
    autoHideKeptBackUpdates?: number;
    approvedHostKey?: string | null;
    trustedHostKeyFingerprintSha256?: string | null;
    hostKeyStatus?: HostKeyStatus;
    scriptOverrides?: Record<string, string>;
  };
  systemId?: number;
  sourceSystemId?: number;
  onSubmit: (data: SystemFormData) => void;
  /**
   * Takes the place of `onSubmit` when the connection and options of an existing system
   * were not touched, so saving does not undo a change made to them elsewhere meanwhile.
   */
  onSubmitWithoutConnection?: (data: SystemSettingsData) => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
  const tabsId = useId();
  const [tab, setTab] = useState<SystemFormTab>("connection");
  // What was clicked can be gone with its tab, so the focus moves to the one that opens.
  const goToTab = (next: SystemFormTab) => {
    if (document.getElementById(tabPanelId(tabsId, next))?.hidden === false) return;
    flushSync(() => setTab(next));
    document.getElementById(tabId(tabsId, next))?.focus();
  };
  const testConnection = useTestConnection();
  const revokeHostKey = useRevokeHostKey();
  const createCredential = useCreateCredential();
  const { data: allCredentials } = useCredentials();
  const { data: allSystems } = useSystems();
  const scripts = useScripts();
  const scriptsData = scripts.data;
  // A duplicate takes over its source's package manager settings and script
  // overrides, which are sent as read against the definitions: without them,
  // they would be sent empty.
  const waitsForDefinitions = systemId === undefined && sourceSystemId !== undefined && !scriptsData;
  const { addToast } = useToast();
  const credentials =
    allCredentials?.filter((credential) =>
      SSH_CREDENTIAL_KINDS.includes(credential.kind)
    ) || [];
  const availableSystems =
    allSystems?.filter((system) => system.id !== systemId) || [];
  const [testResult, setTestResult] = useState<{
    success: boolean;
    message: string;
    debugRef?: string;
    serverBanner?: string;
  } | null>(null);
  const [validatedConfigToken, setValidatedConfigToken] = useState<string | null>(null);
  const [name, setName] = useState(initial?.name || "");
  const [hostname, setHostname] = useState(initial?.hostname || "");
  const [port, setPort] = useState(initial?.port || 22);
  const [credentialId, setCredentialId] = useState<number>(initial?.credentialId || 0);
  const [proxyJumpSystemId, setProxyJumpSystemId] = useState<number | null>(
    initial?.proxyJumpSystemId ?? null
  );
  const [hostKeyVerificationEnabled, setHostKeyVerificationEnabled] = useState(
    initial?.hostKeyVerificationEnabled !== undefined
      ? initial.hostKeyVerificationEnabled !== false
      : true
  );
  const [sudoPassword, setSudoPassword] = useState("");
  // What a connection test here detected, for the address and login it was tested with.
  // They can change afterwards, or while it runs, and then it is about another system.
  const connectionKey = JSON.stringify([hostname.trim(), port, credentialId, proxyJumpSystemId]);
  const [initialConnectionKey] = useState(connectionKey);
  // Without checking the host key, another machine can have answered at the same address.
  const testedConnectionKey = JSON.stringify([connectionKey, hostKeyVerificationEnabled]);
  const currentConnection = useRef(testedConnectionKey);
  currentConnection.current = testedConnectionKey;
  const [lastDetection, setLastDetection] = useState<{
    connection: string;
    managers: string[];
    /** The settings it was made with, or null while the definitions to tell were missing. */
    settings: Record<string, string> | null;
    revision?: string;
    warnings?: ContainerDetectionWarning[];
  } | null>(null);
  const [incompleteDetection, setIncompleteDetection] = useState<{
    connection: string;
    warnings?: ContainerDetectionWarning[];
  } | null>(null);
  const detection = lastDetection?.connection === testedConnectionKey ? lastDetection : null;
  const savedManagers = initial?.detectedPkgManagers ?? [];
  const detectedManagers = detection?.managers ?? savedManagers;
  const [hidden, setHidden] = useState(initial?.hidden === true);
  const [readOnly, setReadOnly] = useState(initial?.readOnly === true);
  const [checkForUpdates, setCheckForUpdates] = useState(true);
  const [repositorySourceEditingEnabled, setRepositorySourceEditingEnabled] = useState(
    initial?.repositorySourceEditingEnabled === true
  );
  const [serviceRestartEnabled, setServiceRestartEnabled] = useState(
    initial?.serviceRestartEnabled === true
  );
  const [serviceRestartNeedrestart, setServiceRestartNeedrestart] = useState(
    initial?.serviceRestartNeedrestart === true
  );
  // Set once this form approved or revoked a host key. The server stores that
  // at once and turns needrestart off, here and behind a changed jump host, so
  // saving the checkbox as it was loaded would turn it back on for a new host.
  const [hostKeyTrustChanged, setHostKeyTrustChanged] = useState(false);
  // needrestart runs as root, so a new SSH target needs a fresh opt-in once its
  // package is confirmed patched; the server turns it off on a target change too.
  // The trusted host key is part of the target: a new key can mean a new machine.
  const sshTargetChanged = systemId !== undefined && (
    hostname !== (initial?.hostname || "") ||
    port !== (initial?.port || 22) ||
    credentialId !== (initial?.credentialId || 0) ||
    proxyJumpSystemId !== (initial?.proxyJumpSystemId ?? null) ||
    hostKeyVerificationEnabled !== (initial?.hostKeyVerificationEnabled !== false) ||
    hostKeyTrustChanged
  );
  const selectedProxyJumpSystem =
    availableSystems.find((system) => system.id === proxyJumpSystemId) ?? null;
  const getChallengeSystemName = (challengeSystemId?: number) => {
    if (!challengeSystemId) return null;
    return allSystems?.find((system) => system.id === challengeSystemId)?.name ?? null;
  };
  const [pendingTrustChallenge, setPendingTrustChallenge] = useState<{
    token: string;
    challenges: Array<{
      systemId?: number;
      role: "jump" | "target";
      host: string;
      port: number;
      algorithm: string;
      fingerprintSha256: string;
      rawKey: string;
    }>;
  } | null>(null);
  const [approvedHostKey, setApprovedHostKey] = useState<string | null>(
    initial?.approvedHostKey ?? null
  );
  const [approvedHostKeyFingerprint, setApprovedHostKeyFingerprint] = useState<string | null>(
    initial?.trustedHostKeyFingerprintSha256 ?? null
  );
  const [hostKeyStatus, setHostKeyStatus] = useState<HostKeyStatus>(
    initial?.hostKeyStatus ?? (initial?.approvedHostKey ? "verified" : "needs_approval")
  );
  // An approved key is stored right away for the address a system is saved with. For any other
  // one, only the token of the test it was approved in has it, and it is lost with that.
  const [hostKeyApprovalUnsaved, setHostKeyApprovalUnsaved] = useState(false);
  const [showUnapprovedSaveWarning, setShowUnapprovedSaveWarning] = useState(false);
  const [showCreateCredential, setShowCreateCredential] = useState(false);

  const resetValidatedState = () => {
    setValidatedConfigToken(null);
    setPendingTrustChallenge(null);
    if (!hostKeyApprovalUnsaved) return;
    setHostKeyApprovalUnsaved(false);
    setApprovedHostKey(null);
    setApprovedHostKeyFingerprint(null);
    setHostKeyStatus("needs_approval");
  };

  useEffect(() => {
    resetValidatedState();
    // It was about the connection before.
    setTestResult(null);
  }, [hostname, port, credentialId, proxyJumpSystemId, hostKeyVerificationEnabled]);

  useEffect(() => {
    setApprovedHostKey(initial?.approvedHostKey ?? null);
    setApprovedHostKeyFingerprint(initial?.trustedHostKeyFingerprintSha256 ?? null);
    setHostKeyStatus(
      initial?.hostKeyStatus ?? (initial?.approvedHostKey ? "verified" : "needs_approval")
    );
  }, [initial?.approvedHostKey, initial?.trustedHostKeyFingerprintSha256, initial?.hostKeyStatus]);

  useEffect(() => {
    if (hostname !== (initial?.hostname || "") || port !== (initial?.port || 22)) {
      setApprovedHostKey(null);
      setApprovedHostKeyFingerprint(null);
      setHostKeyStatus(hostKeyVerificationEnabled ? "needs_approval" : "verification_disabled");
    }
  }, [hostname, port, initial?.hostname, initial?.port, hostKeyVerificationEnabled]);

  useEffect(() => {
    setHostKeyStatus((prev) => {
      if (!hostKeyVerificationEnabled) return "verification_disabled";
      if (prev === "verification_disabled") {
        return approvedHostKey ? "verified" : "needs_approval";
      }
      return prev;
    });
  }, [hostKeyVerificationEnabled, approvedHostKey]);

  const scriptOverrides = useScriptOverridesDraft(initial?.scriptOverrides);
  const packageManagers = usePackageManagerDraft(
    { ...initial, scriptOverrides: scriptOverrides.shown },
    scriptsData?.packageManagers ?? [],
  );
  const customLinksEnabled = useCustomLinksEnabled();
  // A duplicate offers the links of its source, unless others are chosen here.
  const customLinks = useCustomLinksDraft(systemId ?? sourceSystemId, { enabled: customLinksEnabled });

  const supportedPackageManagerNames = new Set([
    ...PACKAGE_MANAGER_ORDER,
    ...(scriptsData?.packageManagers ?? []).map((manager) => manager.name),
  ]);

  const detectionSettings = getDetectionSettings(
    packageManagers.draftConfigs, scriptsData?.packageManagers ?? [], scriptsData?.scripts ?? [],
  );
  const changedSinceDetection = detection?.settings
    ? managersChangedSinceDetection(detection.settings, detectionSettings, packageManagers.managersToRemove)
    : [];
  const detectionIncomplete =
    incompleteDetection?.connection === testedConnectionKey ? incompleteDetection : null;

  // The connection and options as entered, to tell whether any was changed.
  const enteredSettings = JSON.stringify([
    name, connectionKey, hostKeyVerificationEnabled, hidden, readOnly,
    repositorySourceEditingEnabled, serviceRestartEnabled, serviceRestartNeedrestart,
  ]);
  const [initialSettings] = useState(enteredSettings);
  const keepsConnection = systemId !== undefined && onSubmitWithoutConnection !== undefined
    && keepsConnectionAndOptions({
      initial: initialSettings, entered: enteredSettings, sudoPassword, hostKeyApprovalUnsaved,
    });

  const submitForm = () => {
    if (waitsForDefinitions || testConnection.isPending) return;
    const validationError = validateSystemForm({
      name,
      hostname,
      port,
      credentialId,
      proxyJumpSystemId,
    });
    // What is not saved needs no checking, such as a credential while the list is missing.
    if (validationError && !keepsConnection) {
      goToTab("connection");
      addToast(validationError, "danger");
      return;
    }
    const pkgManagerSecretRefs = packageManagers.collectSecretRefs();
    if (!pkgManagerSecretRefs) {
      goToTab("packageManagers");
      addToast(t("components.systemForm.invalidRegistry"), "danger");
      return;
    }

    const detectionToSave = getDetectionToSave({
      detection,
      changed: changedSinceDetection,
      incomplete: detectionIncomplete !== null,
      // Those of the system a duplicate was made from say nothing about the new one.
      saved: systemId === undefined ? [] : savedManagers,
    });
    const customLinkChanges = customLinksEnabled && customLinks.changes ? { customLinks: customLinks.changes } : {};
    const changedSettings: SystemSettingsData = {
      ...getChangedPackageManagerFields(packageManagers, detectionToSave, pkgManagerSecretRefs),
      ...(Object.keys(scriptOverrides.changes).length > 0 ? { scriptOverrideChanges: scriptOverrides.changes } : {}),
      ...customLinkChanges,
    };
    if (keepsConnection) {
      onSubmitWithoutConnection(changedSettings);
      return;
    }

    onSubmit({
      name,
      hostname,
      port,
      credentialId,
      proxyJumpSystemId,
      hostKeyVerificationEnabled,
      validatedConfigToken: validatedConfigToken || undefined,
      sudoPassword: sudoPassword || undefined,
      hidden,
      repositorySourceEditingEnabled,
      serviceRestartEnabled,
      serviceRestartNeedrestart: serviceRestartNeedrestart && !sshTargetChanged,
      readOnly,
      ...(systemId === undefined
        ? {
          disabledPkgManagers: [...packageManagers.disabledManagers],
          ...detectionToSave,
          detectedPkgManagers: detectionToSave.detectedPkgManagers ?? [],
          pkgManagerConfigs: packageManagers.draftConfigs,
          pkgManagerSecretRefs,
          // Those of the system it duplicates too, but only for the package managers it uses.
          scriptOverrides: Object.fromEntries(
            Object.entries(scriptOverrides.overrides).filter(([key]) => {
              const [manager] = key.split("/");
              return manager === "system" || (
                supportedPackageManagerNames.has(manager) &&
                !packageManagers.disabledManagers.has(manager) &&
                !packageManagers.managersToRemove.has(manager)
              );
            }),
          ),
          ...customLinkChanges,
          checkForUpdates,
        }
        : changedSettings),
      sourceSystemId,
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (hostKeyVerificationEnabled && !approvedHostKey && !keepsConnection) {
      setShowUnapprovedSaveWarning(true);
      return;
    }
    submitForm();
  };

  // The browser cannot point at a field in a tab that is not open, and saving would seem
  // to do nothing: open the tab of the first one before the browser looks for it.
  const handleInvalid = (e: React.FormEvent<HTMLFormElement>) => {
    const first = Array.from(e.currentTarget.elements).find((element) =>
      (element instanceof HTMLInputElement || element instanceof HTMLSelectElement)
        && element.willValidate && !element.validity.valid);
    if (first !== e.target) return;
    const panel = first.closest('[role="tabpanel"]')?.id;
    const next = tabs.find(({ id }) => panel === tabPanelId(tabsId, id));
    if (next) flushSync(() => setTab(next.id));
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm";
  const labelClass =
    "block text-xs font-medium uppercase tracking-wide text-slate-500 mb-1";
  const showsProxyJumpLoopbackWarning =
    proxyJumpSystemId !== null && isLoopbackHost(hostname);

  const runConnectionTest = (extra?: {
    trustChallengeToken?: string;
    approvedHostKeys?: Array<{
      systemId?: number;
      role: "jump" | "target";
      host: string;
      port: number;
      algorithm: string;
      fingerprintSha256: string;
      rawKey: string;
    }>;
  }) => {
    const validationError = validateSystemForm({
      name,
      hostname,
      port,
      credentialId,
      proxyJumpSystemId,
    });
    if (validationError) {
      setTestResult({ success: false, message: validationError });
      return;
    }

    setTestResult(null);
    // A newly approved key, also of a jump host, can mean another machine at the same address.
    if (extra?.approvedHostKeys?.length) setLastDetection(null);
    // The server stores approved keys, for this system or a jump host, and turns needrestart
    // off before it answers. An answer that is late, fails or asks for another approval changes
    // nothing about that, so saving must not turn it back on.
    if (extra?.approvedHostKeys?.length) setHostKeyTrustChanged(true);
    testConnection.mutate(
      {
        hostname,
        port,
        credentialId,
        proxyJumpSystemId,
        hostKeyVerificationEnabled,
        systemId,
        sourceSystemId: systemId ? undefined : sourceSystemId,
        // Detection reads some of the settings, so it needs those that will be saved.
        ...(scriptsData && (systemId === undefined || packageManagers.changed.configs)
          ? { pkgManagerConfigs: packageManagers.draftConfigs }
          : {}),
        validatedConfigToken: validatedConfigToken ?? undefined,
        ...extra,
      },
      {
        onSuccess: (data) => {
          // The answer is about the connection it was asked for, which was changed since.
          if (currentConnection.current !== testedConnectionKey) return;
          if (data.hostKeyChallenges?.length && data.trustChallengeToken) {
            setTestResult(null);
            resetValidatedState();
            setHostKeyStatus("needs_approval");
            setPendingTrustChallenge({
              token: data.trustChallengeToken,
              challenges: data.hostKeyChallenges,
            });
            goToTab("connection");
            return;
          }

          setTestResult({
            success: data.success,
            message: data.message,
            debugRef: data.debugRef,
            serverBanner: data.serverBanner,
          });
          setPendingTrustChallenge(null);
          if (data.success && data.validatedConfigToken) {
            setValidatedConfigToken(data.validatedConfigToken);
          }
          if (extra?.approvedHostKeys?.length) {
            const targetApproval = extra.approvedHostKeys.find(
              (approval) => approval.role === "target"
            );
            if (targetApproval && data.hostKeyApproval) {
              setApprovedHostKey(
                `${targetApproval.algorithm} ${targetApproval.rawKey}`
              );
              setApprovedHostKeyFingerprint(targetApproval.fingerprintSha256);
              setHostKeyStatus("verified");
              setHostKeyApprovalUnsaved(data.hostKeyApproval === "pending");
            } else if (targetApproval) {
              // The login failed, so there is no token that keeps the key until it is saved.
              setHostKeyStatus("needs_approval");
            }
          }
          if (!data.success && isHostKeyErrorMessage(data.message)) {
            setHostKeyStatus("needs_approval");
          } else if (data.success && hostKeyVerificationEnabled) {
            setHostKeyStatus(approvedHostKey || extra?.approvedHostKeys?.length ? "verified" : hostKeyStatus);
          }
          // Left out when detection failed or did not finish; an empty list means it
          // ran in full and found none.
          if (data.detectedManagers) {
            setLastDetection({
              connection: testedConnectionKey,
              managers: data.detectedManagers,
              settings: scriptsData ? detectionSettings : null,
              revision: data.detectionRevision,
              warnings: data.detectionWarnings,
            });
            setIncompleteDetection(null);
          } else if (data.success) {
            setIncompleteDetection({ connection: testedConnectionKey, warnings: data.detectionWarnings });
          }
        },
        onError: (err) => {
          if (currentConnection.current !== testedConnectionKey) return;
          setPendingTrustChallenge(null);
          // Any other failure says nothing about what was approved before.
          if (isHostKeyErrorMessage(err.message)) {
            resetValidatedState();
            setHostKeyStatus("needs_approval");
          }
          setTestResult({ success: false, message: err.message });
        },
      }
    );
  };

  const storedHostKeyNeedsAttention =
    hostKeyVerificationEnabled &&
    approvedHostKey !== null &&
    hostKeyStatus === "needs_approval";
  const canRunConnectionTest = !testConnection.isPending && !!hostname && credentialId > 0;
  const hasPendingHostKeyReview = pendingTrustChallenge !== null;
  const needsHostKeyApproval =
    hostKeyVerificationEnabled &&
    (hostKeyStatus === "needs_approval" || !approvedHostKey);
  // A jump host can need approval even if this system does not verify its own key.
  const approvalFlowActive = hasPendingHostKeyReview || needsHostKeyApproval;
  const showHostKeyFetchAction =
    hostKeyVerificationEnabled && !hasPendingHostKeyReview && needsHostKeyApproval;
  const hostKeyFetchActionLabel = t("components.systemForm.reviewKey");
  const showRevokeHostKeyAction =
    !!systemId && approvedHostKey !== null && !hasPendingHostKeyReview;
  const pendingTargetChallenge = pendingTrustChallenge?.challenges.find(
    (challenge) => challenge.role === "target"
  ) ?? null;
  const pendingReviewShowsMultipleHosts =
    (pendingTrustChallenge?.challenges.length ?? 0) > 1;
  const pendingChallengeCount = pendingTrustChallenge?.challenges.length ?? 0;
  const pendingTargetFingerprint = pendingTargetChallenge?.fingerprintSha256 ?? null;
  const fetchedHostKeyDiffersFromApproved =
    storedHostKeyNeedsAttention &&
    approvedHostKeyFingerprint !== null &&
    pendingTargetFingerprint !== null &&
    approvedHostKeyFingerprint !== pendingTargetFingerprint;
  const connectionTestDisabled =
    !canRunConnectionTest || approvalFlowActive;
  const connectionTestTitle = approvalFlowActive
    ? t("components.systemForm.completeSshHostKeyApprovalBeforeConnectionTest")
    : undefined;

  // Those shown are then the ones of the system that is duplicated, or of the address and
  // login before they were changed.
  const fromOtherConnection = sourceSystemId !== undefined
    || (systemId === undefined ? lastDetection !== null : connectionKey !== initialConnectionKey);
  // Detecting here runs the saved scripts, so another one is only used by the next check.
  const detectScriptChanged = Object.keys(scriptOverrides.changes).some((key) => key.endsWith("/detect"));
  const packageManagersHint = !detection && fromOtherConnection
    ? t("components.systemForm.packageManagersOfOtherConnection")
    : detectScriptChanged || (!detection && initial?.pkgManagersDetectionStale === 1)
      ? t("components.systemPackageManagers.detectionPending")
      : null;
  const shownPackageManagers = packageManagers.view(detectedManagers);
  const packageManagerLabel = shownPackageManagers.label;
  // Turning a manager off drops its script choices when it is saved.
  const dropsScriptsOf = (manager: string) => !shownPackageManagers.isEnabled(manager)
    && (systemId === undefined || !initial?.disabledPkgManagers?.includes(manager));
  // One that was off before and is not detected can still have choices to remove.
  const managersWithScripts = shownPackageManagers.visible.filter((manager) =>
    shownPackageManagers.isEnabled(manager) || (!detectedManagers.includes(manager) && !dropsScriptsOf(manager)));
  const definitionsLoadError = sourceSystemId === undefined && (
    <ScriptDefinitionsLoadError scripts={scripts} message={t("components.systemForm.packageManagersLocked")} />
  );

  const tabs: { id: SystemFormTab; label: string; count?: number }[] = [
    { id: "connection", label: t("components.systemForm.tabs.connection") },
    {
      id: "packageManagers",
      label: t("components.systemPackageManagers.title"),
      count: detectedManagers.length || undefined,
    },
    { id: "scripts", label: t("components.systemScripts.title") },
    ...(customLinksEnabled
      ? [{ id: "customLinks" as const, label: t("components.customLinksMenu.customLinks") }]
      : []),
    { id: "options", label: t("components.systemForm.tabs.options") },
  ];

  const hostKeySummary = approvedHostKey
    ? hasPendingHostKeyReview
      ? ""
      : storedHostKeyNeedsAttention
        ? t("components.systemForm.storedApprovalNoLongerMatchesHost")
        : systemId && !hostKeyApprovalUnsaved
          ? t("components.systemForm.approvedHostKeyStoredForSystem")
          : t("components.systemForm.approvedHostKeyWillBeSaved")
    : hasPendingHostKeyReview
      ? ""
      : t("components.systemForm.noApprovedHostKeyStored");

  const handleCreateCredential = (data: CredentialInput) => {
    createCredential.mutate(data, {
      onSuccess: (result) => {
        setCredentialId(result.id);
        setShowCreateCredential(false);
        addToast(t("components.systemForm.credentialCreated"), "success");
      },
      onError: (err) => addToast(err.message, "danger"),
    });
  };

  const testResultBox = testResult && (
    <div className={`p-3 rounded-lg text-sm ${testResult.success ? "bg-green-50 dark:bg-green-900/20 text-green-600 dark:text-green-400" : "bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400"}`}>
        <div>{testResult.message}</div>
        {testResult.success && detection && (
          <div className="mt-1">
            {detection.managers.length > 0
              ? t("components.systemForm.packageManagersFound", {
                managers: detection.managers.map(packageManagerLabel).join(", "),
              })
              : t("components.systemForm.noPackageManagersFound")}
              {detection.managers.length > 0 && (
                <button
                  type="button"
                  onClick={() => goToTab("packageManagers")}
                  className="ms-2 font-medium underline hover:no-underline"
                >
                  {t("components.systemForm.choosePackageManagers")}
                </button>
              )}
          </div>
        )}
        {testResult.success && detectionIncomplete && (
          <div className="mt-1 text-amber-700 dark:text-amber-400">
            {t("components.systemForm.detectionIncomplete")}
          </div>
        )}
        {!testResult.success && testResult.serverBanner && (
          <div className="mt-2">
            <div className="text-xs opacity-80">{t("components.systemForm.serverBanner")}</div>
            <pre className="mt-1 p-2 rounded bg-black/5 dark:bg-white/5 text-xs font-mono whitespace-pre-wrap break-words">
              {testResult.serverBanner}
            </pre>
          </div>
        )}
        {!testResult.success && testResult.debugRef && (
          <div className="mt-2 text-xs opacity-80">
            {t("components.systemForm.checkContainerLogs", { reference: testResult.debugRef })}
          </div>
        )}
      </div>
  );

  return (
    <>
      <form onSubmit={handleSubmit} onInvalidCapture={handleInvalid} className="space-y-4">
        <Tabs
          idPrefix={tabsId}
          label={t("components.systemForm.tabs.label")}
          tabs={tabs}
          value={tab}
          onChange={setTab}
          compact
        />

        <TabPanel idPrefix={tabsId} id="connection" hidden={tab !== "connection"} className="space-y-4">
          <div>
            <label className={labelClass}>{t("components.systemForm.displayName")}</label>
            <input type="text" value={name} onChange={(e) => setName(e.target.value)} required className={inputClass} placeholder={t("components.systemForm.myServer")} />
          </div>

          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className={labelClass}>{t("components.systemForm.hostnameIp")}</label>
              <input type="text" value={hostname} onChange={(e) => setHostname(e.target.value)} required className={inputClass} placeholder="192.168.1.100" />
            </div>
            <div>
              <label className={labelClass}>{t("components.systemForm.sshPort")}</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(parseInt(e.target.value, 10))}
                required
                className={inputClass}
              />
            </div>
          </div>

          <div>
            <label className={labelClass}>{t("components.systemForm.sshCredential")}</label>
            <div className="flex items-center gap-3">
              <select
                value={credentialId || ""}
                onChange={(e) => setCredentialId(Number(e.target.value))}
                // Its choices can be missing, which must not keep other changes from being saved.
                required={!keepsConnection}
                className={`${inputClass} flex-1`}
              >
                <option value="" disabled>
                  {credentials.length > 0
                    ? t("components.systemForm.selectCredential")
                    : t("components.systemForm.createCredentialToContinue")}
                </option>
                {credentials.map((credential) => (
                  <option key={credential.id} value={credential.id}>
                    {credential.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setShowCreateCredential(true)}
                className="shrink-0 rounded-lg border border-border px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                {t("components.systemForm.newCredential")}
              </button>
            </div>
            {credentials.length === 0 && (
              <div className="mt-2 rounded-lg border border-dashed border-border bg-slate-50 px-3 py-2 text-sm text-slate-500 dark:bg-slate-900/60 dark:text-slate-400">
                {t("components.systemForm.noSshCredentialsAvailable")}
              </div>
            )}
          </div>

          <div>
            <label className={labelClass}>{t("components.systemForm.proxyJumpSystem")}</label>
            <select
              value={proxyJumpSystemId || ""}
              onChange={(e) => setProxyJumpSystemId(e.target.value ? Number(e.target.value) : null)}
              className={inputClass}
            >
              <option value="">{t("components.systemForm.directConnection")}</option>
              {availableSystems.map((system) => (
                <option key={system.id} value={system.id}>
                  {system.name}
                </option>
              ))}
            </select>
            <p className="text-xs text-slate-400 mt-1">
              {t("components.systemForm.proxyJumpDescription")}
            </p>
          </div>

          {showsProxyJumpLoopbackWarning && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              {t("components.systemForm.proxyJumpLoopbackPrefix")} <span className="font-mono">{hostname || "localhost"}</span> {t("components.systemForm.proxyJumpLoopbackMiddle")}
              {selectedProxyJumpSystem ? ` ${selectedProxyJumpSystem.name}` : ` ${t("components.systemForm.theJumpHost")}`}.
              {t("components.systemForm.proxyJumpLoopbackSuffix")}
            </div>
          )}

          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={hostKeyVerificationEnabled}
              onChange={(e) => setHostKeyVerificationEnabled(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.systemForm.verifySshHostKey")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.verifySshHostKeyDescription")}
              </span>
            </span>
          </label>

          {!hostKeyVerificationEnabled && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              {t("components.systemForm.hostKeyVerificationDisabledWarning")}
            </div>
          )}

          {(hostKeyVerificationEnabled || hasPendingHostKeyReview) && (
            <div className="rounded-lg border border-border p-3 space-y-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <div className="text-xs font-medium uppercase tracking-wide text-slate-500">
                    {t("components.systemForm.sshHostKeyApproval")}
                  </div>
                  <div className="text-sm text-slate-500 dark:text-slate-400">
                    {hostKeySummary}
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2 sm:shrink-0">
                  {storedHostKeyNeedsAttention || hasPendingHostKeyReview ? (
                    <Badge variant="warning" small>{getHostKeyStatusBadgeLabel("needs_approval", t)}</Badge>
                  ) : approvedHostKey ? (
                    <Badge variant="success" small>{getHostKeyStatusBadgeLabel("verified", t)}</Badge>
                  ) : (
                    <Badge variant="warning" small>{getHostKeyStatusBadgeLabel("needs_approval", t)}</Badge>
                  )}
                {hasPendingHostKeyReview && pendingReviewShowsMultipleHosts && (
                  <Badge variant="muted" small>{t("components.systemForm.keyCount", { count: pendingChallengeCount })}</Badge>
                )}
                {showRevokeHostKeyAction && (
                  <button
                    type="button"
                    onClick={() => {
                      // This one is only known here: the server would revoke the key of the
                      // saved address, which stays in use unless the change is saved.
                      if (hostKeyApprovalUnsaved) {
                        resetValidatedState();
                        setLastDetection(null);
                        setTestResult(null);
                        return;
                      }
                      revokeHostKey.mutate(systemId, {
                        onSuccess: () => {
                          setHostKeyTrustChanged(true);
                          setLastDetection(null);
                          setTestResult(null);
                          setApprovedHostKey(null);
                          setApprovedHostKeyFingerprint(null);
                          setHostKeyStatus("needs_approval");
                          setValidatedConfigToken(null);
                        },
                        onError: (err) => {
                          setTestResult({
                            success: false,
                            message: err.message,
                          });
                        },
                      });
                    }}
                    disabled={revokeHostKey.isPending}
                    className="px-3 py-1.5 text-xs rounded-lg border border-red-200 text-red-600 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                  >
                    {revokeHostKey.isPending ? t("components.systemForm.revoking") : t("components.systemForm.revoke")}
                  </button>
                )}
                {showHostKeyFetchAction && (
                  <button
                    type="button"
                    onClick={() => runConnectionTest()}
                    disabled={!canRunConnectionTest}
                    className="whitespace-nowrap px-3 py-1.5 text-xs rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
                  >
                    {testConnection.isPending ? t("common.checking") : hostKeyFetchActionLabel}
                  </button>
                )}
                </div>
              </div>
              {storedHostKeyNeedsAttention && !hasPendingHostKeyReview && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                  {t("components.systemForm.storedSshHostKeyNoLongerMatches")}
                </div>
              )}
              {hasPendingHostKeyReview ? (
                <div className="space-y-4">
                  <div className="text-sm text-slate-600 dark:text-slate-300">
                    {pendingReviewShowsMultipleHosts
                      ? t("components.systemForm.reviewAllFetchedHostKeys", { count: pendingChallengeCount })
                      : fetchedHostKeyDiffersFromApproved
                      ? t("components.systemForm.hostPresentedDifferentKey")
                      : t("components.systemForm.reviewFetchedHostKey")}
                  </div>
                  {fetchedHostKeyDiffersFromApproved && (
                    <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-700 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
                      <div className="font-medium">{t("components.systemForm.approvedHostKeyDoesNotMatchCurrent")}</div>
                      <div className="mt-3 grid gap-3 sm:grid-cols-2">
                        <div>
                          <div className="text-[11px] font-medium uppercase tracking-wide opacity-80">{t("components.systemForm.approvedFingerprint")}</div>
                          <div className="mt-1 font-mono text-xs break-all">{approvedHostKeyFingerprint}</div>
                        </div>
                        <div>
                          <div className="text-[11px] font-medium uppercase tracking-wide opacity-80">{t("components.systemForm.currentFingerprint")}</div>
                          <div className="mt-1 font-mono text-xs break-all">{pendingTargetFingerprint}</div>
                        </div>
                      </div>
                    </div>
                  )}
                  <div className="space-y-3">
                    {pendingTrustChallenge.challenges.map((challenge, index) => (
                      <div key={`${challenge.role}-${challenge.host}-${challenge.port}-${challenge.fingerprintSha256}`} className="rounded-lg border border-border p-3 text-sm">
                        {pendingReviewShowsMultipleHosts && (
                          <>
                            <div className="flex items-center justify-between gap-3">
                              <div>
                                <div className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
                                  {t("components.systemForm.indexOfCount", { index: index + 1, count: pendingChallengeCount })}
                                </div>
                                <div className="mt-1 font-medium text-slate-800 dark:text-slate-100">
                                  {getChallengeSystemName(challenge.systemId) ?? `${challenge.host}:${challenge.port}`}
                                </div>
                              </div>
                              <Badge variant={challenge.role === "target" ? "info" : "muted"} small>
                                {challenge.role === "target" ? t("components.systemForm.target") : t("components.systemForm.jump")}
                              </Badge>
                            </div>
                            <div className="mt-1 text-slate-500 dark:text-slate-400">
                              {challenge.host}:{challenge.port}
                            </div>
                          </>
                        )}
                        {!pendingReviewShowsMultipleHosts && (
                          <div className="text-sm text-slate-600 dark:text-slate-300">
                            {t("components.systemForm.reviewingRoleHostKey", { role: challenge.role === "target" ? t("components.systemForm.targetLower") : t("components.systemForm.jumpLower") })}
                            {getChallengeSystemName(challenge.systemId) ? ` ${t("components.systemForm.forName", { name: getChallengeSystemName(challenge.systemId) })}` : ""}
                            <span className="text-slate-500 dark:text-slate-400"> ({challenge.host}:{challenge.port})</span>
                          </div>
                        )}
                        <div className="mt-3 text-xs text-slate-500 dark:text-slate-400 break-all">
                          {t("components.systemForm.fingerprint")}: <span className="font-mono">{challenge.fingerprintSha256}</span>
                        </div>
                        <pre className="mt-3 text-xs font-mono bg-slate-900 text-slate-200 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-all">
                          {`${challenge.algorithm} ${challenge.rawKey}`}
                        </pre>
                      </div>
                    ))}
                  </div>
                  <div className="flex justify-end gap-3">
                    <button
                      type="button"
                      onClick={() => setPendingTrustChallenge(null)}
                      disabled={testConnection.isPending}
                      className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
                    >
                      {t("components.systemForm.discard")}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        runConnectionTest({
                          trustChallengeToken: pendingTrustChallenge.token,
                          approvedHostKeys: pendingTrustChallenge.challenges,
                        })
                      }
                      disabled={testConnection.isPending}
                      className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
                    >
                      {testConnection.isPending ? <span className="spinner spinner-sm" /> : t("components.systemForm.approve")}
                    </button>
                  </div>
                </div>
              ) : approvedHostKey ? (
                <>
                  <div className="text-xs text-slate-500 dark:text-slate-400 break-all">
                    {t("components.systemForm.fingerprint")}: <span className="font-mono">{approvedHostKeyFingerprint}</span>
                  </div>
                  <pre className="text-xs font-mono bg-slate-900 text-slate-200 rounded-lg p-3 overflow-x-auto whitespace-pre-wrap break-all">
                    {approvedHostKey}
                  </pre>
                </>
              ) : (
                <div className="space-y-3">
                  <div className="text-xs text-slate-500 dark:text-slate-400 break-all">
                    {t("components.systemForm.approvedFingerprint")}: <span className="font-mono">{t("components.systemForm.notApprovedYet")}</span>
                  </div>
                  <div className="rounded-lg bg-slate-900 p-3 text-xs text-slate-400">
                    <div className="font-mono">{t("components.systemForm.noApprovedSshHostKeyStored")}</div>
                    <div className="mt-2">
                      {t("components.systemForm.fetchCurrentHostKeyDescription")}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          <div>
            <label className={labelClass}>{t("components.systemForm.sudoPasswordOptional")}</label>
            <input
              type="password"
              value={sudoPassword}
              onChange={(e) => setSudoPassword(e.target.value)}
              className={inputClass}
              placeholder={sourceSystemId ? t("components.systemForm.fromSourceSystem") : initial ? t("components.systemForm.unchangedDefaultsToSshPassword") : t("components.systemForm.defaultsToSshPassword")}
            />
            <p className="text-xs text-slate-400 mt-1">{t("components.systemForm.sudoPasswordHelp")}</p>
          </div>

          {testResultBox}
          {testResult?.success && <ContainerDetectionWarnings warnings={(detectionIncomplete ?? detection)?.warnings} />}

          <div>
            <button
              type="button"
              disabled={connectionTestDisabled}
              title={connectionTestTitle}
              onClick={() => runConnectionTest()}
              className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors disabled:opacity-50"
            >
              {testConnection.isPending ? (
                <span className="spinner spinner-sm" />
              ) : (
                t("components.systemForm.testConnection")
              )}
            </button>
            <p className="mt-1 text-xs text-slate-400">
              {t("components.systemForm.testConnectionDescription")}
            </p>
          </div>
        </TabPanel>

        <TabPanel idPrefix={tabsId} id="packageManagers" hidden={tab !== "packageManagers"}>
          <SystemFormPackageManagers
            draft={packageManagers}
            definitions={scriptsData?.packageManagers}
            detected={detectedManagers}
            detection={detection}
            savedManagers={systemId === undefined ? null : savedManagers}
            hint={packageManagersHint}
            // It says the connection works, which a later test can have disproved.
            incomplete={testResult?.success ? detectionIncomplete : null}
            settingsChanged={changedSinceDetection.length > 0}
            loadError={definitionsLoadError}
            error={testResult && !testResult.success ? testResultBox : null}
            detecting={testConnection.isPending}
            needsConnection={!testConnection.isPending && connectionTestDisabled}
            onDetect={() => runConnectionTest()}
            onOpenConnection={() => goToTab("connection")}
          />
        </TabPanel>

        <TabPanel idPrefix={tabsId} id="scripts" hidden={tab !== "scripts"}>
          <SystemFormScripts
            draft={scriptOverrides}
            scripts={scripts}
            managers={managersWithScripts}
            detected={detectedManagers}
            label={packageManagerLabel}
            loadError={definitionsLoadError}
            onSetManagerScript={packageManagers.keepManager}
          />
        </TabPanel>

        {customLinksEnabled && (
          <TabPanel idPrefix={tabsId} id="customLinks" hidden={tab !== "customLinks"}>
            <SystemFormCustomLinks draft={customLinks} />
          </TabPanel>
        )}

        <TabPanel idPrefix={tabsId} id="options" hidden={tab !== "options"} className="space-y-4">
          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={readOnly}
              onChange={(e) => setReadOnly(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.systemForm.readOnly")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.readOnlyDescription")}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={hidden}
              onChange={(e) => setHidden(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.systemForm.hideFromDashboard")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.hideFromDashboardDescription")}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={repositorySourceEditingEnabled}
              onChange={(e) => setRepositorySourceEditingEnabled(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.repositorySources.allowEditing")}
              </span>
              <span className={`block text-xs mt-0.5 ${repositorySourceEditingEnabled ? "text-amber-700 dark:text-amber-300" : "text-slate-400"}`}>
                {repositorySourceEditingEnabled
                  ? t("components.repositorySources.editingWarning")
                  : t("components.repositorySources.allowEditingDescription")}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={serviceRestartEnabled}
              onChange={(e) => setServiceRestartEnabled(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.systemForm.serviceRestartDetection")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.serviceRestartDetectionDescription")}
              </span>
            </span>
          </label>

          {serviceRestartEnabled && (
            <label className="flex items-start gap-3 text-sm cursor-pointer ml-7">
              <input
                type="checkbox"
                checked={serviceRestartNeedrestart && !sshTargetChanged}
                disabled={sshTargetChanged}
                onChange={(e) => setServiceRestartNeedrestart(e.target.checked)}
                className="rounded mt-0.5"
              />
              <span className="min-w-0">
                <span className="block text-slate-700 dark:text-slate-200">
                  {t("components.systemForm.serviceRestartNeedrestart")}
                </span>
                <span className="block text-xs text-slate-400 mt-0.5">
                  {t("components.systemForm.serviceRestartNeedrestartDescription")}
                </span>
                {sshTargetChanged && (
                  <span className="block text-xs text-amber-700 dark:text-amber-300 mt-0.5">
                    {t("components.systemForm.serviceRestartNeedrestartRetarget")}
                  </span>
                )}
              </span>
            </label>
          )}

        </TabPanel>

        {sourceSystemId !== undefined && <ScriptDefinitionsLoadError scripts={scripts} />}

        {systemId === undefined && (
          <label className="flex items-start gap-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={checkForUpdates}
              onChange={(e) => setCheckForUpdates(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="min-w-0">
              <span className="block text-slate-700 dark:text-slate-200">
                {t("components.systemForm.checkAfterSaving")}
              </span>
              <span className="block text-xs text-slate-400 mt-0.5">
                {t("components.systemForm.checkAfterSavingDescription")}
              </span>
            </span>
          </label>
        )}

        <div className="flex justify-end gap-3 border-t border-border pt-4">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={loading || (credentialId <= 0 && !keepsConnection) || waitsForDefinitions || testConnection.isPending}
            className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
          >
            {loading ? <span className="spinner spinner-sm" /> : t("common.save")}
          </button>
        </div>
      </form>

      <Modal
        open={showCreateCredential}
        onClose={() => setShowCreateCredential(false)}
        title={t("pages.credentials.addCredential")}
        dismissible={!createCredential.isPending}
      >
        <CredentialForm
          kinds={SSH_CREDENTIAL_KINDS}
          onSubmit={handleCreateCredential}
          onCancel={() => setShowCreateCredential(false)}
          loading={createCredential.isPending}
        />
      </Modal>

      <PackageManagerSecretModal draft={packageManagers} />

      <ConfirmDialog
        open={showUnapprovedSaveWarning}
        onClose={() => setShowUnapprovedSaveWarning(false)}
        onConfirm={() => {
          setShowUnapprovedSaveWarning(false);
          submitForm();
        }}
        title={t("components.systemForm.saveWithoutHostKeyApproval")}
        message={t("components.systemForm.saveWithoutHostKeyApprovalMessage")}
        confirmLabel={t("components.systemForm.saveAnyway")}
      />
    </>
  );
}

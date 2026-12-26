import { useEffect, useState } from "react";
import { useToast } from "../../context/ToastContext";
import { CredentialForm } from "../credentials/CredentialForm";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Badge } from "../Badge";
import {
  useCreateCredential,
  useCredentials,
  type CredentialInput,
} from "../../lib/credentials";
import { SSH_CREDENTIAL_KINDS } from "../../lib/credential-form";
import { validateSystemForm } from "../../lib/system-form-validation";
import { useRevokeHostKey, useSystems, useTestConnection } from "../../lib/systems";
import {
  normalizePackageManagerConfigs,
  normalizePackageManagerSecretRefs,
  type PackageManagerConfigs,
  type PackageManagerSecretRefs,
} from "../../lib/package-manager-configs";
import {
  getHostKeyStatusBadgeLabel,
  type HostKeyStatus,
} from "../../lib/host-key-status";
import { useScripts } from "../../lib/scripts";
import { ScriptDefinitionsLoadError } from "./ScriptDefinitionsLoadError";
import { ContainerDetectionWarnings } from "./ContainerDetectionWarnings";
import type { ContainerDetectionWarning } from "../../../shared/containers";
import { PACKAGE_MANAGER_ORDER } from "../../lib/system-package-managers";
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
  pkgManagerConfigs?: PackageManagerConfigs | null;
  pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
  autoHideKeptBackUpdates?: boolean;
  hidden?: boolean;
  repositorySourceEditingEnabled?: boolean;
  serviceRestartEnabled?: boolean;
  serviceRestartNeedrestart?: boolean;
  readOnly?: boolean;
  scriptOverrides?: Record<string, string | null | undefined>;
  sourceSystemId?: number;
  /** For a new system: false leaves the first check for later. */
  checkForUpdates?: boolean;
}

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
  onCancel,
  loading = false,
}: {
  initial?: Omit<Partial<SystemFormData>, "autoHideKeptBackUpdates"> & {
    detectedPkgManagers?: string[] | null;
    disabledPkgManagers?: string[] | null;
    pkgManagerConfigs?: PackageManagerConfigs | null;
    pkgManagerSecretRefs?: PackageManagerSecretRefs | null;
    autoHideKeptBackUpdates?: number;
    approvedHostKey?: string | null;
    trustedHostKeyFingerprintSha256?: string | null;
    hostKeyStatus?: HostKeyStatus;
    scriptOverrides?: Record<string, string>;
  };
  systemId?: number;
  sourceSystemId?: number;
  onSubmit: (data: SystemFormData) => void;
  onCancel: () => void;
  loading?: boolean;
}) {
  const { t } = useI18n();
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
    detectionWarnings?: ContainerDetectionWarning[];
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
  const [detectedManagers, setDetectedManagers] = useState<string[]>(
    initial?.detectedPkgManagers ?? []
  );
  const [disabledManagers, setDisabledManagers] = useState<Set<string>>(
    new Set(initial?.disabledPkgManagers ?? [])
  );
  const [detectedManagersChanged, setDetectedManagersChanged] = useState(false);
  const [detectionRevision, setDetectionRevision] = useState<string | undefined>(undefined);
  const initialPkgManagerConfigs: PackageManagerConfigs =
    initial?.pkgManagerConfigs
      ?? (initial?.autoHideKeptBackUpdates === 1
        ? { apt: { autoHideKeptBackUpdates: true } }
        : {});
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
  const [showUnapprovedSaveWarning, setShowUnapprovedSaveWarning] = useState(false);
  const [showCreateCredential, setShowCreateCredential] = useState(false);

  const resetValidatedState = () => {
    setValidatedConfigToken(null);
    setPendingTrustChallenge(null);
  };

  useEffect(() => {
    resetValidatedState();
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

  const customPackageManagers = scriptsData?.packageManagers ?? [];
  const supportedPackageManagerNames = new Set([
    ...PACKAGE_MANAGER_ORDER,
    ...customPackageManagers.map((manager) => manager.name),
  ]);

  const submitForm = () => {
    if (waitsForDefinitions) return;
    const validationError = validateSystemForm({
      name,
      hostname,
      port,
      credentialId,
      proxyJumpSystemId,
    });
    if (validationError) {
      addToast(validationError, "danger");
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
      // An existing system keeps its package managers and scripts, which have their
      // own dialogs, unless a connection test here detected the managers anew.
      ...(systemId === undefined || detectedManagersChanged
        ? {
          disabledPkgManagers: [...disabledManagers],
          detectedPkgManagers: detectedManagers,
          detectionRevision,
        }
        : {}),
      // A new system takes over the settings of the one it duplicates.
      ...(systemId === undefined
        ? {
          pkgManagerConfigs: normalizePackageManagerConfigs(
            initialPkgManagerConfigs,
            customPackageManagers,
            false,
          ) ?? {},
          pkgManagerSecretRefs: normalizePackageManagerSecretRefs(
            initial?.pkgManagerSecretRefs ?? {},
            customPackageManagers,
          ) ?? {},
          scriptOverrides: Object.fromEntries(
            Object.entries(initial?.scriptOverrides ?? {}).filter(([key]) => {
              const [manager] = key.split("/");
              return manager === "system" || (
                supportedPackageManagerNames.has(manager) &&
                !disabledManagers.has(manager)
              );
            }),
          ),
        }
        : {}),
      // Package managers and scripts are set in their own dialogs once the system
      // exists, so a new one can wait with its first check until they are.
      ...(systemId === undefined ? { checkForUpdates } : {}),
      sourceSystemId,
    });
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (hostKeyVerificationEnabled && !approvedHostKey) {
      setShowUnapprovedSaveWarning(true);
      return;
    }
    submitForm();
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
        ...extra,
      },
      {
        onSuccess: (data) => {
          if (data.hostKeyChallenges?.length && data.trustChallengeToken) {
            setTestResult(null);
            setValidatedConfigToken(null);
            setHostKeyStatus("needs_approval");
            setPendingTrustChallenge({
              token: data.trustChallengeToken,
              challenges: data.hostKeyChallenges,
            });
            return;
          }

          setTestResult({
            success: data.success,
            message: data.message,
            debugRef: data.debugRef,
            serverBanner: data.serverBanner,
            detectionWarnings: data.detectionWarnings,
          });
          setPendingTrustChallenge(null);
          if (data.success && data.validatedConfigToken) {
            setValidatedConfigToken(data.validatedConfigToken);
          }
          if (extra?.approvedHostKeys?.length) {
            const targetApproval = extra.approvedHostKeys.find(
              (approval) => approval.role === "target"
            );
            if (targetApproval) {
              setApprovedHostKey(
                `${targetApproval.algorithm} ${targetApproval.rawKey}`
              );
              setApprovedHostKeyFingerprint(targetApproval.fingerprintSha256);
              setHostKeyStatus("verified");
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
            setDetectedManagers(data.detectedManagers);
            setDetectionRevision(data.detectionRevision);
            setDetectedManagersChanged(true);
            setDisabledManagers((prev) => {
              const next = new Set<string>();
              for (const m of prev) {
                if (data.detectedManagers!.includes(m)) next.add(m);
              }
              return next;
            });
          }
        },
        onError: (err) => {
          setValidatedConfigToken(null);
          setPendingTrustChallenge(null);
          if (isHostKeyErrorMessage(err.message)) {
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
  const footerConnectionTestDisabled =
    !canRunConnectionTest || approvalFlowActive;
  const footerConnectionTestTitle = approvalFlowActive
    ? t("components.systemForm.completeSshHostKeyApprovalBeforeConnectionTest")
    : undefined;

  const hostKeySummary = approvedHostKey
    ? hasPendingHostKeyReview
      ? ""
      : storedHostKeyNeedsAttention
        ? t("components.systemForm.storedApprovalNoLongerMatchesHost")
        : systemId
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


  return (
    <>
      <form onSubmit={handleSubmit} className="space-y-4">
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
              required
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
                  <Badge variant="warning" small>{getHostKeyStatusBadgeLabel("needs_approval")}</Badge>
                ) : approvedHostKey ? (
                  <Badge variant="success" small>{getHostKeyStatusBadgeLabel("verified")}</Badge>
                ) : (
                  <Badge variant="warning" small>{getHostKeyStatusBadgeLabel("needs_approval")}</Badge>
                )}
              {hasPendingHostKeyReview && pendingReviewShowsMultipleHosts && (
                <Badge variant="muted" small>{`${pendingChallengeCount}\u00A0keys`}</Badge>
              )}
              {showRevokeHostKeyAction && (
                <button
                  type="button"
                  onClick={() => {
                    revokeHostKey.mutate(systemId, {
                      onSuccess: () => {
                        setHostKeyTrustChanged(true);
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

        {testResult && (
          <div className={`p-3 rounded-lg text-sm ${testResult.success ? "bg-green-50 dark:bg-green-900/20 text-green-600 dark:text-green-400" : "bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400"}`}>
            <div>{testResult.message}</div>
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
                Check container logs with debug reference <span className="font-mono">{testResult.debugRef}</span>.
              </div>
            )}
          </div>
        )}

        <ContainerDetectionWarnings warnings={testResult?.detectionWarnings} />

        <div className="flex items-center justify-between gap-3 pt-2">
          <div className="min-w-0">
            <button
              type="button"
              disabled={footerConnectionTestDisabled}
              title={footerConnectionTestTitle}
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

          <div className="flex gap-3">
            <button
              type="button"
              onClick={onCancel}
              className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || credentialId <= 0 || waitsForDefinitions}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-colors disabled:opacity-50"
            >
              {loading ? <span className="spinner spinner-sm" /> : t("common.save")}
            </button>
          </div>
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

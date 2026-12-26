export type NotificationPriority = "min" | "low" | "default" | "high" | "urgent";
export type NotificationEventType = "updates" | "unreachable" | "appUpdates" | "rebootRequired";
export type NotificationConfig = Record<string, unknown>;

export interface CheckResult {
  systemId: number;
  systemName: string;
  updateCount: number;
  securityCount: number;
  keptBackCount: number;
  previouslyReachable: boolean;
  nowUnreachable: boolean;
}

export interface AppUpdateEvent {
  currentVersion: string | null;
  currentBranch: string;
  remoteVersion: string;
  releaseUrl: string | null;
  repoUrl: string | null;
}

export interface RebootRequiredEvent {
  systemId: number;
  systemName: string;
  packages: string[];
}

export interface NotificationEventTotals {
  systemsWithUpdates: number;
  totalUpdates: number;
  totalSecurity: number;
  totalKeptBack: number;
  unreachableSystems: number;
}

export interface NotificationEventData {
  title: string;
  body: string;
  priority: NotificationPriority;
  tags: string[];
  sentAt: string;
  eventTypes: NotificationEventType[];
  totals: NotificationEventTotals;
  updates: CheckResult[];
  unreachable: Array<Pick<CheckResult, "systemId" | "systemName">>;
  appUpdate: AppUpdateEvent | null;
  rebootRequired?: RebootRequiredEvent[];
}

export interface NotificationPayload {
  title: string;
  body: string;
  priority?: NotificationPriority;
  tags?: string[];
  event: NotificationEventData;
  channelId?: number | null;
  channelName?: string | null;
  systemIds?: number[] | null;
  schedule?: string | null;
}

export interface NotificationResult {
  success: boolean;
  error?: string;
  statusCode?: number;
  summary?: string;
}

export interface NotificationProvider {
  name: string;
  sanitizeConfig(config: NotificationConfig): NotificationConfig;
  maskConfig(config: NotificationConfig): NotificationConfig;
  mergeConfig(storedConfig: NotificationConfig, incomingConfig: NotificationConfig): NotificationConfig;
  prepareConfigForStorage(config: NotificationConfig): NotificationConfig;
  validateConfig(config: NotificationConfig): string | null;
  /** Whether the integration it sends through is turned off in Settings, so that nothing is sent. */
  isTurnedOff?(config: NotificationConfig): boolean;
  send(
    payload: NotificationPayload,
    config: NotificationConfig
  ): Promise<NotificationResult>;
}

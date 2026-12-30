/** Wire types shared by the IM service and its UI. Storage-only and UI-only projections stay with their owners. */

/** Supported IM platform identifier for Bot IM channel connections (V1: Slack; extensible to Lark/Weixin). */
export type ImPlatform = 'slack' | 'weixin';

/** Live lifecycle status of one configured IM channel connection. */
export type ImConnectionStatus = 'unconfigured' | 'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled';

/** Remote permission ceiling allowed for IM-triggered Bot turns (V1 strictly excludes `bypassPermissions`). */
export type ImRemotePermissionMode = 'default' | 'acceptEdits';

/** Model selection mode for an individual IM channel connection. */
export type ImConnectionModelMode = 'bot_default' | 'custom';

/** Result returned by testing a configured or draft IM connection (`auth.test`). */
export type ImConnectionTestResult = {
  ok: boolean;
  platform: ImPlatform;
  workspaceId?: string;
  teamName?: string;
  botUserId?: string;
  botId?: string;
  appId?: string;
  error?: string;
};

/** Overall health and auto-connect state of the isolated IM channels subsystem. */
export type ImModuleHealthStatus = {
  status: 'ready' | 'disabled_error' | 'disabled_by_env';
  reason?: string;
  autoConnectEnabled: boolean;
};

/** Active `im_inbox` queue depth counts across non-terminal or reconciliation states. */
export type ImInboxQueueSnapshot = {
  queued: number;
  awaitingInstruction: number;
  dispatching: number;
  running: number;
  needsReconciliation: number;
};

/** Active or unresolved `im_outbox` counts requiring monitoring or operator attention. */
export type ImOutboxQueueSnapshot = {
  pending: number;
  sending: number;
  uncertain: number;
  failedPermanent: number;
};

/** Percentile summary computed from bounded in-memory latency samples. Returns nulls when empty. */
export type ImLatencySummary = {
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
};

/** Per-connection realtime operational status and queue depth visible to the requesting principal. */
export type ImOpsConnectionSnapshot = {
  connectionId: string;
  botId: string;
  platform: ImPlatform;
  displayName: string;
  enabled: boolean;
  status: ImConnectionStatus;
  transportActive: boolean;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastError: string | null;
  inbox: ImInboxQueueSnapshot;
  outbox: ImOutboxQueueSnapshot;
};

/** Per-bot aggregated realtime IM queue depth across visible connections. */
export type ImOpsBotSnapshot = {
  botId: string;
  inbox: ImInboxQueueSnapshot;
  outbox: ImOutboxQueueSnapshot;
};

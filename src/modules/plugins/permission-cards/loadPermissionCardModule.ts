import { api } from '@/shared/api';
import type { ApprovalNoteStatus, PermissionDecisionReceipt } from '@/shared/types';

export type PluginPermissionCardRequest = {
  requestId: string;
  toolName: string;
  toolId?: string | null;
  input?: unknown;
  context?: unknown;
  sessionId?: string | null;
  receivedAt?: string | Date;
};

export type PluginPermissionCardContext = {
  provider: string;
  providerLabel: string;
  sessionId: string | null;
  request: PluginPermissionCardRequest;
  theme: 'dark' | 'light';
  locale: string;
  busy: boolean;
  noteStatuses: ApprovalNoteStatus[];
};

export type PluginPermissionDecisionInput = {
  allow: boolean;
  note?: string;
  requireNote?: boolean;
  message?: string;
  updatedInput?: unknown;
  rememberEntry?: string | null;
};

export type PluginPermissionCardHostApi = {
  /** Submits the approval through the host's synchronous receipt endpoint. */
  submitDecision(decision: PluginPermissionDecisionInput): Promise<PermissionDecisionReceipt>;
  /**
   * Calls the plugin's own sidecar service through the same authenticated
   * plugin proxy the `tab` and `toolRenderers` slots expose — deliberately part
   * of this slot's surface (docs/core/frontend.md); no auth token ever reaches
   * the plugin itself.
   */
  rpc(method: string, path: string, body?: unknown): Promise<unknown>;
};

export type PluginPermissionCardHandle = {
  update?: (context: PluginPermissionCardContext) => void;
  destroy?: () => void;
};

export type PluginPermissionStatusContext = {
  provider: string;
  sessionId: string | null;
  theme: 'dark' | 'light';
  locale: string;
  noteStatuses: ApprovalNoteStatus[];
};

export type PluginPermissionStatusHostApi = {
  dismissNoteStatus(noteId: string): void;
  insertIntoComposer?(text: string): void;
};

export type PluginPermissionStatusHandle = {
  update?: (context: PluginPermissionStatusContext) => void;
  destroy?: () => void;
};

/** What a `slot: "permission-card"` plugin module exports. */
export type PluginPermissionCardModule = {
  renderPermissionCard?: (
    container: HTMLElement,
    context: PluginPermissionCardContext,
    host: PluginPermissionCardHostApi,
  ) => PluginPermissionCardHandle | void | Promise<PluginPermissionCardHandle | void>;
  renderPermissionStatus?: (
    container: HTMLElement,
    context: PluginPermissionStatusContext,
    host: PluginPermissionStatusHostApi,
  ) => PluginPermissionStatusHandle | void | Promise<PluginPermissionStatusHandle | void>;
};

// One cached module per plugin entry, fetched with auth headers and imported via Blob URL.
const modules = new Map<string, Promise<PluginPermissionCardModule>>();

export function loadPermissionCardModule(
  pluginName: string,
  entry: string,
): Promise<PluginPermissionCardModule> {
  const key = `${pluginName}:${entry}`;
  let pending = modules.get(key);
  if (!pending) {
    pending = (async () => {
      const res = await api.plugins.asset(pluginName, entry);
      if (!res.ok) throw new Error(`Failed to fetch plugin (HTTP ${res.status})`);
      const blobUrl = URL.createObjectURL(new Blob([await res.text()], { type: 'application/javascript' }));
      try {
        return (await import(/* @vite-ignore */ blobUrl)) as PluginPermissionCardModule;
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    })();
    pending.catch(() => {
      if (modules.get(key) === pending) modules.delete(key);
    });
    modules.set(key, pending);
  }
  return pending;
}

/** Drops cached permission-card plugin modules after an update or uninstall. */
export function invalidatePermissionCardModules(pluginName: string): void {
  for (const key of [...modules.keys()]) {
    if (key.startsWith(`${pluginName}:`)) modules.delete(key);
  }
}

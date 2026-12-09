import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { useTheme } from '@/shared/context/ThemeContext';
import type {
  ApprovalNoteStatus,
  PermissionDecisionReceipt,
  Plugin,
} from '@/shared/types';
import {
  loadPermissionCardModule,
  type PluginPermissionCardContext,
  type PluginPermissionCardHandle,
  type PluginPermissionCardRequest,
  type PluginPermissionDecisionInput,
} from '@/modules/plugins/permission-cards/loadPermissionCardModule';

type PluginPermissionCardSlotProps = {
  plugin: Plugin;
  provider: string;
  providerLabel: string;
  sessionId: string | null;
  request: PluginPermissionCardRequest;
  busy: boolean;
  noteStatuses: ApprovalNoteStatus[];
  onBusyChange: (requestId: string, busy: boolean) => void;
  onDecisionReceipt: (
    request: PluginPermissionCardRequest,
    decision: PluginPermissionDecisionInput,
    receipt: PermissionDecisionReceipt,
  ) => void;
};

/**
 * Mounts one enabled `permission-card` plugin inside a native tool-approval card.
 * Native Allow/Deny controls remain owned by the host; plugin load/render errors
 * fail quietly without blocking native approval actions.
 */
export default function PluginPermissionCardSlot({
  plugin,
  provider,
  providerLabel,
  sessionId,
  request,
  busy,
  noteStatuses,
  onBusyChange,
  onDecisionReceipt,
}: PluginPermissionCardSlotProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PluginPermissionCardHandle | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const { isDarkMode } = useTheme();
  const { i18n } = useTranslation();

  const context: PluginPermissionCardContext = {
    provider,
    providerLabel,
    sessionId,
    request,
    theme: isDarkMode ? 'dark' : 'light',
    locale: i18n.language || 'en',
    busy,
    noteStatuses,
  };
  const contextRef = useRef(context);
  contextRef.current = context;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const onDecisionReceiptRef = useRef(onDecisionReceipt);
  onDecisionReceiptRef.current = onDecisionReceipt;

  const releaseHandle = () => {
    const handle = handleRef.current;
    handleRef.current = null;
    try { handle?.destroy?.(); } catch { /* plugin error — ignore */ }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    let active = true;
    setState('loading');
    const mountNode = document.createElement('div');
    container.appendChild(mountNode);

    (async () => {
      try {
        const mod = await loadPermissionCardModule(plugin.name, plugin.entry);
        if (!active) return;
        if (typeof mod.renderPermissionCard !== 'function') {
          throw new Error('plugin module has no renderPermissionCard export');
        }
        const handle = await mod.renderPermissionCard(mountNode, contextRef.current, {
          async submitDecision(decision): Promise<PermissionDecisionReceipt> {
            const current = contextRef.current;
            const requestId = current.request.requestId;
            onBusyChangeRef.current(requestId, true);
            let receipt: PermissionDecisionReceipt;
            try {
              const res = await api.providers.respondPermission(requestId, {
                allow: Boolean(decision.allow),
                note: decision.note,
                requireNote: decision.requireNote,
                message: decision.message,
                updatedInput: decision.updatedInput,
                rememberEntry: decision.rememberEntry,
              });
              const payload = await readApiJson<{ data?: PermissionDecisionReceipt }>(res);
              if (!payload?.data || typeof payload.data !== 'object') {
                throw new Error('Host returned an invalid approval receipt.');
              }
              receipt = payload.data;
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              receipt = {
                ok: false,
                requestId,
                sessionId: current.sessionId,
                provider: current.provider,
                status: 'note_delivery_failed',
                decisionCommitted: false,
                noteAccepted: false,
                noteStage: 'failed',
                noteTiming: null,
                code: 'TRANSPORT_ERROR',
                error: message,
              };
            } finally {
              onBusyChangeRef.current(requestId, false);
            }
            onDecisionReceiptRef.current(current.request, decision, receipt);
            return receipt;
          },
          async rpc(method, path, body) {
            const res = await api.plugins.rpc(plugin.name, method, path, body);
            if (!res.ok) throw new Error(`RPC error ${res.status}`);
            return res.json();
          },
        });
        if (!active) {
          try { handle?.destroy?.(); } catch { /* ignore */ }
          return;
        }
        handleRef.current = handle ?? null;
        setState('ready');
      } catch (error) {
        console.error(`[Plugin:${plugin.name}] renderPermissionCard failed:`, error);
        if (active) setState('failed');
      }
    })();

    return () => {
      active = false;
      releaseHandle();
      mountNode.remove();
    };
  }, [plugin.name, plugin.entry, plugin.version, request.requestId]);

  const contextKey = JSON.stringify([
    provider,
    providerLabel,
    sessionId,
    request.requestId,
    request.toolName,
    isDarkMode,
    i18n.language,
    busy,
    noteStatuses,
  ]);
  useEffect(() => {
    if (state !== 'ready') return;
    try {
      handleRef.current?.update?.(contextRef.current);
    } catch (error) {
      console.error(`[Plugin:${plugin.name}] renderPermissionCard update failed:`, error);
      releaseHandle();
      setState('failed');
    }
  }, [contextKey, state, plugin.name]);

  if (state === 'failed') return null;

  return (
    <div
      ref={containerRef}
      hidden={state !== 'ready'}
      data-plugin-permission-card={plugin.name}
    />
  );
}

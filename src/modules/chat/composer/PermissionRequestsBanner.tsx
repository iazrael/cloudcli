import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlertIcon } from 'lucide-react';

import type {
  LLMProvider,
  PendingPermissionRequest,
  PermissionDecisionReceipt,
} from '@/shared/types';
import { buildClaudeToolPermissionEntry, formatToolInputForDisplay } from '@/modules/chat/utils/chatPermissions';
import {
  approvalNoteStatusStore,
  useApprovalNoteStatuses,
} from '@/modules/chat/utils/approvalNoteStatusStore';
import { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
import { getPermissionPanel, registerPermissionPanel } from '@/modules/chat/tools/configs/permissionPanelRegistry';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import { McpElicitationPanel } from '@/modules/chat/tools/InteractiveRenderers/McpElicitationPanel';
import { MCP_ELICITATION_TOOL_NAME } from '@/shared/constants';
import {
  PluginPermissionCardSlot,
  PluginPermissionStatusSlot,
  findPermissionCardPlugins,
  useOptionalPlugins,
  type PluginPermissionCardRequest,
  type PluginPermissionDecisionInput,
} from '@/modules/plugins';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from '@/modules/chat/composer/Confirmation';

registerPermissionPanel('AskUserQuestion', AskUserQuestionPanel);
registerPermissionPanel(MCP_ELICITATION_TOOL_NAME, McpElicitationPanel);

/** The subagent that asked, when the provider says one did. */
function readSubagentOrigin(request: PendingPermissionRequest): { description: string } | null {
  const subagent = (request.context as { subagent?: { description?: unknown } } | null | undefined)?.subagent;
  const description = typeof subagent?.description === 'string' ? subagent.description.trim() : '';
  return subagent && typeof subagent === 'object' ? { description } : null;
}

type PermissionRequestsBannerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  /** The session's engine: only Claude honours persisted allow rules, so the remember button shows for it alone. */
  provider: LLMProvider;
  providerLabel: string;
  sessionId?: string | null;
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  /** Removes a card locally once a synchronous receipt confirms it was committed, expired, or already handled. */
  onDismissPermissionRequest?: (requestId: string) => void;
  /** Inserts preserved text (e.g. a failed approval note) back into the chat composer. */
  onInsertIntoComposer?: (text: string) => void;
};

/**
 * Rendered by chat's ChatComposer above the input to surface pending tool
 * permission requests and their allow/deny/remember actions.
 */
export default function PermissionRequestsBanner({
  pendingPermissionRequests,
  provider,
  providerLabel,
  sessionId = null,
  handlePermissionDecision,
  handleGrantToolPermission,
  onDismissPermissionRequest,
  onInsertIntoComposer,
}: PermissionRequestsBannerProps) {
  const { t } = useTranslation();
  const plugins = useOptionalPlugins();
  const permissionCardPlugins = useMemo(
    () => findPermissionCardPlugins(plugins, provider),
    [plugins, provider],
  );
  const noteStatuses = useApprovalNoteStatuses(sessionId);
  const [busyRequestIds, setBusyRequestIds] = useState<Set<string>>(() => new Set());

  const handleBusyChange = useCallback((requestId: string, busy: boolean) => {
    setBusyRequestIds((previous) => {
      const has = previous.has(requestId);
      if (busy === has) return previous;
      const next = new Set(previous);
      if (busy) next.add(requestId);
      else next.delete(requestId);
      return next;
    });
  }, []);

  const handlePluginDecisionReceipt = useCallback(
    (
      request: PluginPermissionCardRequest,
      decision: PluginPermissionDecisionInput,
      receipt: PermissionDecisionReceipt,
    ) => {
      const targetSessionId = sessionId ?? receipt.sessionId ?? request.sessionId;
      const trimmedNote = typeof decision.note === 'string' ? decision.note.trim() : '';
      const shouldRemoveCard =
        receipt.decisionCommitted
        || receipt.status === 'already_resolved'
        || receipt.status === 'expired'
        || receipt.status === 'not_found';

      if (targetSessionId && trimmedNote) {
        if (receipt.ok && receipt.noteId) {
          approvalNoteStatusStore.applyEvent({
            noteId: receipt.noteId,
            requestId: request.requestId,
            sessionId: targetSessionId,
            provider,
            allow: Boolean(decision.allow),
            stage: receipt.noteStage,
            timing: receipt.noteTiming,
            noteText: trimmedNote,
            toolName: request.toolName,
            timestamp: new Date().toISOString(),
          });
        } else if (shouldRemoveCard && !receipt.ok) {
          approvalNoteStatusStore.applyEvent({
            noteId: receipt.noteId || `local_note_${request.requestId}_${Date.now()}`,
            requestId: request.requestId,
            sessionId: targetSessionId,
            provider,
            allow: Boolean(decision.allow),
            stage: receipt.noteStage === 'cancelled' ? 'cancelled' : 'failed',
            timing: null,
            noteText: trimmedNote,
            toolName: request.toolName,
            error: receipt.error,
            code: receipt.code ?? receipt.status.toUpperCase(),
            timestamp: new Date().toISOString(),
          });
        }
      }

      if (shouldRemoveCard) {
        onDismissPermissionRequest?.(request.requestId);
      }
    },
    [onDismissPermissionRequest, provider, sessionId],
  );

  const handleDismissNoteStatus = useCallback(
    (noteId: string) => {
      if (sessionId) {
        approvalNoteStatusStore.dismiss(sessionId, noteId);
      }
    },
    [sessionId],
  );

  // Only Claude reads the persisted allow list; every other engine treats
  // "remember" as session-scoped, so showing the persistent button there
  // would write dead entries into Claude's settings while claiming "saved".
  const supportsPersistentRules = provider === 'claude';
  // Filter out plan tool requests — they are handled inline by PlanDisplay
  const filteredRequests = pendingPermissionRequests.filter(
    (r) => r.toolName !== 'ExitPlanMode' && r.toolName !== 'exit_plan_mode'
  );
  const showStatusSlots = permissionCardPlugins.length > 0 && noteStatuses.length > 0;

  if (!filteredRequests.length && !showStatusSlots) {
    return null;
  }

  return (
    <div className="mb-3 space-y-2">
      {showStatusSlots && permissionCardPlugins.map((plugin) => (
        <PluginPermissionStatusSlot
          key={`status:${plugin.name}`}
          plugin={plugin}
          provider={provider}
          sessionId={sessionId}
          noteStatuses={noteStatuses}
          onDismissNoteStatus={handleDismissNoteStatus}
          onInsertIntoComposer={onInsertIntoComposer}
        />
      ))}
      {filteredRequests.map((request) => {
        const CustomPanel = getPermissionPanel(request.toolName);
        const origin = readSubagentOrigin(request);
        const originLine = origin && (
          <div className="mb-1 text-xs text-muted-foreground" data-testid="permission-origin">
            {t('chat:subagent.askedBy', { description: origin.description || 'Agent', defaultValue: 'From subagent: {{description}}' })}
          </div>
        );
        if (CustomPanel) {
          return (
            <div key={request.requestId}>
              {originLine}
              <CustomPanel
                request={request}
                providerLabel={providerLabel}
                onDecision={handlePermissionDecision}
              />
            </div>
          );
        }

        const rawInput = formatToolInputForDisplay(request.input);
        const permissionEntry = supportsPersistentRules
          ? buildClaudeToolPermissionEntry(request.toolName, rawInput)
          : null;
        const settings = supportsPersistentRules ? getClaudeSettings() : null;
        const alreadyAllowed = permissionEntry && settings ? settings.allowedTools.includes(permissionEntry) : false;
        const rememberLabel = alreadyAllowed ? 'Allow (saved)' : 'Allow & remember';
        const matchingRequestIds = permissionEntry
          ? pendingPermissionRequests
              .filter(
                (item) =>
                  buildClaudeToolPermissionEntry(item.toolName, formatToolInputForDisplay(item.input)) === permissionEntry,
              )
              .map((item) => item.requestId)
          : [request.requestId];

        return (
          <Confirmation key={request.requestId} approval="pending">
            {originLine}
            <ConfirmationTitle className="flex items-start gap-3">
              <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <ConfirmationRequest>
                <div>
                  <span className="font-medium text-foreground">Permission required</span>
                  <span className="ml-2 text-muted-foreground">
                    Tool: <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{request.toolName}</code>
                  </span>
                </div>
                {permissionEntry && (
                  <div className="mt-1 text-xs text-muted-foreground">
                    Allow rule: <code className="rounded bg-muted px-1 py-0.5 text-xs">{permissionEntry}</code>
                  </div>
                )}
              </ConfirmationRequest>
            </ConfirmationTitle>

            {rawInput && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                  View tool input
                </summary>
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground">
                  {rawInput}
                </pre>
              </details>
            )}

            {permissionCardPlugins.map((plugin) => (
              <PluginPermissionCardSlot
                key={`${plugin.name}:${request.requestId}`}
                plugin={plugin}
                provider={provider}
                providerLabel={providerLabel}
                sessionId={sessionId ?? request.sessionId ?? null}
                request={request}
                busy={busyRequestIds.has(request.requestId)}
                noteStatuses={noteStatuses}
                onBusyChange={handleBusyChange}
                onDecisionReceipt={handlePluginDecisionReceipt}
              />
            ))}

            <ConfirmationActions>
              <ConfirmationAction
                variant="outline"
                disabled={busyRequestIds.has(request.requestId)}
                onClick={() => handlePermissionDecision(request.requestId, { allow: false, message: t('chat:misc.userDeniedTool') })}
              >
                Deny
              </ConfirmationAction>
              {supportsPersistentRules && (
                <ConfirmationAction
                  variant="outline"
                  onClick={() => {
                    if (permissionEntry && !alreadyAllowed) {
                      handleGrantToolPermission({ entry: permissionEntry, toolName: request.toolName });
                    }
                    handlePermissionDecision(matchingRequestIds, { allow: true, rememberEntry: permissionEntry });
                  }}
                  disabled={!permissionEntry || busyRequestIds.has(request.requestId)}
                >
                  {rememberLabel}
                </ConfirmationAction>
              )}
              <ConfirmationAction
                variant="default"
                disabled={busyRequestIds.has(request.requestId)}
                onClick={() => handlePermissionDecision(request.requestId, { allow: true })}
              >
                Allow once
              </ConfirmationAction>
            </ConfirmationActions>
          </Confirmation>
        );
      })}
    </div>
  );
}

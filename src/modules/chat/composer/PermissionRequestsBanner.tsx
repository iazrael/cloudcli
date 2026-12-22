import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlertIcon } from 'lucide-react';

import type {
  LLMProvider,
  PendingPermissionRequest,
  PermissionDecisionReceipt,
} from '@/shared/types';
import {
  buildClaudeToolPermissionEntry,
  formatToolInputForDisplay,
  summarizePermissionToolTarget,
} from '@/modules/chat/utils/chatPermissions';
import {
  approvalNoteStatusStore,
  useApprovalNoteStatuses,
} from '@/modules/chat/utils/approvalNoteStatusStore';
import { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
import { getPermissionPanel, registerPermissionPanel } from '@/modules/chat/tools/configs/permissionPanelRegistry';
import { resolveMcpToolPresentation } from '@/modules/chat/tools/configs/managedMcpTools';
import { formatToolDisplayName } from '@/modules/chat/tools/configs/toolConfigs';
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
  /** Active project workspace path, used to flag out-of-workspace file targets. */
  workspacePath?: string | null;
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
  workspacePath = null,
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
        const mcpPresentation = resolveMcpToolPresentation(request.toolName, request.input, t);
        const toolTargetSummary = mcpPresentation.isMcp
          ? null
          : summarizePermissionToolTarget(request.toolName, request.input, request.context, workspacePath);
        const toolTitle = mcpPresentation.isMcp
          ? mcpPresentation.title
          : formatToolDisplayName(request.toolName, t);
        const permissionEntry = supportsPersistentRules
          ? buildClaudeToolPermissionEntry(request.toolName, rawInput)
          : null;
        const settings = supportsPersistentRules ? getClaudeSettings() : null;
        const alreadyAllowed = permissionEntry && settings ? settings.allowedTools.includes(permissionEntry) : false;
        const rememberLabel = alreadyAllowed
          ? t('chat:permissionCard.allowSaved', { defaultValue: 'Allow (saved)' })
          : t('chat:permissionCard.allowAndRemember', { defaultValue: 'Allow & remember' });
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
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium text-foreground">
                      {t('chat:permissionCard.title', { defaultValue: 'Permission required' })}
                    </span>
                    {mcpPresentation.isMcp ? (
                      <>
                        <span className="font-medium text-foreground">{toolTitle}</span>
                        {mcpPresentation.serverLabel && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            {mcpPresentation.serverLabel}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <span className="text-muted-foreground">
                          {t('chat:permissionCard.toolLabel', { defaultValue: 'Tool:' })}{' '}
                          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{toolTitle}</code>
                        </span>
                        {toolTargetSummary?.isOutsideWorkspace && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                            {t('chat:permissionCard.outsideWorkspace', { defaultValue: 'Outside workspace' })}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                  {(mcpPresentation.description || toolTargetSummary?.description) && (
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {mcpPresentation.description ?? toolTargetSummary?.description}
                    </p>
                  )}
                  {mcpPresentation.inputSummary && (
                    <div className="mt-1.5 rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-foreground">
                      {mcpPresentation.inputSummary}
                    </div>
                  )}
                  {toolTargetSummary && (
                    <div
                      className={`mt-1.5 line-clamp-3 break-all rounded-md border border-border/60 bg-muted/40 px-2 py-1 text-xs text-foreground ${toolTargetSummary.isMonospace ? 'font-mono' : ''}`}
                      title={toolTargetSummary.summary}
                    >
                      {toolTargetSummary.summary}
                    </div>
                  )}
                  {permissionEntry && (
                    <div className="mt-1 text-xs text-muted-foreground">
                      {t('chat:permissionCard.allowRuleLabel', { defaultValue: 'Allow rule:' })}{' '}
                      <code className="rounded bg-muted px-1 py-0.5 text-xs">{permissionEntry}</code>
                    </div>
                  )}
                </div>
              </ConfirmationRequest>
            </ConfirmationTitle>

            {(rawInput || mcpPresentation.isMcp) && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                  {t('chat:permissionCard.viewToolInput', { defaultValue: 'View tool input' })}
                </summary>
                <div className="mt-2 space-y-1.5">
                  {mcpPresentation.isMcp && (
                    <div className="text-[11px] text-muted-foreground">
                      {t('chat:permissionCard.rawToolId', { defaultValue: 'Tool ID:' })}{' '}
                      <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">{request.toolName}</code>
                    </div>
                  )}
                  {rawInput && (
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground">
                      {rawInput}
                    </pre>
                  )}
                </div>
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
                {t('chat:permissionCard.deny', { defaultValue: 'Deny' })}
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
                {t('chat:permissionCard.allowOnce', { defaultValue: 'Allow once' })}
              </ConfirmationAction>
            </ConfirmationActions>
          </Confirmation>
        );
      })}
    </div>
  );
}

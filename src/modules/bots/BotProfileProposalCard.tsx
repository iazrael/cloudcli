import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  MessageSquare,
  Plus,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { api } from '@/shared/api';
import { Button } from '@/shared/ui';
import { cn } from '@/shared/utils';
import type { UpdateBotPayload } from '@/shared/types';
import { dispatchBotsChanged, readBotApiErrorMessage } from '@/modules/bots/utils/workingStateBytes';

type ProposalPayload = {
  botId: string | null;
  botName: string | null;
  soulPrompt: string;
  summary: string;
  suggestedGoals: string[];
  suggestedWakeupNote: string;
  /** True only when the MCP server validated and returned `status: 'proposed'` without error. */
  isApprovedProposal: boolean;
  /** Non-null when the MCP server rejected the proposal (e.g. validation or 2048-byte limit error). */
  rejectedError: string | null;
};

type BotProfileProposalCardProps = {
  /** Parsed or raw tool input object from `bot_profile_propose`. */
  toolInput: unknown;
  /** Optional parsed or raw tool result returned by `/mcp/bots`. */
  toolResult?: unknown;
  /** Fallback Bot id when tool result has not landed yet. */
  fallbackBotId?: string | null;
  /** True while the tool call is still streaming / awaiting MCP response. */
  isPending?: boolean;
  /** Optional action letting the user ask the Bot to keep refining the persona draft. */
  onContinueTuning?: () => void;
  /** Optional action triggering `/clear` after applying so the new L0 snapshot takes effect immediately. */
  onClearContext?: () => void;
  /** Optional action opening a fresh Bot session on engines without `/clear` support. */
  onStartNewSession?: (botId: string) => Promise<void> | void;
};

function parseRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

type UnwrappedMcpResult = {
  record: Record<string, unknown> | null;
  isError: boolean;
  rawErrorText: string | null;
};

function readFirstTextBlock(blocks: unknown): string | null {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return null;
  }
  const first = blocks[0];
  if (first && typeof first === 'object') {
    const text = (first as { text?: unknown }).text;
    if (typeof text === 'string') {
      return text;
    }
  }
  return null;
}

/**
 * Unwraps nested MCP tool result envelopes (including Codex `mcpToolCall`, which
 * JSON-stringifies the full `{ content, structuredContent }` MCP payload inside
 * `toolResult.content`) up to `maxDepth` layers while latching `isError` from any layer.
 */
function unwrapMcpResult(toolResult: unknown, maxDepth = 4): UnwrappedMcpResult {
  let current: unknown = toolResult;
  let isError = false;
  let rawErrorText: string | null = null;

  for (let depth = 0; depth < maxDepth; depth++) {
    const obj = parseRecord(current);
    if (!obj) {
      if (isError && typeof current === 'string' && current.trim()) {
        rawErrorText = current.trim();
      }
      return { record: null, isError, rawErrorText };
    }

    if (obj.isError === true) {
      isError = true;
    }

    if (
      typeof obj.status === 'string'
      || typeof obj.soulPrompt === 'string'
      || typeof obj.botId === 'string'
      || typeof obj.error === 'string'
    ) {
      return { record: obj, isError, rawErrorText };
    }

    const structured = parseRecord(obj.structuredContent ?? obj.structured_content);
    if (structured && Object.keys(structured).length > 0) {
      current = structured;
      continue;
    }

    const content = obj.content;
    if (typeof content === 'string') {
      const parsedObj = parseRecord(content);
      if (parsedObj) {
        current = parsedObj;
        continue;
      }
      try {
        const firstText = readFirstTextBlock(JSON.parse(content));
        if (firstText !== null) {
          current = firstText;
          continue;
        }
      } catch {
        // Plain-text MCP/engine error payload.
      }
      if (isError && content.trim()) {
        rawErrorText = content.trim();
      }
      return { record: null, isError, rawErrorText };
    }

    if (Array.isArray(content)) {
      const firstText = readFirstTextBlock(content);
      if (firstText !== null) {
        current = firstText;
        continue;
      }
      return { record: null, isError, rawErrorText };
    }

    return { record: obj, isError, rawErrorText };
  }

  return { record: parseRecord(current), isError, rawErrorText };
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
}

function resolveProposalPayload(
  toolInput: unknown,
  toolResult: unknown,
  fallbackBotId?: string | null,
): ProposalPayload | null {
  const unwrapped = unwrapMcpResult(toolResult);
  const resultObj = unwrapped.record;
  const inputObj = parseRecord(toolInput);

  const hasResultError = Boolean(
    unwrapped.isError
    || (typeof resultObj?.error === 'string' && resultObj.error.trim().length > 0),
  );
  const rejectedError = hasResultError
    ? (
        (typeof resultObj?.error === 'string' && resultObj.error.trim())
        || unwrapped.rawErrorText
        || '__REJECTED__'
      )
    : null;
  const isApprovedProposal = !hasResultError && resultObj?.status === 'proposed';

  const soulPrompt = !hasResultError && typeof resultObj?.soulPrompt === 'string'
    ? resultObj.soulPrompt.trim()
    : typeof inputObj?.soulPrompt === 'string'
      ? inputObj.soulPrompt.trim()
      : '';
  const summary = !hasResultError && typeof resultObj?.summary === 'string'
    ? resultObj.summary.trim()
    : typeof inputObj?.summary === 'string'
      ? inputObj.summary.trim()
      : '';

  if (!soulPrompt && !summary && !rejectedError) {
    return null;
  }

  const botId = !hasResultError && typeof resultObj?.botId === 'string' && resultObj.botId.trim()
    ? resultObj.botId.trim()
    : (fallbackBotId?.trim() || null);
  const botName = !hasResultError && typeof resultObj?.botName === 'string' && resultObj.botName.trim()
    ? resultObj.botName.trim()
    : null;
  const suggestedGoals = readStringArray(
    (!hasResultError ? resultObj?.suggestedGoals : undefined) ?? inputObj?.suggestedGoals,
  );
  const suggestedWakeupNote = !hasResultError && typeof resultObj?.suggestedWakeupNote === 'string'
    ? resultObj.suggestedWakeupNote.trim()
    : typeof inputObj?.suggestedWakeupNote === 'string'
      ? inputObj.suggestedWakeupNote.trim()
      : '';

  return {
    botId,
    botName,
    soulPrompt,
    summary,
    suggestedGoals,
    suggestedWakeupNote,
    isApprovedProposal,
    rejectedError,
  };
}

/**
 * Used by chat's `ToolRenderer` to render `bot_profile_propose` tool calls as an
 * interactive approval card so users can review and apply conversational L0 persona
 * drafts (plus optional initial L1 goals) with one click.
 */
export function BotProfileProposalCard({
  toolInput,
  toolResult,
  fallbackBotId = null,
  isPending = false,
  onContinueTuning,
  onClearContext,
  onStartNewSession,
}: BotProfileProposalCardProps) {
  const { t } = useTranslation('bots');
  const proposal = useMemo(
    () => resolveProposalPayload(toolInput, toolResult, fallbackBotId),
    [fallbackBotId, toolInput, toolResult],
  );

  // Controls whether the full L0 soulPrompt text is expanded inside the proposal card.
  const [showFullPrompt, setShowFullPrompt] = useState(false);
  // Whether applying this proposal should also write suggested initial goals / wakeup note into L1.
  const [syncGoals, setSyncGoals] = useState(true);
  // True while `PUT /api/bots/:botId` (and optional L1 patch) is running.
  const [applying, setApplying] = useState(false);
  // True after the user confirmed and persisted this proposal.
  const [applied, setApplied] = useState(false);
  // True while opening a fresh Bot session after applying on engines without `/clear`.
  const [startingNewSession, setStartingNewSession] = useState(false);
  // Error banner if saving the proposal fails.
  const [error, setError] = useState<string | null>(null);

  if (!proposal) {
    return null;
  }

  const isRejected = Boolean(proposal.rejectedError);
  const rejectedDisplayMessage = proposal.rejectedError === '__REJECTED__'
    ? t('proposal.rejectedDefaultError')
    : proposal.rejectedError;
  const hasSuggestedWorkbench = proposal.suggestedGoals.length > 0 || Boolean(proposal.suggestedWakeupNote);
  // Only MCP-validated `status: 'proposed'` drafts may be applied; failed or in-flight calls stay locked.
  const canApply = proposal.isApprovedProposal
    && Boolean(proposal.botId && proposal.soulPrompt)
    && !applying
    && !applied
    && !isPending;

  const handleApply = async () => {
    if (!canApply || !proposal.botId || !proposal.soulPrompt) {
      return;
    }
    setApplying(true);
    setError(null);
    try {
      // Submit soulPrompt and optional suggested workingState in one atomic PUT /api/bots/:botId
      // so validation (including the 2048-byte L1 ceiling) succeeds or fails together without partial writes.
      const patch: UpdateBotPayload = {
        soulPrompt: proposal.soulPrompt,
      };
      if (syncGoals && hasSuggestedWorkbench) {
        patch.workingState = {
          ...(proposal.suggestedGoals.length > 0 ? { activeGoals: proposal.suggestedGoals } : {}),
          ...(proposal.suggestedWakeupNote ? { nextWakeupNote: proposal.suggestedWakeupNote } : {}),
        };
      }
      const updateResponse = await api.bots.update(proposal.botId, patch);
      if (!updateResponse.ok) {
        setError(await readBotApiErrorMessage(updateResponse, t('proposal.applyFailed')));
        return;
      }

      dispatchBotsChanged(proposal.botId);
      setApplied(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('proposal.applyFailed'));
    } finally {
      setApplying(false);
    }
  };

  const handleStartNewSession = async () => {
    if (!onStartNewSession || !proposal.botId || startingNewSession) {
      return;
    }
    setStartingNewSession(true);
    setError(null);
    try {
      await onStartNewSession(proposal.botId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('proposal.applyFailed'));
    } finally {
      setStartingNewSession(false);
    }
  };

  return (
    <div
      data-testid="bot-profile-proposal-card"
      className={cn(
        'my-2 overflow-hidden rounded-xl border bg-card shadow-sm transition-colors',
        isRejected
          ? 'border-red-300/80 bg-red-500/[0.03] dark:border-red-900/60'
          : applied
            ? 'border-emerald-500/40 bg-emerald-500/[0.03]'
            : 'border-primary/30',
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/25 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              'flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md',
              isRejected
                ? 'bg-red-500/15 text-red-600 dark:text-red-400'
                : 'bg-primary/10 text-primary',
            )}
          >
            {isRejected ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : applied ? (
              <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
          </span>
          <div className="min-w-0">
            <p className="truncate text-xs font-semibold text-foreground">
              {proposal.botName
                ? t('proposal.titleWithName', { name: proposal.botName })
                : t('proposal.title')}
            </p>
            <p className="text-[11px] text-muted-foreground">
              {isRejected
                ? t('proposal.rejectedSubtitle')
                : applied
                  ? t('proposal.appliedSubtitle')
                  : t('proposal.subtitle')}
            </p>
          </div>
        </div>
        {isRejected ? (
          <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-700 dark:text-red-300">
            <AlertTriangle className="h-3 w-3" />
            {t('proposal.rejectedBadge')}
          </span>
        ) : applied ? (
          <span className="inline-flex flex-shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
            <Check className="h-3 w-3" />
            {t('proposal.appliedBadge')}
          </span>
        ) : null}
      </div>

      <div className="space-y-3 px-3.5 py-3 text-xs">
        {proposal.summary && (
          <div className="whitespace-pre-wrap leading-relaxed text-foreground">
            {proposal.summary}
          </div>
        )}

        {hasSuggestedWorkbench && (
          <div className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                {t('proposal.suggestedGoalsLabel')}
              </span>
              {!applied && !isRejected && (
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={syncGoals}
                    onChange={(event) => setSyncGoals(event.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-primary"
                  />
                  <span>{t('proposal.syncGoalsCheckbox')}</span>
                </label>
              )}
            </div>
            {proposal.suggestedGoals.length > 0 && (
              <ul className="space-y-1 text-foreground">
                {proposal.suggestedGoals.map((goal, idx) => (
                  <li key={`${idx}-${goal}`} className="flex items-start gap-1.5 leading-relaxed">
                    <span className="mt-1.5 h-1 w-1 flex-shrink-0 rounded-full bg-primary/70" />
                    <span>{goal}</span>
                  </li>
                ))}
              </ul>
            )}
            {proposal.suggestedWakeupNote && (
              <p className="border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground">
                {t('proposal.suggestedWakeupLabel', { note: proposal.suggestedWakeupNote })}
              </p>
            )}
          </div>
        )}

        {proposal.soulPrompt && (
          <div>
            <button
              type="button"
              onClick={() => setShowFullPrompt((current) => !current)}
              aria-expanded={showFullPrompt}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {showFullPrompt ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
              <span>{showFullPrompt ? t('proposal.hideFullPrompt') : t('proposal.showFullPrompt')}</span>
            </button>
            {showFullPrompt && (
              <pre className="mt-1.5 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg border border-border/60 bg-muted/30 p-2.5 font-sans text-xs leading-relaxed text-foreground">
                {proposal.soulPrompt}
              </pre>
            )}
          </div>
        )}

        {(rejectedDisplayMessage || error) && (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 px-2.5 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
          >
            {rejectedDisplayMessage || error}
          </div>
        )}

        {applied ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">
              <Bot className="h-3.5 w-3.5 flex-shrink-0" />
              <span>{t('proposal.appliedNextHint')}</span>
            </p>
            {onClearContext ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onClearContext}
                className="h-7 flex-shrink-0 gap-1 border-emerald-500/40 px-2.5 text-[11px] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{t('proposal.clearContextNow')}</span>
              </Button>
            ) : onStartNewSession && proposal.botId ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={startingNewSession}
                onClick={() => void handleStartNewSession()}
                className="h-7 flex-shrink-0 gap-1 border-emerald-500/40 px-2.5 text-[11px] text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
              >
                {startingNewSession ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Plus className="h-3 w-3" />
                )}
                <span>
                  {startingNewSession ? t('proposal.startingNewChat') : t('proposal.startNewChatNow')}
                </span>
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">
            {onContinueTuning && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={applying || isPending}
                onClick={onContinueTuning}
                className="h-8 gap-1.5 px-3 text-xs"
              >
                <MessageSquare className="h-3.5 w-3.5" />
                <span>{t('proposal.continueAdjusting')}</span>
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              disabled={!canApply}
              onClick={() => void handleApply()}
              className="h-8 gap-1.5 px-3 text-xs"
            >
              {applying ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{t('proposal.applying')}</span>
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5" />
                  <span>{t('proposal.applyAction')}</span>
                </>
              )}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

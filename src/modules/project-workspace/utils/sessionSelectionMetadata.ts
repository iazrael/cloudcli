import type { LLMProvider, ProjectSession } from '@/shared/types';

export type SessionSelectionMetadata = Partial<
  Pick<
    ProjectSession,
    | 'summary'
    | 'provider'
    | '__provider'
    | '__projectId'
    | 'worktreePath'
    | 'worktreeBranch'
    | 'isPinned'
    | 'botId'
    | 'imChannelType'
    | 'scheduledJobId'
    | 'forkedFromSessionId'
    | 'orchestrationParentSessionId'
  >
>;

const resolveProvider = (incoming: SessionSelectionMetadata): LLMProvider | undefined => {
  const candidate = incoming.__provider ?? incoming.provider;
  return typeof candidate === 'string' && candidate.trim()
    ? (candidate as LLMProvider)
    : undefined;
};

/**
 * Keep the open session object consumed by the workspace header and chat
 * independent from high-frequency sidebar fields (`lastActivity`,
 * `messageCount`, `forkAncestors`). Returns the same object identity when no
 * workspace-visible metadata changed so the main region does not re-render on
 * unrelated sidebar refreshes.
 *
 * When metadata does change, one-shot Conversations search jump targets are
 * stripped so a refreshed title never scrolls the transcript back to an old
 * search hit.
 */
export function mergeSessionSelectionMetadata(
  current: ProjectSession,
  incoming: SessionSelectionMetadata,
): ProjectSession {
  const nextSummary =
    typeof incoming.summary === 'string' && incoming.summary.trim()
      ? incoming.summary
      : current.summary;
  const nextProvider = resolveProvider(incoming) ?? current.__provider;
  const nextProjectId =
    typeof incoming.__projectId === 'string' && incoming.__projectId.trim()
      ? incoming.__projectId
      : current.__projectId;
  const nextWorktreePath =
    incoming.worktreePath !== undefined ? incoming.worktreePath : current.worktreePath;
  const nextWorktreeBranch =
    incoming.worktreeBranch !== undefined ? incoming.worktreeBranch : current.worktreeBranch;
  const nextIsPinned =
    incoming.isPinned !== undefined ? incoming.isPinned : current.isPinned;
  const nextBotId =
    incoming.botId !== undefined ? incoming.botId : current.botId;
  const nextImChannelType =
    incoming.imChannelType !== undefined ? incoming.imChannelType : current.imChannelType;
  const nextScheduledJobId =
    incoming.scheduledJobId !== undefined ? incoming.scheduledJobId : current.scheduledJobId;
  const nextForkedFromSessionId =
    incoming.forkedFromSessionId !== undefined
      ? incoming.forkedFromSessionId
      : current.forkedFromSessionId;
  const nextOrchestrationParentSessionId =
    incoming.orchestrationParentSessionId !== undefined
      ? incoming.orchestrationParentSessionId
      : current.orchestrationParentSessionId;

  if (
    current.summary === nextSummary
    && current.__provider === nextProvider
    && current.__projectId === nextProjectId
    && current.worktreePath === nextWorktreePath
    && current.worktreeBranch === nextWorktreeBranch
    && current.isPinned === nextIsPinned
    && current.botId === nextBotId
    && current.imChannelType === nextImChannelType
    && current.scheduledJobId === nextScheduledJobId
    && current.forkedFromSessionId === nextForkedFromSessionId
    && current.orchestrationParentSessionId === nextOrchestrationParentSessionId
  ) {
    return current;
  }

  const {
    __searchTargetSnippet: _snippet,
    __searchTargetTimestamp: _timestamp,
    ...session
  } = current;

  return {
    ...session,
    summary: nextSummary,
    ...(nextProvider !== undefined ? { __provider: nextProvider } : {}),
    ...(nextProjectId !== undefined ? { __projectId: nextProjectId } : {}),
    ...(nextWorktreePath !== undefined ? { worktreePath: nextWorktreePath } : {}),
    ...(nextWorktreeBranch !== undefined ? { worktreeBranch: nextWorktreeBranch } : {}),
    ...(nextIsPinned !== undefined ? { isPinned: nextIsPinned } : {}),
    ...(nextBotId !== undefined ? { botId: nextBotId } : {}),
    ...(nextImChannelType !== undefined ? { imChannelType: nextImChannelType } : {}),
    ...(nextScheduledJobId !== undefined ? { scheduledJobId: nextScheduledJobId } : {}),
    ...(nextForkedFromSessionId !== undefined
      ? { forkedFromSessionId: nextForkedFromSessionId }
      : {}),
    ...(nextOrchestrationParentSessionId !== undefined
      ? { orchestrationParentSessionId: nextOrchestrationParentSessionId }
      : {}),
  };
}

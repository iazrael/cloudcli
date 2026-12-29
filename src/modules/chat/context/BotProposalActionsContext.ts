import { createContext, useContext } from 'react';

type BotProposalActionsContextValue = {
  /** Owning Bot id of the open session, used as fallback while streaming. */
  activeBotId: string | null;
  /** Historical transcripts may display tool evidence, never interactive execution cards. */
  readOnly?: boolean;
  appliedProposalIds?: ReadonlySet<string>;
  onApplied?: (proposalId: string) => void;
  onViewTasks?: () => void;
  /** Currently saved persona prompt of the active Bot so applied proposal cards stay collapsed across reloads. */
  activeBotSoulPrompt?: string | null;
  /** Sends a follow-up prompt so the user can keep refining a drafted persona. */
  onContinueTuning?: () => void;
  /** Opens the `/clear` confirmation flow so a newly applied persona snapshot takes effect immediately. */
  onClearContext?: () => void;
  /** Opens a fresh session for the Bot on engines without `/clear` so a new persona snapshot takes effect immediately. */
  onStartNewSession?: (botId: string) => Promise<void> | void;
};

/**
 * Provides Bot persona proposal follow-up actions from `ChatInterface` down to
 * `ToolRenderer` without prop-drilling through the virtualized transcript tree.
 */
export const BotProposalActionsContext = createContext<BotProposalActionsContextValue>({
  activeBotId: null,
});

/** Reads optional Bot proposal card actions inside the active chat transcript. */
export function useBotProposalActions(): BotProposalActionsContextValue {
  return useContext(BotProposalActionsContext);
}

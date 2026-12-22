import { createContext, useContext } from 'react';

type BotProposalActionsContextValue = {
  /** Owning Bot id of the open session, used as fallback while streaming. */
  activeBotId: string | null;
  /** Sends a follow-up prompt so the user can keep refining a drafted L0 persona. */
  onContinueTuning?: () => void;
  /** Opens the `/clear` confirmation flow so a newly applied L0 snapshot takes effect immediately. */
  onClearContext?: () => void;
  /** Opens a fresh session for the Bot on engines without `/clear` so a new L0 snapshot takes effect immediately. */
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

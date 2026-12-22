import { Bot, Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useBotDetail } from '@/modules/bots/hooks/useBotDetail';

type BotBootstrapEmptyStateProps = {
  botId: string;
  /** Sends a chosen bootstrap prompt straight into the conversation. */
  onSendPrompt: (prompt: string) => void;
};

const BOOTSTRAP_PRESET_KEYS = [
  'releaseGuard',
  'projectPatrol',
  'personalOrganizer',
  'freeChat',
] as const;

/**
 * Used by `ChatInterface` when an active Bot-bound conversation has zero messages.
 * Guides first-time Bots (empty L0 `soulPrompt`) through conversational persona setup
 * via one-tap direction pills, and shows a clean Bot-ready card once L0 is configured.
 */
export function BotBootstrapEmptyState({
  botId,
  onSendPrompt,
}: BotBootstrapEmptyStateProps) {
  const { t } = useTranslation('bots');
  const { bot } = useBotDetail(botId);

  if (!bot) {
    return null;
  }

  const hasSoul = Boolean(bot.soulPrompt.trim());
  const isInactive = bot.status !== 'active';

  if (!hasSoul) {
    return (
      <div className="flex min-h-0 flex-1 overflow-y-auto px-4">
        <div className="m-auto w-full max-w-lg py-6">
          <div className="text-center">
            <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
              <Sparkles className="h-5 w-5" />
            </div>
            <h2 className="text-base font-semibold tracking-tight text-foreground sm:text-lg">
              {t('bootstrap.title', { name: bot.name })}
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground sm:text-[13px]">
              {t('bootstrap.description')}
            </p>
          </div>

          {!isInactive && (
            <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {BOOTSTRAP_PRESET_KEYS.map((presetKey) => (
                <button
                  key={presetKey}
                  type="button"
                  onClick={() => onSendPrompt(t(`bootstrap.presets.${presetKey}.prompt`))}
                  className="group rounded-xl border border-border/70 bg-card/70 px-3.5 py-2.5 text-left transition-all hover:border-primary/40 hover:bg-primary/[0.04] active:scale-[0.99]"
                >
                  <p className="text-xs font-medium text-foreground group-hover:text-primary">
                    {t(`bootstrap.presets.${presetKey}.label`)}
                  </p>
                  <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">
                    {t(`bootstrap.presets.${presetKey}.hint`)}
                  </p>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-y-auto px-4">
      <div className="m-auto w-full max-w-md py-6 text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <Bot className="h-5 w-5" />
        </div>
        <h2 className="text-base font-semibold text-foreground">{bot.name}</h2>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {t('bootstrap.readyDescription')}
        </p>

        {bot.workingState.activeGoals.length > 0 && (
          <div className="mt-4 rounded-xl border border-border/70 bg-muted/25 px-3.5 py-2.5 text-left">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t('drawer.dashboardGoalsTitle')}
            </p>
            <ul className="mt-1.5 space-y-1 text-xs text-foreground">
              {bot.workingState.activeGoals.slice(0, 3).map((goal, idx) => (
                <li key={`${idx}-${goal}`} className="flex items-start gap-1.5">
                  <span className="mt-1.5 h-1 w-1 flex-shrink-0 rounded-full bg-primary/70" />
                  <span className="line-clamp-2">{goal}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {!isInactive && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => onSendPrompt(t('bootstrap.tunePersonaPrompt'))}
              className="inline-flex items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >
              <Sparkles className="h-3.5 w-3.5 text-primary" />
              <span>{t('actions.tunePersonaInChat')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

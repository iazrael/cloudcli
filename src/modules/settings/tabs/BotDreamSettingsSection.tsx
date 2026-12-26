import { useCallback, useEffect, useState } from 'react';
import { Loader2, MoonStar, RotateCcw } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api, readApiPayload } from '@/shared/api';
import type { BotDreamSettingsView } from '@/shared/types';
import { Button } from '@/shared/ui';

const DEFAULT_WINDOW_START = '04:00';
const DEFAULT_WINDOW_END = '06:00';

/** Rendered by `BotMemorySettingsTab` to configure scheduled Bot memory dreaming (Dream). */
export function BotDreamSettingsSection() {
  const { t } = useTranslation('settings');

  // Persisted server view from `/api/bots/settings/dream` used to display active status and reset state.
  const [serverSettings, setServerSettings] = useState<BotDreamSettingsView | null>(null);
  // Tracks initial fetch state while loading saved dreaming settings.
  const [isLoading, setIsLoading] = useState(true);
  // Draft toggle controlling whether automatic scheduled dreaming is enabled.
  const [enabled, setEnabled] = useState(false);
  // Draft start wall-clock time (`HH:MM`) for the daily dreaming window.
  const [windowStart, setWindowStart] = useState(DEFAULT_WINDOW_START);
  // Draft end wall-clock time (`HH:MM`) for the daily dreaming window.
  const [windowEnd, setWindowEnd] = useState(DEFAULT_WINDOW_END);
  // Disables form controls while a PUT or DELETE request is in flight.
  const [isSaving, setIsSaving] = useState(false);
  // Feedback message shown after load, save, or reset operations.
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);

  const applyServerView = useCallback((view: BotDreamSettingsView) => {
    setServerSettings(view);
    setEnabled(view.enabled);
    setWindowStart(view.windowStart);
    setWindowEnd(view.windowEnd);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await api.bots.getDreamSettings();
        const data = await readApiPayload<{ settings: BotDreamSettingsView }>(
          response,
          t('botDream.loadError'),
        );
        if (!cancelled) {
          applyServerView(data.settings);
        }
      } catch (error) {
        if (!cancelled) {
          setNotice({
            kind: 'error',
            text: error instanceof Error ? error.message : t('botDream.loadError'),
          });
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyServerView, t]);

  const handleSave = async () => {
    const start = windowStart.trim();
    const end = windowEnd.trim();
    if (!start || !end || start === end) {
      setNotice({ kind: 'error', text: t('botDream.invalidWindow') });
      return;
    }

    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.updateDreamSettings({
        enabled,
        windowStart: start,
        windowEnd: end,
      });
      const data = await readApiPayload<{ settings: BotDreamSettingsView }>(
        response,
        t('botDream.saveError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botDream.saveSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botDream.saveError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleReset = async () => {
    setIsSaving(true);
    setNotice(null);
    try {
      const response = await api.bots.resetDreamSettings();
      const data = await readApiPayload<{ settings: BotDreamSettingsView }>(
        response,
        t('botDream.resetError'),
      );
      applyServerView(data.settings);
      setNotice({ kind: 'success', text: t('botDream.resetSuccess') });
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : t('botDream.resetError'),
      });
    } finally {
      setIsSaving(false);
    }
  };

  const isCustomOrEnabled = Boolean(
    serverSettings
      && (
        serverSettings.enabled
        || serverSettings.windowStart !== DEFAULT_WINDOW_START
        || serverSettings.windowEnd !== DEFAULT_WINDOW_END
      ),
  );

  const statusLabel = serverSettings?.enabled
    ? t('botDream.statusEnabled', {
        start: serverSettings.windowStart,
        end: serverSettings.windowEnd,
      })
    : t('botDream.statusDisabled');

  return (
    <SettingsSection
      title={t('botDream.sectionTitle')}
      description={t('botDream.sectionDescription')}
    >
      <SettingsCard divided>
        {isLoading ? (
          <div className="flex items-center gap-2 p-4 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t('botDream.loading')}</span>
          </div>
        ) : (
          <>
            <SettingsRow
              label={t('botDream.enableLabel')}
              description={t('botDream.enableDescription')}
            >
              <SettingsToggle
                ariaLabel={t('botDream.enableLabel')}
                checked={enabled}
                disabled={isSaving}
                onChange={(checked) => {
                  setEnabled(checked);
                  setNotice(null);
                }}
              />
            </SettingsRow>

            <div className="space-y-4 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
                  <MoonStar className="h-3.5 w-3.5" />
                  {statusLabel}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="bot-dream-window-start" className="block text-xs font-medium text-foreground">
                    {t('botDream.windowStartLabel')}
                  </label>
                  <input
                    id="bot-dream-window-start"
                    type="time"
                    value={windowStart}
                    onChange={(event) => {
                      setWindowStart(event.target.value);
                      setNotice(null);
                    }}
                    disabled={isSaving}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="bot-dream-window-end" className="block text-xs font-medium text-foreground">
                    {t('botDream.windowEndLabel')}
                  </label>
                  <input
                    id="bot-dream-window-end"
                    type="time"
                    value={windowEnd}
                    onChange={(event) => {
                      setWindowEnd(event.target.value);
                      setNotice(null);
                    }}
                    disabled={isSaving}
                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-primary disabled:opacity-60"
                  />
                </div>
              </div>

              <p className="text-xs text-muted-foreground">{t('botDream.windowHint')}</p>

              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                {isCustomOrEnabled && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isSaving}
                    onClick={() => void handleReset()}
                    className="gap-1.5"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {t('botDream.resetButton')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  disabled={isSaving}
                  onClick={() => void handleSave()}
                  className="gap-1.5"
                >
                  {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  {t('botDream.saveButton')}
                </Button>
              </div>

              {notice && (
                <p
                  role={notice.kind === 'error' ? 'alert' : 'status'}
                  className={`text-xs ${
                    notice.kind === 'error'
                      ? 'text-destructive'
                      : 'text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {notice.text}
                </p>
              )}

              <p className="text-xs text-muted-foreground">{t('botDream.hotReloadNote')}</p>
            </div>
          </>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

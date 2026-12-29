import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { AUTH_ACCOUNT_CHANGED_EVENT } from '@/shared/constants';
import { api } from '@/shared/api';
import { voicePlayer } from '@/shared/localSpeechPlayer';
import { readVoiceConfig, VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';
import { isNotificationSoundEnabled, isVoiceCaptureActive } from '@/shared/utils';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Mounted only inside the authenticated route. Offers carry opaque ids, not transcripts. */
export default function VoiceReportReceiver() {
  const { t } = useTranslation(['settings', 'common']);
  useEffect(() => {
    let disposed = false,
      gesture = false,
      interacted = false,
      client = '',
      loop: AbortController | undefined,
      retry: ReturnType<typeof setTimeout> | undefined,
      playingId = '',
      lastTouch = 0;
    const eligible = () =>
      !disposed &&
      gesture &&
      document.visibilityState === 'visible' &&
      readVoiceConfig().auto &&
      isNotificationSoundEnabled() &&
      !isVoiceCaptureActive();
    const leave = () => {
      loop?.abort();
      loop = undefined;
      if (retry) clearTimeout(retry);
      if (playingId) {
        voicePlayer.stopIfCurrent(playingId);
        toast.dismiss(playingId);
      }
      playingId = '';
      const old = client;
      client = '';
      if (old) {
        void api.voice.delivery('leave', { client: old }).catch((error) => {
          if (!isAbortError(error)) console.warn('[VoiceReportReceiver] Failed to leave delivery session:', error);
        });
      }
    };
    const watch = async () => {
      if (!eligible()) {
        leave();
        return;
      }
      if (loop) return;
      const ctl = new AbortController();
      loop = ctl;
      try {
        const status = await api.voice.ttsStatus();
        if (!status.ok) return;
        const capability=await status.json();
        if (!(capability.activeReady ?? capability.phase==='ready')) return;
        const res = await api.voice.delivery('register', {}, ctl.signal);
        if (!res.ok) return;
        const key = (await res.json()).client;
        if (ctl.signal.aborted) return;
        client = key;
        // Keep this exact registration alive while the shared audio element is playing.
        // Report audio never overlaps: the host holds at most three short-lived pending receipts.
        const disconnect = () => {
          if (loop !== ctl || ctl.signal.aborted) return;
          // Preserve ctl ownership: finally unregisters the stale key and retries if still eligible.
          ctl.abort();
          if (playingId) voicePlayer.stopIfCurrent(playingId);
        };
        const heartbeat = setInterval(() => {
          if (ctl.signal.aborted || !eligible()) return;
          const touched = interacted;
          interacted = false;
          void api.voice
            .delivery('pulse', { client: key, interacted: touched }, ctl.signal)
            .then((r) => {
              if (!r.ok) disconnect();
            })
            .catch(disconnect);
        }, 4000);
        ctl.signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true });
        while (eligible() && !ctl.signal.aborted) {
          const touched = interacted;
          interacted = false;
          const poll = await api.voice.delivery('poll', { client: key, interacted: touched }, ctl.signal);
          if (!poll.ok) break;
          const id = (await poll.json()).offer;
          if (!id || !eligible() || ctl.signal.aborted) continue;
          if (voicePlayer.busy) {
            void api.voice.delivery('ack', { client: key, id, phase: 'error' }).catch((error) => {
              if (!isAbortError(error)) console.warn('[VoiceReportReceiver] Failed to report busy error ack:', error);
            });
            continue;
          }
          const ack = (phase: string) =>
            api.voice.delivery('ack', { client: key, id, phase }).catch((error) => {
              if (!isAbortError(error)) console.warn(`[VoiceReportReceiver] Failed to send ${phase} ack:`, error);
            });
          playingId = id;
          toast(t('settings:voiceSettings.reportTitle'), {
            id,
            duration: Infinity,
            action: {
              label: t('common:execution.stop'),
              onClick: () => {
                if (playingId === id) voicePlayer.stopIfCurrent(id);
              },
            },
          });
          const played = await voicePlayer.playReceipt(
            id,
            (signal) => api.voice.delivery('claim', { client: key, id, sid: readVoiceConfig().sid }, signal),
            () => {
              void ack('playing');
            },
          );
          toast.dismiss(id);
          if (!played && voicePlayer.getSnapshot(id).error==='unsupported-text') toast.error(t('settings:voiceSettings.reportMatchaLimit'));
          if (playingId === id) playingId = '';
          await ack(played ? 'ended' : 'error');
        }
      } catch (error) {
        /* temporary disconnection: never queue a report for later */
        if (!ctl.signal.aborted && !isAbortError(error)) {
          console.warn('[VoiceReportReceiver] Delivery watch loop failed:', error);
        }
      } finally {
        if (loop === ctl) {
          leave();
          if (eligible()) retry = setTimeout(() => void watch(), 3000);
        }
      }
    };
    const activity = async (event: Event) => {
      if (!event.isTrusted) return;
      if (client) {
        if (Date.now() - lastTouch > 750) {
          lastTouch = Date.now();
          interacted = false;
          void api.voice.delivery('pulse', { client, interacted: true }, loop?.signal).catch((error) => {
            if (!isAbortError(error)) console.warn('[VoiceReportReceiver] Failed to send interaction pulse:', error);
          });
        }
      } else {
        interacted = true;
      }
      if (!gesture && readVoiceConfig().auto) gesture = await voicePlayer.unlock();
      void watch();
    };
    const account = () => {
      gesture = false;
      leave();
      voicePlayer.stop();
    };
    window.addEventListener(AUTH_ACCOUNT_CHANGED_EVENT, account);
    const update = () => {
      void watch();
    };
    window.addEventListener('pointerdown', activity);
    window.addEventListener('keydown', activity);
    document.addEventListener('visibilitychange', update);
    for (const event of [VOICE_CONFIG_SYNC_EVENT, 'voice-capture:change', 'notification-sound:change', 'storage'])
      window.addEventListener(event, update);
    window.addEventListener('pagehide', leave);
    return () => {
      disposed = true;
      account();
      window.removeEventListener(AUTH_ACCOUNT_CHANGED_EVENT, account);
      window.removeEventListener('pointerdown', activity);
      window.removeEventListener('keydown', activity);
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('pagehide', leave);
      for (const event of [
        VOICE_CONFIG_SYNC_EVENT,
        'voice-capture:change',
        'notification-sound:change',
        'storage',
      ])
        window.removeEventListener(event, update);
    };
  }, [t]);
  return null;
}

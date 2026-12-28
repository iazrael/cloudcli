import { useEffect } from 'react';
import { AUTH_ACCOUNT_CHANGED_EVENT } from '@/shared/constants';
import { api } from '@/shared/api';
import { voicePlayer } from '@/shared/localSpeechPlayer';
import { readVoiceConfig, VOICE_CONFIG_SYNC_EVENT } from '@/shared/voiceConfig';
import { isNotificationSoundEnabled, isVoiceCaptureActive } from '@/shared/utils';

/** Mounted only inside the authenticated route. Offers carry opaque ids, not transcripts. */
export default function VoiceReportReceiver() {
  useEffect(() => {
    let disposed = false,
      gesture = false,
      interacted = false,
      client = '',
      loop: AbortController | undefined,
      retry: ReturnType<typeof setTimeout> | undefined,
      autoPlaying = false,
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
      if (autoPlaying) voicePlayer.stop();
      autoPlaying = false;
      const old = client;
      client = '';
      if (old) void api.voice.delivery('leave', { client: old }).catch(() => {});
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
        if (!status.ok || (await status.json()).phase !== 'ready') return;
        const res = await api.voice.delivery('register', {}, ctl.signal);
        if (!res.ok) return;
        const key = (await res.json()).client;
        if (ctl.signal.aborted) return;
        client = key;
        // Keep this exact registration alive while the shared audio element is playing.
        // Report audio never overlaps: the host holds at most three short-lived pending receipts.
        const heartbeat = setInterval(() => {
          if (ctl.signal.aborted || !eligible()) return;
          const touched = interacted;
          interacted = false;
          void api.voice
            .delivery('pulse', { client: key, interacted: touched }, ctl.signal)
            .then((r) => {
              if (!r.ok && loop === ctl) leave();
            })
            .catch(() => {
              if (loop === ctl) leave();
            });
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
            void api.voice.delivery('ack', { client: key, id, phase: 'error' }).catch(() => {});
            continue;
          }
          const ack = (phase: string) => api.voice.delivery('ack', { client: key, id, phase }).catch(() => {});
          autoPlaying = true;
          const played = await voicePlayer.playReceipt(
            id,
            (signal) => api.voice.delivery('claim', { client: key, id, sid: readVoiceConfig().sid }, signal),
            () => {
              void ack('playing');
            },
          );
          autoPlaying = false;
          await ack(played ? 'ended' : 'error');
        }
      } catch {
        /* temporary disconnection: never queue a report for later */
      } finally {
        if (loop === ctl) {
          leave();
          if (eligible()) retry = setTimeout(() => void watch(), 3000);
        }
      }
    };
    const activity = async (event: Event) => {
      if (!event.isTrusted) return;
      interacted = true;
      if (client && Date.now() - lastTouch > 750) {
        lastTouch = Date.now();
        void api.voice.delivery('pulse', { client, interacted: true }, loop?.signal).catch(() => {});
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
  }, []);
  return null;
}

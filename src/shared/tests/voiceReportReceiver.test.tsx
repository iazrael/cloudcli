import { render, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ delivery: vi.fn(), play: vi.fn(), stop: vi.fn(), toast: vi.fn(), t: (s: string) => s }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: f.t }) }));
vi.mock('sonner', () => ({ toast: Object.assign(f.toast, { dismiss: vi.fn() }) }));
vi.mock('@/shared/api', () => ({ api: { voice: { ttsStatus: async () => Response.json({ phase: 'ready' }), delivery: f.delivery } } }));
vi.mock('@/shared/voiceConfig', () => ({ VOICE_CONFIG_SYNC_EVENT: 'voice:sync', readVoiceConfig: () => ({ auto: true, sid: 3 }) }));
vi.mock('@/shared/utils', () => ({ isNotificationSoundEnabled: () => true, isVoiceCaptureActive: () => false }));
vi.mock('@/shared/localSpeechPlayer', () => ({ voicePlayer: { unlock: async () => true, stop: vi.fn(), stopIfCurrent: f.stop, playReceipt: f.play, busy: false, getSnapshot:()=>({error:null}) } }));
import VoiceReportReceiver from '@/shared/context/VoiceReportReceiver';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); vi.useRealTimers(); });

it('stops the current report without unregistering or swallowing the queued next turn', async () => {
  const subscribe = vi.spyOn(window, 'addEventListener');
  let polled = 0;
  let stop!: () => void;
  f.delivery.mockImplementation(async (op: string) => {
    if (op === 'register') return Response.json({ client: 'tab' });
    if (op === 'poll') return ++polled < 3 ? Response.json({ offer: 'run'+polled }) : new Promise(() => {});
    return Response.json({});
  });
  f.play.mockImplementationOnce(() => new Promise((res) => { stop = () => res(false); })).mockResolvedValueOnce(true);
  f.stop.mockImplementationOnce(stopKey => { if(stopKey === 'run1') stop(); });
  render(<VoiceReportReceiver />);
  const gesture = subscribe.mock.calls.find(([name]) => name === 'pointerdown')?.[1] as EventListener;
  gesture({ isTrusted: true } as Event);
  await vi.waitFor(() => expect(f.play).toHaveBeenCalledTimes(1));
  f.toast.mock.calls[0][1].action.onClick();
  await vi.waitFor(() => expect(f.play).toHaveBeenCalledTimes(2));
  expect(f.play.mock.calls.map(args => args[0])).toEqual(['run1','run2']);
  expect(f.delivery.mock.calls.map(args => args[0])).not.toContain('leave');
});

it('re-registers an eligible page after a heartbeat fails while polling, without user input', async () => {
  vi.useFakeTimers();
  const subscribe = vi.spyOn(window, 'addEventListener');
  f.delivery.mockImplementation(async (op: string, _: unknown, s?: AbortSignal) => {
    if (op === 'register') return Response.json({ client:'k' });
    if (op === 'poll') return new Promise((_, reject) => s?.addEventListener('abort',()=>reject(new Error('aborted'))));
    if (op === 'pulse') throw Error('network');
    return Response.json({});
  });
  render(<VoiceReportReceiver />);
  const gesture = subscribe.mock.calls.find(([name]) => name === 'pointerdown')?.[1] as EventListener;
  gesture({ isTrusted: true } as Event);
  await vi.advanceTimersByTimeAsync(4005);
  await vi.advanceTimersByTimeAsync(3005);
  expect(f.delivery.mock.calls.filter(([op])=>op === 'register')).toHaveLength(2);
});

it('clears interacted after an immediate pulse so the next heartbeat does not steal recency', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const subscribe = vi.spyOn(window, 'addEventListener');
  f.delivery.mockImplementation(async (op: string, _body?: unknown, signal?: AbortSignal) => {
    if (op === 'register') return Response.json({ client: 'tab-a' });
    if (op === 'poll') return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    return Response.json({});
  });
  render(<VoiceReportReceiver />);
  const gesture = subscribe.mock.calls.find(([name]) => name === 'pointerdown')?.[1] as EventListener;

  // Initial gesture registers and starts poll.
  gesture({ isTrusted: true } as Event);
  await vi.advanceTimersByTimeAsync(50);

  // At t=12s, click triggers an immediate pulse(true).
  vi.advanceTimersByTime(1_950);
  gesture({ isTrusted: true } as Event);
  await vi.advanceTimersByTimeAsync(0);

  // At t=14s (4s heartbeat), pulse must report interacted=false rather than re-sending true.
  await vi.advanceTimersByTimeAsync(2_050);

  const pulses = f.delivery.mock.calls
    .filter(([op]) => op === 'pulse')
    .map(([, body]) => (body as { interacted: boolean }).interacted);
  expect(pulses).toEqual([true, false]);
});

it('drops throttled rapid clicks on a connected client so the next heartbeat never delays stale interaction, while keeping initial unregistered gesture', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const subscribe = vi.spyOn(window, 'addEventListener');
  f.delivery.mockImplementation(async (op: string, _body?: unknown, signal?: AbortSignal) => {
    if (op === 'register') return Response.json({ client: 'tab-a' });
    if (op === 'poll') return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    return Response.json({});
  });
  render(<VoiceReportReceiver />);
  const gesture = subscribe.mock.calls.find(([name]) => name === 'pointerdown')?.[1] as EventListener;

  // Initial click before registration must still be reported as interacted=true on the first poll.
  gesture({ isTrusted: true } as Event);
  await vi.advanceTimersByTimeAsync(50);
  const firstPoll = f.delivery.mock.calls.find(([op]) => op === 'poll');
  expect((firstPoll?.[1] as { interacted?: boolean } | undefined)?.interacted).toBe(true);

  // At t=12.0s click sends immediate pulse(true); at t=12.2s rapid click is within 750ms throttle.
  vi.advanceTimersByTime(1_950);
  gesture({ isTrusted: true } as Event);
  vi.advanceTimersByTime(200);
  gesture({ isTrusted: true } as Event);
  await vi.advanceTimersByTimeAsync(0);

  // At t=14.0s heartbeat must send interacted=false, not the throttled 12.2s click.
  await vi.advanceTimersByTimeAsync(1_850);

  const pulses = f.delivery.mock.calls
    .filter(([op]) => op === 'pulse')
    .map(([, body]) => (body as { interacted: boolean }).interacted);
  expect(pulses).toEqual([true, false]);
});

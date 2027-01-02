import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  closeNotificationAudioContext,
  playNotificationSound,
  setNotificationSoundEnabled,
  setVoiceCaptureActive,
} from '@/shared/utils';

class FakeNotificationAudioContext {
  static instances: FakeNotificationAudioContext[] = [];
  static nextResume: (() => Promise<void>) | null = null;

  state: AudioContextState = 'running';
  currentTime = 0;
  destination = {};
  oscillatorStarts = 0;
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  resume = vi.fn(async () => {
    if (FakeNotificationAudioContext.nextResume) {
      const handler = FakeNotificationAudioContext.nextResume;
      FakeNotificationAudioContext.nextResume = null;
      await handler();
      return;
    }
    this.state = 'running';
  });

  constructor() {
    FakeNotificationAudioContext.instances.push(this);
  }

  createOscillator() {
    return {
      type: '',
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: vi.fn(() => {
        this.oscillatorStarts += 1;
      }),
      stop: vi.fn(),
    };
  }

  createGain() {
    return {
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    };
  }
}

describe('notification audio lifecycle release', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    FakeNotificationAudioContext.instances = [];
    FakeNotificationAudioContext.nextResume = null;
    vi.stubGlobal('AudioContext', FakeNotificationAudioContext);
    setNotificationSoundEnabled(true);
    setVoiceCaptureActive(false);
    closeNotificationAudioContext();
  });

  afterEach(() => {
    closeNotificationAudioContext();
    setVoiceCaptureActive(false);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('closes the notification AudioContext automatically after the chime finishes and extends the idle timer across bursts', async () => {
    await playNotificationSound();
    expect(FakeNotificationAudioContext.instances).toHaveLength(1);
    const first = FakeNotificationAudioContext.instances[0];
    expect(first.oscillatorStarts).toBe(2);
    expect(first.close).not.toHaveBeenCalled();

    // A second chime inside the idle window reuses the context and pushes out auto-close.
    await vi.advanceTimersByTimeAsync(400);
    await playNotificationSound();
    expect(FakeNotificationAudioContext.instances).toHaveLength(1);
    expect(first.oscillatorStarts).toBe(4);
    expect(first.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(400);
    expect(first.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(250);
    expect(first.close).toHaveBeenCalledTimes(1);

    // Next chime lazily creates a clean replacement context.
    await playNotificationSound();
    expect(FakeNotificationAudioContext.instances).toHaveLength(2);
  });

  test('closes an active notification AudioContext immediately on background visibilitychange and pagehide', async () => {
    await playNotificationSound();
    const first = FakeNotificationAudioContext.instances[0];
    expect(first.close).not.toHaveBeenCalled();

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(first.close).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await playNotificationSound();
    const second = FakeNotificationAudioContext.instances[1];
    expect(second.close).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pagehide'));
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  test('does not play stale tones when closed mid-resume and closes rejected contexts cleanly', async () => {
    let resolveResume!: () => void;
    FakeNotificationAudioContext.nextResume = () => new Promise<void>((resolve) => {
      resolveResume = resolve;
    });
    class SuspendedContext extends FakeNotificationAudioContext {
      constructor() {
        super();
        this.state = 'suspended';
      }
    }
    vi.stubGlobal('AudioContext', SuspendedContext);

    const gated = playNotificationSound();
    const first = FakeNotificationAudioContext.instances[0];
    closeNotificationAudioContext();
    expect(first.close).toHaveBeenCalledTimes(1);
    resolveResume();
    await gated;
    expect(first.oscillatorStarts).toBe(0);

    // Rejected resume closes the context instead of leaving a suspended handle open.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    FakeNotificationAudioContext.nextResume = () => Promise.reject(new DOMException('Not allowed', 'NotAllowedError'));
    await playNotificationSound();
    const second = FakeNotificationAudioContext.instances[1];
    expect(second.close).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test('skips AudioContext creation while the document is hidden unless forced', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });

    await playNotificationSound();
    expect(FakeNotificationAudioContext.instances).toHaveLength(0);

    await playNotificationSound({ force: true });
    expect(FakeNotificationAudioContext.instances).toHaveLength(1);
    expect(FakeNotificationAudioContext.instances[0].oscillatorStarts).toBe(2);
  });

  test('resumes an iOS WebKit interrupted AudioContext before scheduling tones', async () => {
    class InterruptedContext extends FakeNotificationAudioContext {
      constructor() {
        super();
        this.state = 'interrupted' as AudioContextState;
      }
    }
    vi.stubGlobal('AudioContext', InterruptedContext);

    await playNotificationSound();
    expect(FakeNotificationAudioContext.instances).toHaveLength(1);
    const context = FakeNotificationAudioContext.instances[0];
    expect(context.resume).toHaveBeenCalledTimes(1);
    expect(context.oscillatorStarts).toBe(2);
    expect(context.close).not.toHaveBeenCalled();
  });

  test('closes a hanging AudioContext.resume() after the bounded timeout and ignores non-running resumes', async () => {
    class SuspendedContext extends FakeNotificationAudioContext {
      constructor() {
        super();
        this.state = 'suspended';
      }
    }
    vi.stubGlobal('AudioContext', SuspendedContext);

    // Never-settling resume() must time out and close the handle cleanly.
    FakeNotificationAudioContext.nextResume = () => new Promise<void>(() => {});
    const pending = playNotificationSound();
    const first = FakeNotificationAudioContext.instances[0];
    expect(first.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2500);
    await pending;
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(first.oscillatorStarts).toBe(0);

    // A resume() that resolves without reaching `running` must also close the handle.
    FakeNotificationAudioContext.nextResume = async () => {};
    await playNotificationSound();
    const second = FakeNotificationAudioContext.instances[1];
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(second.oscillatorStarts).toBe(0);

    // Voice capture starting while resume() is pending must also release the handle.
    const pendingResume: { resolve?: () => void } = {};
    FakeNotificationAudioContext.nextResume = () =>
      new Promise<void>((resolve) => {
        pendingResume.resolve = resolve;
      });
    const voiceRace = playNotificationSound();
    const third = FakeNotificationAudioContext.instances[2];
    setVoiceCaptureActive(true);
    third.state = 'running';
    pendingResume.resolve?.();
    await voiceRace;
    setVoiceCaptureActive(false);
    expect(third.close).toHaveBeenCalledTimes(1);
    expect(third.oscillatorStarts).toBe(0);
  });
});

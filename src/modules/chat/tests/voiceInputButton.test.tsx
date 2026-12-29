import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import type { VoiceInputState } from '@/shared/types';

vi.mock('react-i18next',()=>({useTranslation:()=>({t:(key:string)=>key})}));


function setup(state:VoiceInputState='idle'){
  const callbacks={onStart:vi.fn(),onFinish:vi.fn(),onCancel:vi.fn(),onToggle:vi.fn(),onCancelZoneChange:vi.fn()};
  const view=render(<VoiceInputButton state={state} {...callbacks}/>);
  const button=screen.getByRole('button');
  const pointer=(type:string,y=100,x=200)=>{
    const event=new MouseEvent(type,{bubbles:true,button:0,clientX:x,clientY:y});
    Object.defineProperties(event,{pointerId:{value:1},isPrimary:{value:true}});
    fireEvent(button,event);
  };
  return {...callbacks,view,button,pointer,rerender:(next:VoiceInputState)=>view.rerender(<VoiceInputButton state={next} {...callbacks}/>)};
}
test('tap starts once; release does not finish; second tap toggles without synthesized-click duplicate',()=>{
  const v=setup();
  v.pointer('pointerdown');v.pointer('pointerup');
  fireEvent.click(v.button,{detail:1});
  expect(v.onStart).toHaveBeenCalledTimes(1);
  expect(v.onToggle).not.toHaveBeenCalled();
  expect(v.onFinish).not.toHaveBeenCalled();
  v.rerender('recording');
  v.pointer('pointerdown');v.pointer('pointerup');
  fireEvent.click(v.button,{detail:1});
  expect(v.onToggle).toHaveBeenCalledTimes(1);
});
test('a fresh tap stops recording after the first press lost its release event', () => {
  const v = setup();
  v.pointer('pointerdown');
  v.rerender('recording');

  // A fresh primary press arrives without up, cancel or capture loss for the first press.
  v.pointer('pointerdown');
  v.pointer('pointerup');
  fireEvent.click(v.button, { detail: 1 });
  expect(v.onStart).toHaveBeenCalledTimes(1);
  expect(v.onToggle).toHaveBeenCalledTimes(1);
  expect(v.onFinish).not.toHaveBeenCalled();
});

test('hold-release finishes once; slide into cancel zone cancels only on release',()=>{
  const now=vi.spyOn(performance,'now');
  try {
    const v=setup();
    now.mockReturnValue(0);
    v.pointer('pointerdown');
    v.rerender('recording');
    now.mockReturnValue(400);
    v.pointer('pointerup');
    expect(v.onFinish).toHaveBeenCalledTimes(1);
    // Sliding 80px up arms the zone (surface shows release-to-cancel) without cancelling yet.
    v.rerender('recording');
    v.pointer('pointerdown');
    v.pointer('pointermove',20);
    expect(v.onCancel).not.toHaveBeenCalled();
    expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(true);
    // Release inside the zone is what actually cancels.
    v.pointer('pointerup',20);
    expect(v.onCancel).toHaveBeenCalledTimes(1);
    expect(v.onFinish).toHaveBeenCalledTimes(1);
    expect(v.onToggle).not.toHaveBeenCalled();
    expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(false);
  } finally {now.mockRestore();}
});
test('slight movement never cancels and hold-release still finishes',()=>{
  const now=vi.spyOn(performance,'now');
  try {
    const v=setup();
    now.mockReturnValue(0);
    v.pointer('pointerdown');
    v.rerender('recording');
    now.mockReturnValue(400);
    v.pointer('pointermove',95);
    v.pointer('pointerup',95);
    expect(v.onCancel).not.toHaveBeenCalled();
    expect(v.onFinish).toHaveBeenCalledTimes(1);
    expect(v.onCancelZoneChange).not.toHaveBeenCalledWith(true);
  } finally {now.mockRestore();}
});
test('sliding back out of the cancel zone restores send-on-release (hysteresis band holds)',()=>{
  const v=setup('recording');
  v.pointer('pointerdown'); // press resets the zone first
  v.pointer('pointermove',30); // rise = 70 >= 56 -> enters cancel zone
  expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(true);
  v.pointer('pointermove',70); // rise = 30 < 36 -> exits cancel zone
  expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(false);
  // Between the 36px exit and 56px enter thresholds the zone keeps its previous state.
  v.pointer('pointermove',55); // rise = 45
  expect(v.onCancelZoneChange).toHaveBeenCalledTimes(3);
  v.pointer('pointerup',55);
  expect(v.onCancel).not.toHaveBeenCalled();
  expect(v.onToggle).toHaveBeenCalledTimes(1);
});
test('keyboard/assistive click toggles; system pointer steal keeps the recording',()=>{
  const v=setup('recording');
  fireEvent.click(v.button,{detail:0});
  expect(v.onToggle).toHaveBeenCalledTimes(1);
  v.pointer('pointerdown');
  v.pointer('pointercancel');
  expect(v.onCancel).not.toHaveBeenCalled();
  expect(v.onFinish).not.toHaveBeenCalled();
  expect(v.onToggle).toHaveBeenCalledTimes(1);
});
test('lostpointercapture while recording keeps the recording alive',()=>{
  const v=setup('recording');
  v.pointer('pointerdown');
  v.pointer('lostpointercapture');
  expect(v.onCancel).not.toHaveBeenCalled();
  expect(v.onToggle).not.toHaveBeenCalled();
});

test('exposes a standalone stable control with state semantics, modes, and non-spinning uncertain state', () => {
  const v=setup();
  expect(v.button.className).toContain('h-10 w-10');
  expect(v.button.getAttribute('data-voice-mode')).toBe('primary');
  v.rerender('connecting');
  expect(v.button.getAttribute('data-voice-mode')).toBe('dock');
  expect(v.button.getAttribute('data-voice-state')).toBe('connecting');
  expect(v.button.getAttribute('aria-busy')).toBe('true');
  expect(v.button.getAttribute('aria-pressed')).toBe('false');
  expect(v.button.getAttribute('aria-label')).toBe('voice.connecting');
  expect(v.button.querySelector('.voice-dock-arrow')).toBeNull();
  v.rerender('recording');
  expect(v.button.getAttribute('data-voice-state')).toBe('recording');
  expect(v.button.getAttribute('aria-pressed')).toBe('true');
  expect(v.button.querySelector('.voice-dock-arrow')).not.toBeNull();
  expect(v.button.querySelector('.voice-halo')).not.toBeNull();
  expect(v.button.querySelector('.voice-bars')).toBeNull();
  v.rerender('uncertain');
  expect(v.button.getAttribute('aria-pressed')).toBe('false');
  expect(v.button.getAttribute('aria-label')).toBe('voice.checkStatus');
  expect(v.button.querySelector('.animate-spin')).toBeNull();
});

test('disabled button stays mounted for layout stability and ignores pointer start', () => {
  const callbacks = { onStart: vi.fn(), onFinish: vi.fn(), onCancel: vi.fn(), onToggle: vi.fn(), onCancelZoneChange: vi.fn() };
  render(<VoiceInputButton state="idle" disabled {...callbacks} />);
  const button = screen.getByRole('button') as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  const event = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientY: 100 });
  Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
  fireEvent(button, event);
  expect(callbacks.onStart).not.toHaveBeenCalled();
});

test('lostpointercapture while connecting does not cancel an in-flight permission prompt', () => {
  const v = setup('idle');
  v.pointer('pointerdown');
  v.rerender('connecting');
  v.pointer('lostpointercapture');
  expect(v.onCancel).not.toHaveBeenCalled();
});

test('delays hold-to-send hint until crossing 300ms on initial start and cleans up on early release, cancel, lost capture, failure, or unmount', () => {
  vi.useFakeTimers();
  try {
    const setupHold = (initialState: VoiceInputState = 'idle', initialError: string | null = null) => {
      const callbacks = {
        onStart: vi.fn(),
        onFinish: vi.fn(),
        onCancel: vi.fn(),
        onToggle: vi.fn(),
        onCancelZoneChange: vi.fn(),
        onGestureHoldChange: vi.fn(),
      };
      const view = render(<VoiceInputButton state={initialState} error={initialError} {...callbacks} />);
      const button = view.getByRole('button');
      const fire = (type: string, y = 100) => {
        const event = new MouseEvent(type, { bubbles: true, button: 0, clientY: y });
        Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
        fireEvent(button, event);
      };
      return { ...callbacks, view, fire };
    };

    // 1. Crossing 300ms fires hold hint only at 300ms, then release finishes and clears hold.
    const hold = setupHold('idle');
    hold.fire('pointerdown');
    hold.view.rerender(<VoiceInputButton state="recording" onStart={hold.onStart} onFinish={hold.onFinish} onCancel={hold.onCancel} onToggle={hold.onToggle} onCancelZoneChange={hold.onCancelZoneChange} onGestureHoldChange={hold.onGestureHoldChange} />);
    vi.advanceTimersByTime(299);
    expect(hold.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    vi.advanceTimersByTime(1);
    expect(hold.onGestureHoldChange).toHaveBeenLastCalledWith(true);
    hold.fire('pointerup');
    expect(hold.onGestureHoldChange).toHaveBeenLastCalledWith(false);
    expect(hold.onFinish).toHaveBeenCalledTimes(1);
    hold.view.unmount();

    // 2. Early release (<300ms) never fires hold hint and keeps recording (tap mode).
    const early = setupHold('idle');
    early.fire('pointerdown');
    early.view.rerender(<VoiceInputButton state="recording" onStart={early.onStart} onFinish={early.onFinish} onCancel={early.onCancel} onToggle={early.onToggle} onCancelZoneChange={early.onCancelZoneChange} onGestureHoldChange={early.onGestureHoldChange} />);
    vi.advanceTimersByTime(150);
    early.fire('pointerup');
    vi.advanceTimersByTime(300);
    expect(early.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    expect(early.onFinish).not.toHaveBeenCalled();
    // Second tap while recording still finishes cleanly.
    early.fire('pointerdown');
    early.fire('pointerup');
    expect(early.onToggle).toHaveBeenCalledTimes(1);
    early.view.unmount();

    // 3. pointercancel clears pending hold timer.
    const cancelled = setupHold('idle');
    cancelled.fire('pointerdown');
    cancelled.view.rerender(<VoiceInputButton state="recording" onStart={cancelled.onStart} onFinish={cancelled.onFinish} onCancel={cancelled.onCancel} onToggle={cancelled.onToggle} onCancelZoneChange={cancelled.onCancelZoneChange} onGestureHoldChange={cancelled.onGestureHoldChange} />);
    vi.advanceTimersByTime(100);
    cancelled.fire('pointercancel');
    vi.advanceTimersByTime(300);
    expect(cancelled.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    cancelled.view.unmount();

    // 4. lostpointercapture clears pending hold timer.
    const lost = setupHold('idle');
    lost.fire('pointerdown');
    lost.view.rerender(<VoiceInputButton state="recording" onStart={lost.onStart} onFinish={lost.onFinish} onCancel={lost.onCancel} onToggle={lost.onToggle} onCancelZoneChange={lost.onCancelZoneChange} onGestureHoldChange={lost.onGestureHoldChange} />);
    vi.advanceTimersByTime(100);
    lost.fire('lostpointercapture');
    vi.advanceTimersByTime(300);
    expect(lost.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    lost.view.unmount();

    // 5. Failure (state returns to idle with error) clears pending hold timer.
    const failed = setupHold('idle');
    failed.fire('pointerdown');
    failed.view.rerender(<VoiceInputButton state="connecting" onStart={failed.onStart} onFinish={failed.onFinish} onCancel={failed.onCancel} onToggle={failed.onToggle} onCancelZoneChange={failed.onCancelZoneChange} onGestureHoldChange={failed.onGestureHoldChange} />);
    vi.advanceTimersByTime(100);
    failed.view.rerender(<VoiceInputButton state="idle" error="denied" onStart={failed.onStart} onFinish={failed.onFinish} onCancel={failed.onCancel} onToggle={failed.onToggle} onCancelZoneChange={failed.onCancelZoneChange} onGestureHoldChange={failed.onGestureHoldChange} />);
    vi.advanceTimersByTime(300);
    expect(failed.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    failed.view.unmount();

    // 6. Unmount clears pending hold timer.
    const unmounted = setupHold('idle');
    unmounted.fire('pointerdown');
    vi.advanceTimersByTime(100);
    unmounted.view.unmount();
    vi.advanceTimersByTime(300);
    expect(unmounted.onGestureHoldChange).not.toHaveBeenCalledWith(true);

    // 7. Mobile slow tap released during a 450ms `connecting` warm-up (getUserMedia + AudioWorklet) enters hands-free tap mode instead of firing mic_not_ready.
    const slowMobileTap = setupHold('idle');
    slowMobileTap.fire('pointerdown');
    slowMobileTap.view.rerender(<VoiceInputButton state="connecting" onStart={slowMobileTap.onStart} onFinish={slowMobileTap.onFinish} onCancel={slowMobileTap.onCancel} onToggle={slowMobileTap.onToggle} onCancelZoneChange={slowMobileTap.onCancelZoneChange} onGestureHoldChange={slowMobileTap.onGestureHoldChange} />);
    vi.advanceTimersByTime(450);
    expect(slowMobileTap.onGestureHoldChange).not.toHaveBeenCalledWith(true);
    slowMobileTap.fire('pointerup');
    expect(slowMobileTap.onFinish).not.toHaveBeenCalled();
    slowMobileTap.view.rerender(<VoiceInputButton state="recording" onStart={slowMobileTap.onStart} onFinish={slowMobileTap.onFinish} onCancel={slowMobileTap.onCancel} onToggle={slowMobileTap.onToggle} onCancelZoneChange={slowMobileTap.onCancelZoneChange} onGestureHoldChange={slowMobileTap.onGestureHoldChange} />);
    vi.advanceTimersByTime(400);
    expect(slowMobileTap.onFinish).not.toHaveBeenCalled();
    slowMobileTap.view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

test('measures 300ms hold-to-send from physical press start while keeping connecting warm-up releases safe', () => {
  const now = vi.spyOn(performance, 'now');
  try {
    // Case 1: Finger lifts at 450ms while iOS AudioContext/Worklet is still connecting -> keeps recording instead of firing mic_not_ready.
    const slowConnecting = setup('idle');
    now.mockReturnValue(0);
    slowConnecting.pointer('pointerdown');
    slowConnecting.rerender('connecting');
    now.mockReturnValue(450);
    slowConnecting.pointer('pointerup');
    expect(slowConnecting.onStart).toHaveBeenCalledTimes(1);
    expect(slowConnecting.onFinish).not.toHaveBeenCalled();
    slowConnecting.view.unmount();

    // Case 2: Connecting took 400ms, state reached recording, user spoke briefly and lifted at 550ms -> physical hold >=300ms sends on release!
    const holdAcrossWarmup = setup('idle');
    now.mockReturnValue(0);
    holdAcrossWarmup.pointer('pointerdown');
    holdAcrossWarmup.rerender('connecting');
    now.mockReturnValue(400);
    holdAcrossWarmup.rerender('recording');
    now.mockReturnValue(550);
    holdAcrossWarmup.pointer('pointerup');
    expect(holdAcrossWarmup.onFinish).toHaveBeenCalledTimes(1);
    holdAcrossWarmup.view.unmount();

    // Case 3: Crisp tap (<300ms physical press, even after entering recording at 120ms) stays in hands-free tap mode.
    const crispTap = setup('idle');
    now.mockReturnValue(0);
    crispTap.pointer('pointerdown');
    crispTap.rerender('connecting');
    now.mockReturnValue(120);
    crispTap.rerender('recording');
    now.mockReturnValue(220);
    crispTap.pointer('pointerup');
    expect(crispTap.onFinish).not.toHaveBeenCalled();
    crispTap.view.unmount();

    // Case 4: Connecting hung for >=1200ms while user held and released -> triggers finish so mic_not_ready is surfaced.
    const hungConnecting = setup('idle');
    now.mockReturnValue(0);
    hungConnecting.pointer('pointerdown');
    hungConnecting.rerender('connecting');
    now.mockReturnValue(1300);
    hungConnecting.pointer('pointerup');
    expect(hungConnecting.onFinish).toHaveBeenCalledTimes(1);
    hungConnecting.view.unmount();
  } finally {
    now.mockRestore();
  }
});

test('streams continuous 0..1 cancel progress across up, left, and diagonal slides and locks iOS touchmove scroll', () => {
  const now = vi.spyOn(performance, 'now');
  try {
    const onStart = vi.fn();
    const onFinish = vi.fn();
    const onCancel = vi.fn();
    const onToggle = vi.fn();
    const onCancelZoneChange = vi.fn();
    const onCancelProgressChange = vi.fn();
    const view = render(
      <VoiceInputButton
        state="recording"
        onStart={onStart}
        onFinish={onFinish}
        onCancel={onCancel}
        onToggle={onToggle}
        onCancelZoneChange={onCancelZoneChange}
        onCancelProgressChange={onCancelProgressChange}
      />,
    );
    const button = view.getByRole('button');
    expect(button.querySelector('.voice-halo-outer')).not.toBeNull();
    const fire = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      fireEvent(button, event);
    };

    // 1. Upward slide: 28px = 0.5 progress, 56px = 1.0 progress + cancel on release.
    fire('pointerdown', 200, 100);
    expect(button.getAttribute('data-voice-pressed')).toBe('true');
    fire('pointermove', 200, 72);
    expect(onCancelProgressChange).toHaveBeenLastCalledWith(0.5);
    fire('pointermove', 200, 44);
    expect(onCancelProgressChange).toHaveBeenLastCalledWith(1);
    expect(onCancelZoneChange).toHaveBeenLastCalledWith(true);
    fire('pointerup', 200, 44);
    expect(onCancelProgressChange).toHaveBeenLastCalledWith(0);
    expect(button.style.getPropertyValue('--cancel-progress')).toBe('0');
    expect(onCancel).toHaveBeenCalledTimes(1);

    // 2. Leftward slide toward `✕` and upper-left diagonal thumb arc both cancel cleanly.
    fire('pointerdown', 200, 100);
    fire('pointermove', 140, 100); // 60px left
    expect(onCancelZoneChange).toHaveBeenLastCalledWith(true);
    fire('pointerup', 140, 100);
    expect(onCancel).toHaveBeenCalledTimes(2);

    fire('pointerdown', 200, 100);
    fire('pointermove', 158, 58); // hypot(42, 42) ≈ 59.4px diagonal arc
    expect(onCancelZoneChange).toHaveBeenLastCalledWith(true);
    fire('pointerup', 158, 58);
    expect(onCancel).toHaveBeenCalledTimes(3);

    // 3. iOS touch lock: non-passive touchmove calls preventDefault(), survives lostpointercapture outside the 40px rect, and finishes once on touchend.
    view.rerender(
      <VoiceInputButton
        state="idle"
        onStart={onStart}
        onFinish={onFinish}
        onCancel={onCancel}
        onToggle={onToggle}
        onCancelZoneChange={onCancelZoneChange}
        onCancelProgressChange={onCancelProgressChange}
      />,
    );
    now.mockReturnValue(1000);
    fire('pointerdown', 320, 600);
    const touchStartEvent = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperties(touchStartEvent, {
      changedTouches: { value: [{ identifier: 7, clientX: 320, clientY: 600 }] },
      touches: { value: [{ identifier: 7, clientX: 320, clientY: 600 }] },
    });
    act(() => {
      button.dispatchEvent(touchStartEvent);
    });
    // Non-passive touchstart preventDefault() suppresses iOS WebKit's native long-press magnifier loupe & selection handles.
    expect(touchStartEvent.defaultPrevented).toBe(true);
    expect(onStart).toHaveBeenCalledTimes(1);
    view.rerender(
      <VoiceInputButton
        state="recording"
        onStart={onStart}
        onFinish={onFinish}
        onCancel={onCancel}
        onToggle={onToggle}
        onCancelZoneChange={onCancelZoneChange}
        onCancelProgressChange={onCancelProgressChange}
      />,
    );
    // Simulate iOS WebKit dropping pointer capture when the thumb drifts outside the 40px hitbox or <Mic> swaps to <ArrowUp>.
    fire('lostpointercapture', 305, 585);
    expect(button.getAttribute('data-voice-pressed')).toBe('true');

    const touchMoveEvent = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperties(touchMoveEvent, {
      changedTouches: { value: [{ identifier: 7, clientX: 305, clientY: 585 }] },
      touches: { value: [{ identifier: 7, clientX: 305, clientY: 585 }] },
    });
    act(() => {
      window.dispatchEvent(touchMoveEvent);
    });
    expect(touchMoveEvent.defaultPrevented).toBe(true);

    // Even when touchend fires on window/outside the moved button, it settles cleanly and never leaves pressed/holding stuck.
    now.mockReturnValue(1650);
    const touchEndEvent = new Event('touchend', { bubbles: true, cancelable: true });
    Object.defineProperties(touchEndEvent, {
      changedTouches: { value: [{ identifier: 7, clientX: 305, clientY: 585 }] },
      touches: { value: [] },
    });
    act(() => {
      window.dispatchEvent(touchEndEvent);
    });
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(button.getAttribute('data-voice-pressed')).toBeNull();
    expect(button.getAttribute('data-voice-holding')).toBeNull();
  } finally {
    now.mockRestore();
  }
});

test('keeps quick taps free of the large hold aura and blooms data-voice-holding only after sustained recording hold (>=340ms) or deliberate cancel drag (>=28px)', () => {
  vi.useFakeTimers();
  try {
    const callbacks = {
      onStart: vi.fn(),
      onFinish: vi.fn(),
      onCancel: vi.fn(),
      onToggle: vi.fn(),
      onCancelZoneChange: vi.fn(),
    };
    const view = render(<VoiceInputButton state="idle" {...callbacks} />);
    const button = view.getByRole('button');
    const fire = (type: string, x = 200, y = 100) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      fireEvent(button, event);
    };

    // 1. Tap (<340ms, even a slower 290ms thumb tap) never sets data-voice-holding.
    fire('pointerdown');
    expect(button.getAttribute('data-voice-pressed')).toBe('true');
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    act(() => {
      vi.advanceTimersByTime(290);
    });
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    fire('pointerup');
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(button.getAttribute('data-voice-pressed')).toBeNull();
    expect(button.getAttribute('data-voice-holding')).toBeNull();

    // 2. Sustained hold in `recording` crosses 340ms -> blooms data-voice-holding="true", then clears cleanly on release.
    view.rerender(<VoiceInputButton state="idle" {...callbacks} />);
    fire('pointerdown');
    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    act(() => {
      vi.advanceTimersByTime(339);
    });
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.getAttribute('data-voice-holding')).toBe('true');
    fire('pointerup');
    expect(button.getAttribute('data-voice-holding')).toBeNull();

    // 3. `connecting` stall past 340ms does NOT bloom prematurely; once `recording` begins while held past 340ms, it blooms.
    view.rerender(<VoiceInputButton state="idle" {...callbacks} />);
    fire('pointerdown');
    view.rerender(<VoiceInputButton state="connecting" {...callbacks} />);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    expect(button.getAttribute('data-voice-holding')).toBe('true');
    fire('pointerup');
    expect(button.getAttribute('data-voice-holding')).toBeNull();

    // 4. Tapping/holding `↑` while already recording (!startedIdle) past 340ms without dragging does NOT bloom.
    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    fire('pointerdown', 200, 100);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    // Minor thumb roll (<28px) does not wake the orb; deliberate slide (>=28px) wakes it immediately.
    fire('pointermove', 180, 100); // 20px left < 28px
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    fire('pointermove', 170, 100); // 30px left >= 28px
    expect(button.getAttribute('data-voice-holding')).toBe('true');
    fire('pointerup', 170, 100);
    expect(button.getAttribute('data-voice-holding')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('mobile pointercancel during active touch hold keeps hold HUD alive and still sends on touchend', () => {
  vi.useFakeTimers();
  const now = vi.spyOn(performance, 'now');
  try {
    const callbacks = {
      onStart: vi.fn(),
      onFinish: vi.fn(),
      onCancel: vi.fn(),
      onToggle: vi.fn(),
      onCancelZoneChange: vi.fn(),
      onGestureHoldChange: vi.fn(),
    };
    const view = render(<VoiceInputButton state="idle" {...callbacks} />);
    const button = view.getByRole('button');
    const firePointer = (type: string, x = 320, y = 600) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 3 }, isPrimary: { value: true } });
      fireEvent(button, event);
    };

    now.mockReturnValue(1000);
    firePointer('pointerdown', 320, 600);
    const touchStart = new Event('touchstart', { bubbles: true, cancelable: true });
    Object.defineProperties(touchStart, {
      changedTouches: { value: [{ identifier: 9, clientX: 320, clientY: 600 }] },
      touches: { value: [{ identifier: 9, clientX: 320, clientY: 600 }] },
    });
    act(() => {
      button.dispatchEvent(touchStart);
    });
    expect(callbacks.onStart).toHaveBeenCalledTimes(1);

    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    now.mockReturnValue(1400);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.getAttribute('data-voice-holding')).toBe('true');
    expect(button.querySelector('.voice-hold-hud')).not.toBeNull();

    // Mobile WebKit/Chrome fires pointercancel on dock layout shift or slight thumb drift while finger stays down.
    firePointer('pointercancel', 316, 594);
    expect(button.getAttribute('data-voice-pressed')).toBe('true');
    expect(button.getAttribute('data-voice-holding')).toBe('true');

    // Releasing the finger via native touchend must still finish and send once.
    now.mockReturnValue(1750);
    const touchEnd = new Event('touchend', { bubbles: true, cancelable: true });
    Object.defineProperties(touchEnd, {
      changedTouches: { value: [{ identifier: 9, clientX: 316, clientY: 594 }] },
      touches: { value: [] },
    });
    act(() => {
      window.dispatchEvent(touchEnd);
    });
    expect(callbacks.onFinish).toHaveBeenCalledTimes(1);
    expect(callbacks.onCancel).not.toHaveBeenCalled();
    expect(button.getAttribute('data-voice-holding')).toBeNull();
    expect(button.querySelector('.voice-hold-hud')).toBeNull();
  } finally {
    now.mockRestore();
    vi.useRealTimers();
  }
});

test('renders thumb-clear floating hold HUD above the button only during sustained hold and switches label in cancel zone', () => {
  vi.useFakeTimers();
  try {
    const callbacks = {
      onStart: vi.fn(),
      onFinish: vi.fn(),
      onCancel: vi.fn(),
      onToggle: vi.fn(),
      onCancelZoneChange: vi.fn(),
    };
    const view = render(<VoiceInputButton state="idle" {...callbacks} />);
    const button = view.getByRole('button');
    const fire = (type: string, x = 200, y = 100) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
      Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
      fireEvent(button, event);
    };

    // Quick tap never mounts the floating HUD.
    fire('pointerdown');
    view.rerender(<VoiceInputButton state="recording" {...callbacks} />);
    expect(button.querySelector('.voice-hold-hud')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(340);
    });

    // Sustained hold mounts the HUD with release-to-send cue and dual outer pulse rings.
    const hud = button.querySelector('.voice-hold-hud');
    expect(hud).not.toBeNull();
    expect(hud?.getAttribute('aria-hidden')).toBe('true');
    expect(hud?.textContent).toContain('voice.releaseToSend');
    expect(button.querySelector('.voice-halo-pulse')).not.toBeNull();

    // Sliding into cancel zone flips HUD into cancel cue.
    fire('pointermove', 200, 36);
    expect(button.querySelector('.voice-hold-hud')?.textContent).toContain('voice.releaseToCancel');
    expect(button.querySelector('.voice-hold-hud')?.getAttribute('data-cancel-zone')).toBe('true');

    // Releasing clears the HUD cleanly.
    fire('pointerup', 200, 36);
    expect(callbacks.onCancel).toHaveBeenCalledTimes(1);
    expect(button.querySelector('.voice-hold-hud')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('passes touchstart and pointerdown trigger sources to onStart for gesture diagnostics', () => {
  const touchStartCb = vi.fn();
  const touchView = render(
    <VoiceInputButton state="idle" onStart={touchStartCb} onFinish={vi.fn()} onCancel={vi.fn()} onToggle={vi.fn()} />,
  );
  const touchButton = touchView.getByRole('button');
  const touchEvent = new Event('touchstart', { bubbles: true, cancelable: true });
  Object.defineProperty(touchEvent, 'changedTouches', { value: [{ identifier: 1, clientX: 20, clientY: 20 }] });
  act(() => {
    touchButton.dispatchEvent(touchEvent);
  });
  expect(touchStartCb).toHaveBeenCalledWith('touchstart');
  touchView.unmount();

  const pointerStartCb = vi.fn();
  const pointerView = render(
    <VoiceInputButton state="idle" onStart={pointerStartCb} onFinish={vi.fn()} onCancel={vi.fn()} onToggle={vi.fn()} />,
  );
  const pointerButton = pointerView.getByRole('button');
  const pointerEvent = new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 20, clientY: 20 });
  Object.defineProperties(pointerEvent, { pointerId: { value: 2 }, isPrimary: { value: true } });
  fireEvent(pointerButton, pointerEvent);
  expect(pointerStartCb).toHaveBeenCalledWith('pointerdown');
  pointerView.unmount();
});

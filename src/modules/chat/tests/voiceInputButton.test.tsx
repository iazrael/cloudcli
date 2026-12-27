import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import type { VoiceInputState } from '@/shared/types';

vi.mock('react-i18next',()=>({useTranslation:()=>({t:(key:string)=>key})}));


function setup(state:VoiceInputState='idle'){
  const callbacks={onStart:vi.fn(),onFinish:vi.fn(),onCancel:vi.fn(),onToggle:vi.fn(),onCancelZoneChange:vi.fn()};
  const view=render(<VoiceInputButton state={state} {...callbacks}/>);
  const button=screen.getByRole('button');
  const pointer=(type:string,y=100)=>{
    const event=new MouseEvent(type,{bubbles:true,button:0,clientY:y});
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
  v.pointer('pointermove',20);
  expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(true);
  v.pointer('pointermove',60);
  expect(v.onCancelZoneChange).toHaveBeenLastCalledWith(false);
  // Between the 48px exit and 72px enter thresholds the zone keeps its previous state.
  v.pointer('pointermove',40);
  expect(v.onCancelZoneChange).toHaveBeenCalledTimes(3);
  v.pointer('pointerup',40);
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
  expect(v.button.getAttribute('aria-busy')).toBe('true');
  v.rerender('recording');
  expect(v.button.getAttribute('data-voice-state')).toBe('recording');
  expect(v.button.getAttribute('aria-pressed')).toBe('true');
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

test('slow mobile tap during connecting warm-up enters hands-free tap mode instead of aborting with mic_not_ready', () => {
  const now = vi.spyOn(performance, 'now');
  try {
    // Case 1: Finger stays down 450ms while iOS AudioContext/Worklet is still connecting, then releases -> keeps recording!
    const slowConnecting = setup('idle');
    now.mockReturnValue(0);
    slowConnecting.pointer('pointerdown');
    slowConnecting.rerender('connecting');
    now.mockReturnValue(450);
    slowConnecting.pointer('pointerup');
    expect(slowConnecting.onStart).toHaveBeenCalledTimes(1);
    expect(slowConnecting.onFinish).not.toHaveBeenCalled();
    slowConnecting.view.unmount();

    // Case 2: Connecting took 400ms, button turned red (recording), user lifted 150ms later -> <300ms in recording, keeps recording!
    const slowTransition = setup('idle');
    now.mockReturnValue(0);
    slowTransition.pointer('pointerdown');
    slowTransition.rerender('connecting');
    now.mockReturnValue(400);
    slowTransition.rerender('recording');
    now.mockReturnValue(550);
    slowTransition.pointer('pointerup');
    expect(slowTransition.onFinish).not.toHaveBeenCalled();
    slowTransition.view.unmount();

    // Case 3: Connecting hung for >=1200ms while user held and released -> triggers finish so mic_not_ready is surfaced.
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

test('streams continuous 0..1 cancel progress on upward slide and resets on release', () => {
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
  const fire = (type: string, y: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientY: y });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    fireEvent(button, event);
  };
  fire('pointerdown', 100);
  fire('pointermove', 64);
  expect(onCancelProgressChange).toHaveBeenLastCalledWith(0.5);
  fire('pointermove', 28);
  expect(onCancelProgressChange).toHaveBeenLastCalledWith(1);
  expect(onCancelZoneChange).toHaveBeenLastCalledWith(true);
  fire('pointerup', 28);
  expect(onCancelProgressChange).toHaveBeenLastCalledWith(0);
  expect(onCancel).toHaveBeenCalledTimes(1);
});

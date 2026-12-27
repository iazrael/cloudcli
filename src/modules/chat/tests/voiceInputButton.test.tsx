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

test('exposes a standalone stable control with state semantics, including non-spinning uncertain state', () => {
  const v=setup();
  expect(v.button.className).toContain('h-10 w-10');
  v.rerender('connecting');
  expect(v.button.getAttribute('aria-busy')).toBe('true');
  v.rerender('recording');
  expect(v.button.getAttribute('data-voice-state')).toBe('recording');
  expect(v.button.getAttribute('aria-pressed')).toBe('true');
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

test('reports hold state via onGestureHoldChange without changing tap/hold/cancel semantics', () => {
  const onGestureHoldChange = vi.fn();
  const callbacks = {
    onStart: vi.fn(),
    onFinish: vi.fn(),
    onCancel: vi.fn(),
    onToggle: vi.fn(),
    onCancelZoneChange: vi.fn(),
    onGestureHoldChange,
  };
  render(<VoiceInputButton state="idle" {...callbacks} />);
  const button = screen.getByRole('button');
  const fire = (type: string) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientY: 100 });
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } });
    fireEvent(button, event);
  };
  fire('pointerdown');
  expect(onGestureHoldChange).toHaveBeenLastCalledWith(true);
  fire('pointerup');
  expect(onGestureHoldChange).toHaveBeenLastCalledWith(false);
});

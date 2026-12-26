import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import VoiceInputButton from '@/modules/chat/composer/VoiceInputButton';
import type { VoiceInputState } from '@/shared/types';

vi.mock('react-i18next',()=>({useTranslation:()=>({t:(key:string)=>key})}));


function setup(state:VoiceInputState='idle'){
  const callbacks={onStart:vi.fn(),onFinish:vi.fn(),onCancel:vi.fn(),onToggle:vi.fn()};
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
test('hold-release finishes once; upward slide cancels without finish',()=>{
  const now=vi.spyOn(performance,'now');
  try {
    const v=setup();
    now.mockReturnValue(0);
    v.pointer('pointerdown');
    v.rerender('recording');
    now.mockReturnValue(400);
    v.pointer('pointerup');
    expect(v.onFinish).toHaveBeenCalledTimes(1);
    v.rerender('idle');
    v.pointer('pointerdown');
    v.pointer('pointermove',20);
    now.mockReturnValue(800);
    v.pointer('pointerup',20);
    expect(v.onCancel).toHaveBeenCalledTimes(1);
    expect(v.onFinish).toHaveBeenCalledTimes(1);
  } finally {now.mockRestore();}
});
test('keyboard/assistive click is a toggle and pointercancel cancels',()=>{
  const v=setup();
  fireEvent.click(v.button,{detail:0});
  expect(v.onToggle).toHaveBeenCalledTimes(1);
  v.pointer('pointerdown');
  v.pointer('pointercancel');
  expect(v.onCancel).toHaveBeenCalledTimes(1);
  expect(v.onFinish).not.toHaveBeenCalled();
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
  const callbacks = { onStart: vi.fn(), onFinish: vi.fn(), onCancel: vi.fn(), onToggle: vi.fn() };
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

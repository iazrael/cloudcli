import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { initI18n } from '@/modules/i18n';
import LocalAsrSettingsCard from '@/modules/settings/tabs/LocalAsrSettingsCard';
import type { AsrModelStatus } from '@/shared/types';

await initI18n();

let state: AsrModelStatus;
let writes: string[];
let requested: Array<string | undefined>;
let rejectAction: string | false = false;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status});

beforeEach(() => {
  writes = [];
  requested = [];
  rejectAction = false;
  vi.stubGlobal('isSecureContext', true);
  state = { status: 'disabled', bytes: 0, totalBytes: 100 * 1048576, language:'zh-en',
    modelId:'test-model', license:'Apache-2.0', source:'https://example.com/model', revision:'abc123', importDirectory:'/test/import' };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/voice/asr/model' && (!options?.method || options.method === 'GET')) return json(state);
    if (url.startsWith('/api/voice/asr/model/') && options?.method === 'POST') {
      const action = url.split('/').at(-1)!;
      writes.push(action);
      requested.push(JSON.parse(String(options.body ?? '{}')).modelId);
      if (rejectAction) return json({error:rejectAction},403);
      if (action === 'enable-punctuation') {
        state = { ...state, punctuation: { enabled: true, status: 'ready', bytes: 75519198, downloadBytes: 64717756, totalBytes: 75519198 } };
      } else if (action === 'disable-punctuation') {
        state = { ...state, punctuation: { enabled: false, status: 'disabled', bytes: 0, downloadBytes: 64717756, totalBytes: 75519198 } };
      } else {
        state = {...state, status: action === 'enable' || action === 'retry' || action === 'import' ? 'downloading' : 'disabled'};
      }
      return json(state);
    }
    return json({},404);
  }));
});
afterEach(() => vi.unstubAllGlobals());

test('uses master switch to expand without auto-downloading uncached models; cached models enable directly', async () => {
  const { unmount } = render(<LocalAsrSettingsCard />);
  const toggle = await screen.findByRole('switch', { name: 'Voice input' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Enable and download' })).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  expect(writes).toEqual([]);
  const enable = await screen.findByRole('button', { name: 'Enable and download' });
  expect(screen.getByText('100.0')).toBeTruthy();
  expect(screen.getByText('Existing cached models are reused.')).toBeTruthy();
  fireEvent.click(enable);
  await screen.findByRole('progressbar');
  expect(writes).toEqual(['enable']);
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel download' }));
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
  expect(writes).toEqual(['enable', 'cancel']);
  unmount();

  // Already-cached model turns straight on without expanding a download prompt.
  state = { ...state, status: 'disabled', cached: true };
  render(<LocalAsrSettingsCard />);
  const cachedToggle = await screen.findByRole('switch', { name: 'Voice input' });
  await waitFor(() => expect((cachedToggle as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(cachedToggle);
  await waitFor(() => expect(writes).toEqual(['enable', 'cancel', 'enable']));
});

test('progress uses bytes and omits numeric value for unknown total',async()=>{
  state={...state,status:'downloading',bytes:42*1048576};
  const {unmount}=render(<LocalAsrSettingsCard/>);
  expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('42');
  expect(screen.getByText('42.0 / 100.0 MiB')).toBeTruthy();
  unmount();
  state={...state,totalBytes:0};
  render(<LocalAsrSettingsCard/>);
  expect((await screen.findByRole('progressbar')).hasAttribute('aria-valuenow')).toBe(false);
  expect(screen.getByText('42.0 / — MiB')).toBeTruthy();
});

test('warming is not downloading; ready shows Ready without extra hint and disables via switch; unsupported disables switch', async()=>{
  state={...state,status:'warming'};
  const view=render(<LocalAsrSettingsCard/>);
  expect(await screen.findByRole('button',{name:'Cancel warmup'})).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  view.unmount();
  state={...state,status:'ready'};
  const ready=render(<LocalAsrSettingsCard/>);
  expect(await screen.findByText('Ready')).toBeTruthy();
  expect(screen.queryByText('Ready to speak')).toBeNull();
  expect(screen.queryByRole('button',{name:'Disable voice input'})).toBeNull();
  const toggle=screen.getByRole('switch',{name:'Voice input'});
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  await waitFor(()=>expect(writes).toEqual(['disable']));
  await waitFor(()=>expect(toggle.getAttribute('aria-checked')).toBe('false'));
  ready.unmount();
  state={...state,status:'unsupported',error:'unsupported-platform'};
  render(<LocalAsrSettingsCard/>);
  expect(await screen.findByText('This model currently supports Apple Silicon Mac hosts only.')).toBeTruthy();
  expect((screen.getByRole('switch',{name:'Voice input'}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByRole('button',{name:'Enable and download'})).toBeNull();
});

test('details include source, path and explicit remove confirmation; import and owner errors surface', async()=>{
  state={...state,status:'error',error:'disk-space'};
  const {container}=render(<LocalAsrSettingsCard/>);
  await screen.findByRole('button',{name:'Retry'});
  const details=container.querySelector('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText('Model and more actions'));
  expect(details.open).toBe(true);
  expect(screen.getByText('test-model')).toBeTruthy();
  expect(screen.getByText(/\/test\/import/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button',{name:'Delete model'}));
  const dialog=await screen.findByRole('dialog',{name:'Delete the local model?'});
  expect(dialog.parentElement?.classList.contains('z-[10000]')).toBe(true);
  expect(dialog.hasAttribute('data-escape-layer')).toBe(true);
  expect(writes).toEqual([]);
  fireEvent.keyDown(document,{key:'Escape'});
  await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Delete the local model?'})).toBeNull());
  expect(writes).toEqual([]);
  fireEvent.click(screen.getByRole('button',{name:'Delete model'}));
  await screen.findByRole('dialog',{name:'Delete the local model?'});

  fireEvent.click(screen.getAllByRole('button',{name:'Delete model'}).at(-1)!);
  await waitFor(()=>expect(writes).toEqual(['remove']));
  const toggle=await screen.findByRole('switch',{name:'Voice input'});
  await waitFor(()=>expect(toggle.getAttribute('aria-checked')).toBe('false'));
  fireEvent.click(toggle);
  await screen.findByRole('button',{name:'Enable and download'});
  fireEvent.click(screen.getByText('Model and more actions'));
  rejectAction='owner-required';
  fireEvent.click(screen.getByRole('button',{name:'Import on host'}));
  expect(await screen.findByText('Only the host owner can manage the model.')).toBeTruthy();
  rejectAction='origin-required';
  fireEvent.click(screen.getByRole('button',{name:'Import on host'}));
  expect(await screen.findByText('Open CloudCLI over HTTPS or localhost to manage the model.')).toBeTruthy();
  expect(writes).toEqual(['remove','import','import']);
});


test('custom dropdown panel previews models with icon cues while header keeps live model name', async () => {
  const original = { modelId: 'test-model', label:'Zipformer', revision:'abc123', source:'https://example.com/model', totalBytes:100*1048576, downloadBytes:100*1048576, importDirectory:'/test/import', cached: true };
  const uncached = { ...original, modelId:'x-asr-480', label:'X-ASR 480ms', totalBytes:120*1048576, downloadBytes:80*1048576, cached: false };
  const cachedNext = { ...original, modelId:'x-asr-160', label:'X-ASR 160ms', totalBytes:120*1048576, downloadBytes:90*1048576, cached: true };
  const trilingual = { ...original, modelId: 'para-tri', label: 'Paraformer INT8 (ZH/YUE/EN)', language: 'zh-yue-en' as const };
  state = {...state, ...original, status:'ready', catalog:[original, uncached, cachedNext, trilingual]};
  const onDocKeyDown = vi.fn();
  document.addEventListener('keydown', onDocKeyDown);
  try {
    render(<LocalAsrSettingsCard/>);
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain('Zipformer');
    expect(screen.queryByText(/Installed/)).toBeNull();
    expect(screen.queryByText('Chinese & English')).toBeNull();

    const trigger = screen.getByRole('button', { name: /Model/ });
    expect(trigger.getAttribute('aria-haspopup')).toBe('listbox');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.querySelector('svg.lucide-check')).toBeTruthy();

    // Open the custom dropdown panel and verify Escape dismisses it without bubbling to modal handlers.
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const listbox = screen.getByRole('listbox');
    const uncachedOption = screen.getByRole('option', { name: /X-ASR 480ms/ });
    const cachedOption = screen.getByRole('option', { name: /X-ASR 160ms/ });
    const liveOption = screen.getByRole('option', { name: /Zipformer/ });
    expect(liveOption.querySelector('svg.lucide-check')).toBeTruthy();
    expect(uncachedOption.querySelector('svg.lucide-download')).toBeTruthy();
    expect(cachedOption.querySelector('svg.lucide-download')).toBeNull();
    expect(cachedOption.querySelector('svg.lucide-check')).toBeNull();

    fireEvent.keyDown(listbox, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onDocKeyDown).not.toHaveBeenCalled();

    // Reopen and pick an uncached option: inert until confirmed, header still shows live model.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /X-ASR 480ms/ }));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(writes).toEqual([]);
    expect(screen.getByRole('status').textContent).toContain('Zipformer');
    expect(trigger.querySelector('svg.lucide-download')).toBeTruthy();
    expect(screen.getByRole('button',{name:'Download and switch'})).toBeTruthy();

    // Outside click dismisses an open dropdown without switching.
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();

    // Pick a cached option and confirm explicit switch.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /X-ASR 160ms/ }));
    expect(writes).toEqual([]);
    const switchButton = screen.getByRole('button',{name:'Switch model'});
    expect(switchButton.querySelector('svg.lucide-arrow-left-right')).toBeTruthy();
    fireEvent.click(switchButton);
    await waitFor(() => expect(requested).toEqual(['x-asr-160']));
    expect(writes).toEqual(['enable']);
  } finally {
    document.removeEventListener('keydown', onDocKeyDown);
  }
});

test('pending archive keeps current live model in header and orders model, progress, cancel, then punctuation', async () => {
  const pending = {modelId:'x-asr', label:'X-ASR 160ms', revision:'new', source:'https://example.com/asset', totalBytes:120*1048576, downloadBytes:80*1048576, importDirectory:'/test/new'};
  state = {
    ...state,
    label:'Paraformer INT8 (ZH/EN)',
    status:'downloading',
    bytes:40*1048576,
    transferBytes:pending.downloadBytes,
    pendingModel:pending,
    catalog:[pending],
    punctuation:{ enabled:false, status:'disabled', bytes:0, downloadBytes:64717756, totalBytes:75519198 },
  };
  render(<LocalAsrSettingsCard/>);
  const progress = await screen.findByRole('progressbar');
  expect(progress.getAttribute('aria-valuenow')).toBe('50');
  expect(screen.getByText('40.0 / 80.0 MiB')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('Paraformer INT8 (ZH/EN)');
  expect(screen.queryByText(/Current:/)).toBeNull();
  const trigger = screen.getByRole('button', { name: /Model/ });
  expect((trigger as HTMLButtonElement).disabled).toBe(true);
  const cancel = screen.getByRole('button', { name: 'Cancel download' });
  const punct = screen.getByRole('switch', { name: 'Auto punctuation' });
  expect(trigger.compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(progress.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(cancel.compareDocumentPosition(punct) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test('insecure non-HTTPS origin shows a concise HTTPS-required notice without controls', () => {
  vi.stubGlobal('isSecureContext', false);
  render(<LocalAsrSettingsCard />);
  expect(screen.getByText('Voice input requires HTTPS.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Enable and download' })).toBeNull();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('auto punctuation switch triggers enable-punctuation and disable-punctuation actions', async () => {
  state = {
    ...state,
    status: 'ready',
    punctuation: { enabled: false, status: 'disabled', bytes: 0, downloadBytes: 64717756, totalBytes: 75519198 },
  };
  render(<LocalAsrSettingsCard />);
  const toggle = await screen.findByRole('switch', { name: 'Auto punctuation' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  fireEvent.click(toggle);
  await waitFor(() => expect(writes).toEqual(['enable-punctuation', 'disable-punctuation']));
});

test('applying POST action response updates to downloading immediately without an extra GET', async () => {
  const getCalls: number[] = [];
  const original = { modelId: 'para', label: 'Paraformer INT8 (ZH/EN)', revision: 'r1', source: 'https://example.com/a', totalBytes: 100 * 1048576, downloadBytes: 100 * 1048576, importDirectory: '/test/a', cached: true };
  const uncached = { ...original, modelId: 'zip', label: 'Zipformer', cached: false };
  state = { ...state, ...original, status: 'ready', catalog: [original, uncached] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/api/voice/asr/model' && (!options?.method || options.method === 'GET')) {
      getCalls.push(1);
      return json(state);
    }
    if (url === '/api/voice/asr/model/enable' && options?.method === 'POST') {
      state = { ...state, status: 'downloading', bytes: 0, pendingModel: uncached };
      return json(state);
    }
    return json({}, 404);
  }));

  render(<LocalAsrSettingsCard />);
  const trigger = await screen.findByRole('button', { name: /Model/ });
  const initialGets = getCalls.length;
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('option', { name: /Zipformer/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Download and switch' }));

  await screen.findByRole('progressbar');
  expect(getCalls.length).toBe(initialGets);
  expect(screen.getByRole('status').textContent).toContain('Paraformer INT8 (ZH/EN)');
});

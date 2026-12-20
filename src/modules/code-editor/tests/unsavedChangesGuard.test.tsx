import assert from 'node:assert/strict';

import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { test, vi } from 'vitest';

import type { CodeEditorFile, Project } from '@/shared/types';

/**
 * Regression guard for #870: the editor closed on Escape, the header X, or a
 * click on another file and silently threw away whatever had been typed. A
 * dirty buffer now asks first — in the shared ConfirmDialog, not
 * `window.confirm` — and a clean one, including right after a save, still
 * closes without a word.
 */

const readFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
const saveFile = vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
const readExternalFile = vi.fn(async () => ({ ok: true, json: async () => ({ content: 'external readme' }) }));

vi.mock('@/shared/api', () => ({
  api: { readFile, saveFile },
  readApiJson: async (response: { json: () => Promise<unknown> }) => response.json(),
  readExternalFile,
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false, toggleDarkMode: () => undefined }),
}));

// A textarea is enough of CodeMirror here: the guard only cares that typing
// reaches `onChange`.
vi.mock('@uiw/react-codemirror', () => {
  function CodeMirrorStub({ value, onChange }: { value: string; onChange?: (value: string) => void }) {
    return (
      <textarea
        data-testid="editor"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
    );
  }

  return { default: CodeMirrorStub };
});

const { default: CodeEditor } = await import('@/modules/code-editor/CodeEditor');
const { useEditorSidebar } = await import('@/modules/code-editor/hooks/useEditorSidebar');

const file: CodeEditorFile = { name: 'a.txt', path: '/repo/a.txt', projectId: 'p1' };
const otherFile: CodeEditorFile = { name: 'b.txt', path: '/repo/b.txt', projectId: 'p1' };

const renderEditor = async (onUnsavedChangesChange?: (dirty: boolean) => void) => {
  const onClose = vi.fn();
  render(<CodeEditor file={file} onClose={onClose} onUnsavedChangesChange={onUnsavedChangesChange} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  return { onClose, editor };
};

const typeInto = (editor: HTMLTextAreaElement, value: string) => {
  fireEvent.change(editor, { target: { value } });
};

const pressEscape = () => {
  fireEvent.keyDown(document, { key: 'Escape' });
};

// Compared as a boolean rather than against the element: a failed
// `assert.equal(<jsdom node>, null)` inspects the whole node tree and takes the
// test runner down with it.
const isDirtyDotShown = () => screen.queryByLabelText('Unsaved changes') !== null;

/** Whether the shared confirm dialog is on screen, i.e. the guard is asking. */
const isAsking = () => screen.queryByRole('dialog') !== null;

// Button names are the English labels wherever i18n is initialised and the
  // raw keys where it is not (this suite has no i18next instance); both match.
const answerDialog = async (buttonName: 'Cancel' | 'Confirm') => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(buttonName, 'i') }));
};

test('Escape with unsaved edits asks first and stays open when declined', async () => {
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  pressEscape();

  assert.equal(isAsking(), true);
  fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
  assert.equal(onClose.mock.calls.length, 0);
  // The edit is still there to be saved.
  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'hello edited');
});

test('Escape with unsaved edits closes once the user accepts', async () => {
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  pressEscape();
  assert.equal(isAsking(), true);
  await answerDialog('Confirm');

  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

test('Escape with a clean buffer closes without asking', async () => {
  const { onClose } = await renderEditor();

  pressEscape();

  assert.equal(isAsking(), false);
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

test('an Escape already handled elsewhere in the page is left alone', async () => {
  // Stands in for the chat aborting a run or a composer menu closing: they also
  // listen on the document and call preventDefault(). Registered before the
  // editor mounts and in the capture phase so it runs first, as they do.
  const handledElsewhere = (event: KeyboardEvent) => event.preventDefault();
  document.addEventListener('keydown', handledElsewhere, true);

  try {
    const { onClose, editor } = await renderEditor();
    typeInto(editor, 'hello edited');

    fireEvent.keyDown(document.body, { key: 'Escape' });

    assert.equal(isAsking(), false);
    assert.equal(onClose.mock.calls.length, 0);

    // The next Escape nobody else claims still reaches the editor.
    document.removeEventListener('keydown', handledElsewhere, true);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    assert.equal(isAsking(), true);
    await answerDialog('Cancel');
  } finally {
    document.removeEventListener('keydown', handledElsewhere, true);
  }
});

const openLayer = (attributes: Record<string, string>) => {
  const layer = document.createElement('div');
  Object.entries(attributes).forEach(([name, value]) => layer.setAttribute(name, value));
  document.body.appendChild(layer);
  return layer;
};

test('Escape that closes Settings over a dirty editor does not ask to discard it', async () => {
  const { onClose, editor } = await renderEditor();
  typeInto(editor, 'hello edited');

  // Shaped like Settings: a modal dialog closing on a window-level Escape that
  // it does not consume, opened from the editor's own gear so focus stays there.
  const settings = openLayer({ role: 'dialog', 'aria-modal': 'true' });
  const closeSettings = vi.fn(() => settings.remove());
  const closeSettingsOnEscape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') closeSettings();
  };
  window.addEventListener('keydown', closeSettingsOnEscape);
  try {
    fireEvent.keyDown(editor, { key: 'Escape' });
  } finally {
    window.removeEventListener('keydown', closeSettingsOnEscape);
    settings.remove();
  }

  assert.equal(closeSettings.mock.calls.length, 1);
  assert.equal(isAsking(), false);
  assert.equal(onClose.mock.calls.length, 0);

  // With Settings gone the next Escape is the editor's again.
  pressEscape();
  assert.equal(isAsking(), true);
  await answerDialog('Cancel');
});

test('Escape is left to an open menu or marked escape layer', async () => {
  const { onClose, editor } = await renderEditor();
  typeInto(editor, 'hello edited');

  // The file tree's context menu and the shared ActionMenu close on Escape
  // without consuming it.
  const layers: Record<string, string>[] = [{ role: 'menu' }, { 'data-escape-layer': '' }];
  for (const attributes of layers) {
    const layer = openLayer(attributes);
    fireEvent.keyDown(layer, { key: 'Escape' });
    layer.remove();
  }

  assert.equal(isAsking(), false);
  assert.equal(onClose.mock.calls.length, 0);
});

test('a CRLF file is not dirty just because CodeMirror reports LF', async () => {
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'first\r\nsecond' }) }));

  const onClose = vi.fn();
  render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  // Like CodeMirror, a textarea reports the document with LF line endings.
  await waitFor(() => assert.equal(editor.value, 'first\nsecond'));
  assert.equal(isDirtyDotShown(), false);

  typeInto(editor, 'first\nsecond edited');
  assert.equal(isDirtyDotShown(), true);

  // Undone by hand: the buffer matches the file again, CRLF or not.
  typeInto(editor, 'first\nsecond');

  assert.equal(isDirtyDotShown(), false);
  pressEscape();
  assert.equal(isAsking(), false);
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

test('a save still in flight when another file opens leaves that file clean', async () => {
  let releaseSave: (() => void) | null = null;
  saveFile.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { releaseSave = resolve; });
    return { ok: true, json: async () => ({ success: true }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));

  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));

  // The user accepts the switch while the write is still on the wire.
  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file'));

  await act(async () => {
    releaseSave?.();
  });
  // Back to the plain save title: neither the old file's baseline nor its
  // "saved" tick was allowed to land on the file that is open now.
  await waitFor(() => assert.ok(screen.getByTitle('actions.save')));

  assert.equal(isDirtyDotShown(), false);
  pressEscape();
  assert.equal(isAsking(), false);
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

// A macrotask boundary lets a released request's whole promise chain settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a slow read of the previous file never replaces the one open now', async () => {
  let releaseFirstRead: (() => void) | null = null;
  readFile.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { releaseFirstRead = resolve; });
    return { ok: true, json: async () => ({ content: 'hello' }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'other file'));
  typeInto(editor, 'other file edited');

  await act(async () => {
    releaseFirstRead?.();
    await settle();
  });

  assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file edited');
  assert.equal(isDirtyDotShown(), true);
  pressEscape();
  assert.equal(isAsking(), true);
  assert.equal(onClose.mock.calls.length, 0);
  await answerDialog('Cancel');
});

test('a failed save of the previous file is not reported on the one open now', async () => {
  let failSave: ((error: Error) => void) | null = null;
  saveFile.mockImplementationOnce(async () => {
    await new Promise<void>((_resolve, reject) => { failSave = reject; });
    return { ok: true, json: async () => ({ success: true }) };
  });
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'hello' }) }));
  readFile.mockImplementationOnce(async () => ({ ok: true, json: async () => ({ content: 'other file' }) }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const onClose = vi.fn();
  const { rerender } = render(<CodeEditor file={file} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));
  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));

  rerender(<CodeEditor file={otherFile} onClose={onClose} />);
  await waitFor(() => assert.equal(screen.getByTestId<HTMLTextAreaElement>('editor').value, 'other file'));
  await act(async () => {
    failSave?.(new Error('disk full'));
    await settle();
  });

  assert.equal(screen.queryByText('disk full') !== null, false);
  // The open file can be saved straight away rather than waiting on the old write.
  assert.equal(screen.getByTitle('actions.save').hasAttribute('disabled'), false);
});

test('the header close button is guarded the same way', async () => {
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  // No i18n instance is initialised here, so labels without a default render as their key.
  fireEvent.click(screen.getByTitle('actions.close'));

  assert.equal(isAsking(), true);
  assert.equal(onClose.mock.calls.length, 0);
  await answerDialog('Cancel');
});

test('a successful save clears the dirty state', async () => {
  const { onClose, editor } = await renderEditor();

  typeInto(editor, 'hello edited');
  fireEvent.keyDown(document, { key: 's', ctrlKey: true });
  await waitFor(() => assert.equal(saveFile.mock.calls.length, 1));
  // The dot in the header goes away once the write has landed.
  await waitFor(() => assert.equal(isDirtyDotShown(), false));

  pressEscape();

  assert.equal(isAsking(), false);
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

test('the header shows a dirty indicator only while there are unsaved edits', async () => {
  const { editor } = await renderEditor();
  assert.equal(isDirtyDotShown(), false);

  typeInto(editor, 'hello edited');
  assert.equal(isDirtyDotShown(), true);

  // Undoing the edit by hand makes the buffer match the disk again.
  typeInto(editor, 'hello');
  assert.equal(isDirtyDotShown(), false);
});

test('leaving the page is only intercepted while there are unsaved edits', async () => {
  const { editor } = await renderEditor();

  const askClean = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(askClean);
  assert.equal(askClean.defaultPrevented, false);

  typeInto(editor, 'hello edited');
  const askDirty = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(askDirty);
  assert.equal(askDirty.defaultPrevented, true);
});

test('dirtiness is reported upward and reset when the editor unmounts', async () => {
  const onUnsavedChangesChange = vi.fn();
  const onClose = vi.fn();
  const { unmount } = render(
    <CodeEditor file={file} onClose={onClose} onUnsavedChangesChange={onUnsavedChangesChange} />,
  );
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'hello'));

  typeInto(editor, 'hello edited');
  assert.equal(onUnsavedChangesChange.mock.calls.at(-1)?.[0], true);

  unmount();
  assert.equal(onUnsavedChangesChange.mock.calls.at(-1)?.[0], false);
});

const project: Project = { projectId: 'p1', displayName: 'repo', fullPath: '/repo', path: '/repo' };

// Hosts the sidebar hook so its confirm dialog renders into the tree while the
// test drives `handleFileOpen` through the captured hook result.
function renderSidebarHost(initialProject: Project) {
  const ref: { current: ReturnType<typeof useEditorSidebar> | null } = { current: null };
  function Host({ selectedProject }: { selectedProject: Project }) {
    const sidebar = useEditorSidebar({ selectedProject, isMobile: false });
    // Mirrored in an effect, not during render: the lint's immutability rule
    // (rightly) forbids writing outer refs while rendering.
    useEffect(() => { ref.current = sidebar; });
    return <>{sidebar.dialog}</>;
  }
  const view = render(<Host selectedProject={initialProject} />);
  return {
    sidebar: () => ref.current!,
    rerenderProject: (selectedProject: Project) => view.rerender(<Host selectedProject={selectedProject} />),
    unmount: view.unmount,
  };
}

test('switching to another file while dirty asks first and keeps the current one when declined', async () => {
  const { sidebar } = renderSidebarHost(project);

  await act(async () => { await sidebar().handleFileOpen('/repo/a.txt'); });
  act(() => sidebar().handleUnsavedChangesChange(true));
  let opened: boolean | null = null;
  act(() => { void sidebar().handleFileOpen('/repo/b.txt').then((value) => { opened = value; }); });

  assert.equal(isAsking(), true);
  fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
  await waitFor(() => assert.equal(opened, false));
  // Reported so the command palette does not switch tabs for a declined open.
  assert.equal(sidebar().editingFile?.path, '/repo/a.txt');

  act(() => { void sidebar().handleFileOpen('/repo/b.txt').then((value) => { opened = value; }); });
  fireEvent.click(await screen.findByRole('button', { name: /confirm/i }));
  await waitFor(() => assert.equal(opened, true));
  assert.equal(sidebar().editingFile?.path, '/repo/b.txt');
});

test('re-opening the open file, or opening while clean, never asks', async () => {
  const { sidebar } = renderSidebarHost(project);

  // Nothing open yet: the first open can have nothing to lose.
  act(() => sidebar().handleUnsavedChangesChange(true));
  await act(async () => { await sidebar().handleFileOpen('/repo/a.txt'); });
  assert.equal(isAsking(), false);

  // Same path again reuses the buffer, so there is nothing to confirm.
  await act(async () => { await sidebar().handleFileOpen('/repo/a.txt'); });
  assert.equal(isAsking(), false);
  assert.equal(sidebar().editingFile?.path, '/repo/a.txt');

  // Clean buffer: another file opens straight away.
  act(() => sidebar().handleUnsavedChangesChange(false));
  await act(async () => { await sidebar().handleFileOpen('/repo/b.txt'); });
  assert.equal(isAsking(), false);
  assert.equal(sidebar().editingFile?.path, '/repo/b.txt');
});

test('re-opening the open path with a diff payload reloads the buffer, so it asks first', async () => {
  const { sidebar } = renderSidebarHost(project);

  await act(async () => { await sidebar().handleFileOpen('/repo/a.txt'); });
  act(() => sidebar().handleUnsavedChangesChange(true));
  let opened: boolean | null = null;
  act(() => { void sidebar().handleFileOpen('/repo/a.txt', { old_string: 'a', new_string: 'b' }).then((value) => { opened = value; }); });

  assert.equal(isAsking(), true);
  fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
  await waitFor(() => assert.equal(opened, false));
  assert.equal(sidebar().editingFile?.diffInfo, null);
});

test('the same path in another project is a different file, so it asks first', async () => {
  // Nested projects list the same absolute paths, and the editor re-reads the
  // file whenever its project changes.
  const nestedProject: Project = { projectId: 'p2', displayName: 'sub', fullPath: '/repo/sub', path: '/repo/sub' };
  const { sidebar, rerenderProject } = renderSidebarHost(project);

  await act(async () => { await sidebar().handleFileOpen('/repo/sub/a.txt'); });
  act(() => sidebar().handleUnsavedChangesChange(true));
  rerenderProject(nestedProject);
  let opened: boolean | null = null;
  act(() => { void sidebar().handleFileOpen('/repo/sub/a.txt').then((value) => { opened = value; }); });

  assert.equal(isAsking(), true);
  assert.equal(sidebar().editingFile?.projectId, 'p1');
  fireEvent.click(await screen.findByRole('button', { name: /confirm/i }));
  await waitFor(() => assert.equal(opened, true));
  assert.equal(sidebar().editingFile?.projectId, 'p2');
});

// A workspace-external read-only document (the `只读` badge) loads through the
// external endpoint. Its baseline must follow the loaded content too, or the
// freshly opened file is born dirty and every close asks to discard nothing.
test('a read-only external file opens clean and closes without asking', async () => {
  const externalFile: CodeEditorFile = { name: 'README.md', path: '/Volumes/ext/repo/README.md', isReadOnlyExternal: true };
  const onClose = vi.fn();
  render(<CodeEditor file={externalFile} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'external readme'));

  assert.equal(isDirtyDotShown(), false);
  pressEscape();
  assert.equal(isAsking(), false);
  await waitFor(() => assert.equal(onClose.mock.calls.length, 1));
});

// Real edits in a read-only buffer are still at risk (they cannot be saved),
// so the guard keeps asking when the user actually typed something.
test('edits in a read-only external file still count as unsaved', async () => {
  const externalFile: CodeEditorFile = { name: 'README.md', path: '/Volumes/ext/repo/README.md', isReadOnlyExternal: true };
  const onClose = vi.fn();
  render(<CodeEditor file={externalFile} onClose={onClose} />);
  const editor = await screen.findByTestId<HTMLTextAreaElement>('editor');
  await waitFor(() => assert.equal(editor.value, 'external readme'));

  typeInto(editor, 'external readme edited');
  assert.equal(isDirtyDotShown(), true);
  pressEscape();
  assert.equal(isAsking(), true);
  assert.equal(onClose.mock.calls.length, 0);
  await answerDialog('Cancel');
});

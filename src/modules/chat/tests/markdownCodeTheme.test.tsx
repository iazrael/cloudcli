import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';

import { Markdown } from '@/modules/chat/transcript/Markdown';
import { ThemeProvider, useTheme } from '@/shared/context/ThemeContext';

function ThemeSwitch() {
  const { setThemeMode } = useTheme();
  return <><button onClick={() => setThemeMode('dark')}>dark</button><button onClick={() => setThemeMode('light')}>light</button></>;
}

test('highlighted tokens follow the selected theme; an unknown fenced language stays literal', () => {
  const source = ['```js', 'const value = 12;', '```', '', '```unknownlang', 'a < b && c', '```'].join('\n');
  const { container } = render(<ThemeProvider><ThemeSwitch /><Markdown>{source}</Markdown></ThemeProvider>);
  const tokenColor = () => screen.getByText('const', { selector: 'span' }).style.color;
  fireEvent.click(screen.getByText('light', { selector: 'button' }));
  const light = tokenColor();
  expect(light).toBeTruthy();
  fireEvent.click(screen.getByText('dark', { selector: 'button' }));
  expect(tokenColor()).toBeTruthy();
  expect(tokenColor()).not.toBe(light);
  fireEvent.click(screen.getByText('light', { selector: 'button' }));
  expect(tokenColor()).toBe(light);
  const blocks = container.querySelectorAll('pre > code');
  expect(blocks).toHaveLength(2);
  expect(blocks[0].textContent).toBe('const value = 12;');
  expect(blocks[1].textContent).toBe('a < b && c');
  expect(blocks[1].children).toHaveLength(0);
});

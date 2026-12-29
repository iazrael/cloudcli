import { render } from '@testing-library/react';
import { expect, test } from 'vitest';

import LLMProviderLogo from '@/shared/ui/LLMProviderLogo';

test('a retired session has a neutral archive marker rather than active provider branding', () => {
  const { container, rerender } = render(<LLMProviderLogo provider="cursor" />);
  expect(container.querySelector('svg.lucide-archive')).not.toBeNull();
  for (const provider of ['claude', 'codex', 'opencode', 'zcode', 'antigravity']) {
    rerender(<LLMProviderLogo provider={provider} />);
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('svg.lucide-archive')).toBeNull();
  }
});

import { expect, it, vi } from 'vitest';

import { randomUuid } from '@/shared/utils';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

it('returns a v4 UUID from crypto.randomUUID when available', () => {
  expect(randomUuid()).toMatch(UUID_PATTERN);
});

it('keeps the v4 shape on plain-HTTP contexts without crypto.randomUUID', () => {
  // Non-secure contexts (plain-HTTP LAN access) expose no crypto.randomUUID.
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  try {
    expect((globalThis.crypto as Crypto).randomUUID).toBeUndefined();
    const uuids = Array.from({ length: 20 }, () => randomUuid());
    for (const uuid of uuids) expect(uuid).toMatch(UUID_PATTERN);
    expect(new Set(uuids).size).toBe(uuids.length);
  } finally {
    vi.unstubAllGlobals();
  }
});

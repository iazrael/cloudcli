import { describe, expect, it } from 'vitest';

import { buildProjectSessionTree } from '@/modules/sidebar/utils/projectSessionTree';
import type { SessionWithProvider } from '@/shared/types';

describe('buildProjectSessionTree cross-engine orchestration nesting', () => {
  it('nests a Codex worker under a ZCode coordinator via orchestrationParentSessionId', () => {
    const sessions: SessionWithProvider[] = [
      {
        id: 'worker-codex',
        provider: 'codex',
        __provider: 'codex',
        summary: 'Codex worker',
        lastActivity: '2026-12-19T08:00:00Z',
        orchestrationParentSessionId: 'coord-zcode',
      },
      {
        id: 'coord-zcode',
        provider: 'zcode',
        __provider: 'zcode',
        summary: 'ZCode coordinator',
        lastActivity: '2026-12-19T07:00:00Z',
      },
    ];

    const rows = buildProjectSessionTree(sessions, 'proj-1');
    expect(rows).toHaveLength(2);
    expect(rows[0].session.id).toBe('coord-zcode');
    expect(rows[0].depth).toBe(0);
    expect(rows[0].hasChildren).toBe(true);
    expect(rows[1].session.id).toBe('worker-codex');
    expect(rows[1].depth).toBe(1);
    expect(rows[1].parentId).toBe('coord-zcode');
  });
});

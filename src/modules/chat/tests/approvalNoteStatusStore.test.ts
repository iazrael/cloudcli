import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ApprovalNoteStatus } from '@/shared/types';

import { approvalNoteStatusStore } from '@/modules/chat/utils/approvalNoteStatusStore';

const buildStatus = (sessionId: string, noteId: string): ApprovalNoteStatus => ({
  noteId,
  requestId: `req-${noteId}`,
  sessionId,
  provider: 'antigravity',
  allow: true,
  stage: 'accepted_by_engine',
  timing: 'after_tool',
  noteText: '只执行这一步',
  timestamp: new Date().toISOString(),
});

describe('approvalNoteStatusStore caps', () => {
  beforeEach(() => {
    approvalNoteStatusStore.clearForTesting();
  });

  afterEach(() => {
    approvalNoteStatusStore.clearForTesting();
  });

  it('keeps the newest 100 sessions and drops the first-seen ones', () => {
    for (let i = 0; i < 101; i += 1) {
      approvalNoteStatusStore.applyEvent(buildStatus(`sess-${i}`, `note-${i}`));
    }

    expect(approvalNoteStatusStore.getForSession('sess-0')).toHaveLength(0);
    expect(approvalNoteStatusStore.getForSession('sess-1')).toHaveLength(1);
    expect(approvalNoteStatusStore.getForSession('sess-100')).toHaveLength(1);
  });

  it('keeps dismissing notes blocked from replay while under the dismissal cap', () => {
    approvalNoteStatusStore.applyEvent(buildStatus('sess-a', 'note-a'));
    approvalNoteStatusStore.dismiss('sess-a', 'note-a');
    expect(approvalNoteStatusStore.getForSession('sess-a')).toHaveLength(0);

    // A replayed event for a dismissed note must not resurrect the row.
    approvalNoteStatusStore.applyEvent(buildStatus('sess-a', 'note-a'));
    expect(approvalNoteStatusStore.getForSession('sess-a')).toHaveLength(0);
  });

  it('forgets the oldest dismissal beyond the cap, so its replay can re-add the row', () => {
    // Fill the dismissal set past its cap: the very first dismissal is evicted.
    approvalNoteStatusStore.applyEvent(buildStatus('sess-a', 'note-first'));
    approvalNoteStatusStore.dismiss('sess-a', 'note-first');
    for (let i = 0; i < 200; i += 1) {
      approvalNoteStatusStore.dismiss(`sess-bulk`, `note-bulk-${i}`);
    }

    approvalNoteStatusStore.applyEvent(buildStatus('sess-a', 'note-first'));
    expect(approvalNoteStatusStore.getForSession('sess-a')).toHaveLength(1);
  });
});

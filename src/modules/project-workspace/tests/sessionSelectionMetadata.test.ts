import assert from 'node:assert/strict';

import { describe, test } from 'vitest';

import { mergeSessionSelectionMetadata } from '@/modules/project-workspace/utils/sessionSelectionMetadata';
import type { ProjectSession } from '@/shared/types';

const baseSession = (overrides: Partial<ProjectSession> = {}): ProjectSession => ({
  id: 'session-1',
  summary: 'Untitled Session',
  __provider: 'antigravity',
  __projectId: 'project-1',
  lastActivity: '2026-12-27T09:00:00.000Z',
  messageCount: 2,
  worktreePath: null,
  worktreeBranch: null,
  isPinned: false,
  botId: null,
  ...overrides,
});

describe('mergeSessionSelectionMetadata', () => {
  test('updates title and worktree metadata when changed', () => {
    const current = baseSession();
    const next = mergeSessionSelectionMetadata(current, {
      summary: '优化录音按钮长按动画',
      worktreePath: '/repo/.worktrees/voice',
      worktreeBranch: 'feat/voice',
    });

    assert.notEqual(next, current);
    assert.equal(next.summary, '优化录音按钮长按动画');
    assert.equal(next.worktreePath, '/repo/.worktrees/voice');
    assert.equal(next.worktreeBranch, 'feat/voice');
  });

  test('keeps existing summary when incoming summary is empty or whitespace', () => {
    const current = baseSession({ summary: '已有标题' });
    const next = mergeSessionSelectionMetadata(current, { summary: '   ' });

    assert.equal(next, current);
    assert.equal(next.summary, '已有标题');
  });

  test('preserves object identity when only high-frequency sidebar fields change', () => {
    const current = baseSession({ summary: '稳定标题' });
    const next = mergeSessionSelectionMetadata(current, {
      summary: '稳定标题',
      __provider: 'antigravity',
      __projectId: 'project-1',
    });

    assert.equal(next, current);
  });

  test('preserves omitted optional fields when incoming delta does not carry them', () => {
    const current = baseSession({
      summary: '旧标题',
      imChannelType: 'slack',
      scheduledJobId: 'job-1',
    });
    const next = mergeSessionSelectionMetadata(current, {
      summary: '新标题',
    });

    assert.equal(next.summary, '新标题');
    assert.equal(next.imChannelType, 'slack');
    assert.equal(next.scheduledJobId, 'job-1');
  });

  test('strips one-shot search jump fields when metadata changes', () => {
    const current = baseSession({
      summary: '旧标题',
      __searchTargetSnippet: 'matched snippet',
      __searchTargetTimestamp: '2026-12-27T09:00:00.000Z',
    });
    const next = mergeSessionSelectionMetadata(current, {
      summary: '新标题',
    });

    assert.equal(next.summary, '新标题');
    assert.equal('__searchTargetSnippet' in next, false);
    assert.equal('__searchTargetTimestamp' in next, false);
  });
});

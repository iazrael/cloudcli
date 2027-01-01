import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { api } from '@/shared/api';
import type { BotMemoryCandidateRecord, BotMemoryInspectRecord, BotSummary } from '@/shared/types';
import { initI18n, switchLanguage } from '@/modules/i18n';
import { BotMemoryPanel } from '@/modules/bots/BotMemoryPanel';

await initI18n();

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const SAMPLE_BOT: BotSummary = {
  botId: 'bot-gate',
  projectPath: '/workspaces/cloudcli',
  slug: 'gate-bot',
  name: '阿菲',
  avatar: null,
  status: 'active',
  defaultProvider: 'antigravity',
  defaultModel: 'gemini-helium',
  defaultEffort: 'medium',
  permissionMode: 'acceptEdits',
  soulPrompt: '日常巡检与记忆整理。',
  workingState: { activeGoals: [], blockers: [], nextWakeupNote: '' },
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  scheduledJobCount: 0,
  enabledScheduledJobCount: 0,
  activeSessionCount: 1,
  latestSessionId: 'sess-1',
};

const SAMPLE_RECORDS: BotMemoryInspectRecord[] = [
  {
    recordId: 'mem-used',
    tier: 'semantic',
    category: 'decision',
    content: '发版脚本不加入个人标签，保持通用口径。',
    tags: ['cloudcli'],
    importance: 5,
    slotKey: 'rule:release_tag',
    validUntilMs: Date.UTC(2027, 5, 30, 23, 59, 59),
    sourceType: 'mcp_agent',
    recordedAtMs: Date.UTC(2026, 11, 29, 10, 0, 0),
    invalidated: false,
    recallCount: 4,
    lastRecalledAtMs: Date.UTC(2026, 11, 29, 15, 0, 0),
  },
  {
    recordId: 'mem-unused',
    tier: 'semantic',
    category: 'observation',
    content: '一条暂未命中的观察记录。',
    tags: [],
    importance: 4,
    sourceType: 'auto_consolidator',
    recordedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0),
    invalidated: false,
    recallCount: 0,
  },
  {
    recordId: 'mem-expired',
    tier: 'semantic',
    category: 'decision',
    content: '封板窗口期临时冻结发布。',
    tags: [],
    importance: 5,
    validUntilMs: Date.UTC(2026, 11, 25, 23, 59, 59),
    sourceType: 'mcp_agent',
    recordedAtMs: Date.UTC(2026, 11, 15, 10, 0, 0),
    invalidated: false,
    expired: true,
    recallCount: 1,
  },
];

const SAMPLE_CANDIDATES: BotMemoryCandidateRecord[] = [
  {
    id: 'cand_abc123',
    content: '发布前先检查 docs/core/bots.md 是否同步。',
    category: 'preference',
    importance: 4,
    tags: ['auto-consolidated'],
    sourceType: 'auto_consolidator',
    sourceSessionId: 'sess-1',
    sessionIds: ['sess-1'],
    slotKey: 'pref:doc_sync',
    seenCount: 1,
    firstSeenAtMs: Date.UTC(2026, 11, 29, 11, 0, 0),
    lastSeenAtMs: Date.UTC(2026, 11, 29, 11, 0, 0),
    expiresAtMs: Date.UTC(2027, 0, 12, 11, 0, 0),
  },
];

describe('BotMemoryPanel recall stats, candidate staging, and dream retire preview', () => {
  beforeEach(async () => {
    await switchLanguage('zh-CN');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('renders recall usage badges, pending candidate promote/dismiss actions, and dream retire preview', async () => {
    vi.spyOn(api.bots, 'get').mockResolvedValue(jsonResponse({ success: true, data: { bot: SAMPLE_BOT } }));
    vi.spyOn(api.bots, 'getAgenda').mockResolvedValue(jsonResponse({
      success: true,
      data: {
        schedulerEnabled: true,
        now: Date.now(),
        settings: {
          enabled: false,
          timezone: 'Asia/Shanghai',
          checkSessionId: null,
          dailyDay: '2026-12-29',
          dailyRuns: 0,
          dailyLimit: 12,
          lastCheckAt: null,
          nextDueAt: null,
        },
        waitingItems: [],
        activeItems: [],
        resolvedItems: [],
      },
    }));
    vi.spyOn(api.bots, 'listMemory').mockResolvedValue(jsonResponse({
      success: true,
      data: {
        records: SAMPLE_RECORDS,
        total: SAMPLE_RECORDS.length,
        limit: 20,
        offset: 0,
        hasMore: false,
      },
    }));
    vi.spyOn(api.bots, 'listKnowledgeNotes').mockResolvedValue(jsonResponse({
      success: true,
      data: {
        notes: [],
        archiveNote: null,
        isDreaming: false,
        dreamState: {
          lastDreamAtMs: Date.UTC(2026, 11, 29, 15, 0, 0),
          lastTrigger: 'manual',
          lastInputHash: 'abc',
          lastSummary: '待确认高危清理',
          lastStats: { coreUpserted: 0, coreRetired: 1, knowledgeUpserted: 0, knowledgeDeleted: 0, episodesCleaned: 0 },
          lastBackupDir: null,
          lastStatus: 'pending_review',
          lastError: null,
          pendingProposal: {
            proposalId: 'prop-1',
            createdAtMs: Date.UTC(2026, 11, 29, 15, 0, 0),
            trigger: 'manual',
            riskReasons: ['high_core_churn'],
            summary: '淘汰过时垃圾条目',
            stats: { coreUpserted: 0, coreRetired: 1, knowledgeUpserted: 0, knowledgeDeleted: 0, episodesCleaned: 0 },
            deleteKnowledgeSlugs: [],
            cleanupEpisodeDateKeys: [],
            upsertFactsPreview: [],
            retireFactsPreview: [
              { recordId: 'mem-junk', content: '不再跟进 /tmp/login-page/login.html 疑似串任务' },
            ],
            promoteCandidatesPreview: ['发布前先检查 docs/core/bots.md 是否同步。'],
          },
        },
      },
    }));

    let currentCandidates = [...SAMPLE_CANDIDATES];
    vi.spyOn(api.bots, 'listMemoryCandidates').mockImplementation(async () => jsonResponse({
      success: true,
      data: { candidates: currentCandidates },
    }));
    const promoteSpy = vi.spyOn(api.bots, 'promoteMemoryCandidate').mockImplementation(async () => {
      currentCandidates = [];
      return jsonResponse({ success: true, data: { candidateId: 'cand_abc123', deduplicated: false } });
    });

    render(<BotMemoryPanel botId={SAMPLE_BOT.botId} initialBot={SAMPLE_BOT} onClose={() => {}} />);

    // Switch to Long-term Memory tab.
    fireEvent.click(screen.getByRole('tab', { name: /长期记忆/ }));

    await waitFor(() => {
      expect(screen.getByText('命中 4 次')).toBeTruthy();
      expect(screen.getByText('未命中')).toBeTruthy();
      expect(screen.getByText('槽位 rule:release_tag')).toBeTruthy();
      expect(screen.getByText('槽位 pref:doc_sync')).toBeTruthy();
      expect(screen.getByText('有效至 2027-06-30')).toBeTruthy();
      expect(screen.getByText('已过期 2026-12-25')).toBeTruthy();
      expect(screen.getByText('计划淘汰的旧记忆：')).toBeTruthy();
      expect(screen.getByText('不再跟进 /tmp/login-page/login.html 疑似串任务')).toBeTruthy();
      expect(screen.getByText('待观察候选')).toBeTruthy();
    });

    // Expand pending candidates and promote the candidate.
    fireEvent.click(screen.getByText('待观察候选'));
    await waitFor(() => {
      expect(screen.getByText('出现 1 次')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: '晋升' }));

    await waitFor(() => {
      expect(promoteSpy).toHaveBeenCalledWith('bot-gate', 'cand_abc123');
      expect(screen.getByText('已将该候选记忆晋升为正式长期记忆。')).toBeTruthy();
    });
  });
});

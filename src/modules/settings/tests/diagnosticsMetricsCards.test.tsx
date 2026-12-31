import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { api } from '@/shared/api';
import type { BotMetricsResponse, ImHealthStatusResponse } from '@/shared/types';
import DiagnosticsSettingsTab from '@/modules/settings/tabs/DiagnosticsSettingsTab';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeBotMetrics(overrides: Partial<BotMetricsResponse> = {}): BotMetricsResponse {
  return {
    windowDays: 30,
    retentionDays: 90,
    generatedAt: '2026-12-29T12:00:00.000Z',
    storageScope: 'local_only',
    adoption: {
      activeBots: 2,
      dreamEnabledBots: 1,
      dreamEnabledRate: 0.5,
      agendaEnabledBots: 1,
      agendaEnabledRate: 0.5,
    },
    dream: {
      triggers: { scheduled: 3, manual: 1 },
      outcomes: {
        completed: 3,
        skipped: 1,
        proposalCreated: 1,
        proposalApplied: 1,
        proposalDismissed: 0,
        safetyBlocked: 1,
        failed: 0,
        preempted: 0,
      },
    },
    agenda: {
      items: { created: 4, completed: 2, dropped: 1 },
      checks: {
        runs: 5,
        findingWaitingUser: 1,
        findingCompleted: 1,
        silentDefer: 2,
        error: 0,
        preempted: 0,
        effectiveFindingRate: 0.5,
        silentDeferRate: 0.5,
      },
    },
    memory: {
      recall: {
        warm: { total: 4, hit: 3, timeout: 0, error: 0, hitRate: 0.75, timeoutRate: 0 },
        auto: { total: 10, hit: 6, timeout: 1, error: 0, hitRate: 0.6, timeoutRate: 0.1 },
        mcp: { total: 2, hit: 2, hitRate: 1 },
      },
      mcpTools: { recall: 2, read: 3, readFound: 2, retain: 1, invalidate: 0 },
      writes: { autoConsolidator: 4, mcpAgent: 1, dream: 2 },
      undo: {
        total: 1,
        bySource: { autoConsolidator: 1, dream: 0, mcpAgent: 0, other: 0 },
        autoConsolidatorUndoRate: 0.25,
      },
      userManualInvalidates: 1,
    },
    retrieval: {
      embedding: {
        enabled: true,
        model: 'bge-m3',
        queryCount: 8,
        queryDegradedCount: 1,
        queryDegradedRate: 0.125,
        queryAvgMs: 42,
        queryMaxMs: 120,
        batchCount: 2,
        batchDegradedCount: 0,
      },
      externalMemory: {
        configured: true,
        recall: {
          count: 4,
          degradedCount: 1,
          degradedRate: 0.25,
          avgMs: 95,
          maxMs: 450,
        },
      },
    },
    ...overrides,
  };
}

function makeImHealth(
  empty = false,
  healthOverrides: Partial<ImHealthStatusResponse['health']> = {},
): ImHealthStatusResponse {
  return {
    health: { status: 'ready', autoConnectEnabled: true, ...healthOverrides },
    metrics: {
      generatedAt: '2026-12-29T12:00:00.000Z',
      realtime: {
        inboxTotal: {
          queued: empty ? 0 : 2,
          awaitingInstruction: 0,
          dispatching: 0,
          running: 0,
          needsReconciliation: empty ? 0 : 1,
        },
        outboxTotal: {
          pending: 0,
          sending: 0,
          uncertain: empty ? 0 : 1,
          failedPermanent: 0,
        },
        byConnection: empty
          ? []
          : [
            {
              connectionId: 'conn-1',
              botId: 'bot-1',
              platform: 'slack',
              displayName: 'Ops Slack',
              enabled: true,
              status: 'connected',
              transportActive: true,
              lastConnectedAt: '2026-12-29T10:00:00.000Z',
              lastDisconnectedAt: '2026-12-29T09:50:00.000Z',
              lastError: null,
              inbox: { queued: 2, awaitingInstruction: 0, dispatching: 0, running: 0, needsReconciliation: 1 },
              outbox: { pending: 0, sending: 0, uncertain: 1, failedPermanent: 0 },
            },
          ],
        byBot: [],
      },
      windows: {
        '1h': {
          windowMinutes: 60,
          inboxAccepted: 10,
          inboxMerged: 2,
          coalesceRate: 0.2,
          turnsStarted: 8,
          turnsCompleted: 7,
          turnsFailed: 1,
          supersededTerminal: 1,
          supersededRequeued: 1,
          coalesceBounced: 0,
          fairnessSkipped: 2,
          outboxAttempts: 10,
          outboxSent: 9,
          outboxRateLimited: 1,
          outboxRateLimitRate: 0.1,
          outboxRetries: 1,
          outboxRetryRate: 0.1,
          outboxFailedPermanent: 0,
          outboxUncertain: 1,
          queueWaitLatency: { sampleCount: 8, p50Ms: 120, p95Ms: 420, maxMs: 600 },
          turnDurationLatency: { sampleCount: 8, p50Ms: 1500, p95Ms: 3200, maxMs: 4000 },
        },
        '24h': {
          windowMinutes: 1440,
          inboxAccepted: 100,
          inboxMerged: 25,
          coalesceRate: 0.25,
          turnsStarted: 75,
          turnsCompleted: 70,
          turnsFailed: 5,
          supersededTerminal: 3,
          supersededRequeued: 2,
          coalesceBounced: 1,
          fairnessSkipped: 9,
          outboxAttempts: 80,
          outboxSent: 76,
          outboxRateLimited: 2,
          outboxRateLimitRate: 0.025,
          outboxRetries: 4,
          outboxRetryRate: 0.05,
          outboxFailedPermanent: 0,
          outboxUncertain: 1,
          queueWaitLatency: { sampleCount: 75, p50Ms: 110, p95Ms: 390, maxMs: 900 },
          turnDurationLatency: { sampleCount: 75, p50Ms: 1400, p95Ms: 3100, maxMs: 5200 },
        },
      },
    },
  };
}

describe('DiagnosticsSettingsTab metrics cards', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders IM ops metrics with backlog alert, switches 1h/24h window, and shows local-only Bot telemetry with 7d/30d/90d switch', async () => {
    vi.spyOn(api.imChannels, 'health').mockResolvedValue(jsonResponse(makeImHealth(false)));
    const getMetricsSpy = vi.spyOn(api.bots, 'getMetrics').mockImplementation(async (params) =>
      jsonResponse({
        success: true,
        data: { metrics: makeBotMetrics({ windowDays: (params?.days ?? 30) as 7 | 30 | 90 }) },
      }),
    );

    render(<DiagnosticsSettingsTab />);

    expect(await screen.findByText('Ops Slack')).toBeTruthy();
    expect(screen.getByText('imOpsMetrics.healthStatus.ready')).toBeTruthy();
    expect(screen.queryByText('ready')).toBeNull();
    expect(screen.getByText('imOpsMetrics.backlogAlert')).toBeTruthy();
    expect(screen.getByText('120ms / 420ms / 600ms (n=8)')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'imOpsMetrics.window24h' }));
    expect(await screen.findByText('110ms / 390ms / 900ms (n=75)')).toBeTruthy();

    expect(screen.getByText('botTelemetry.localOnlyBadge')).toBeTruthy();
    expect(await screen.findByText('bge-m3')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: /botTelemetry\.windowDays/i })[0]!);
    await waitFor(() => {
      expect(getMetricsSpy).toHaveBeenCalledWith({ days: 7 });
    });
  });

  it('renders compact empty state for IM connections and degrades gracefully on fetch errors', async () => {
    vi.spyOn(api.imChannels, 'health').mockResolvedValue(jsonResponse(makeImHealth(true)));
    vi.spyOn(api.bots, 'getMetrics').mockRejectedValue(new Error('network offline'));

    render(<DiagnosticsSettingsTab />);

    expect(await screen.findByText('imOpsMetrics.emptyConnections')).toBeTruthy();
    expect(await screen.findByText('botTelemetry.loadErrorDetail')).toBeTruthy();
  });

  it('maps disabled_by_env and disabled_error health statuses to i18n labels with reason titles', async () => {
    vi.spyOn(api.bots, 'getMetrics').mockResolvedValue(
      jsonResponse({ success: true, data: { metrics: makeBotMetrics() } }),
    );
    vi.spyOn(api.imChannels, 'health').mockResolvedValue(
      jsonResponse(makeImHealth(true, {
        status: 'disabled_by_env',
        reason: 'Local git dev mode disables IM auto-connect by default.',
        autoConnectEnabled: false,
      })),
    );

    const { unmount } = render(<DiagnosticsSettingsTab />);

    const envBadge = await screen.findByText('imOpsMetrics.healthStatus.disabled_by_env');
    expect(envBadge.getAttribute('title')).toBe('Local git dev mode disables IM auto-connect by default.');
    expect(screen.queryByText('disabled_by_env')).toBeNull();
    unmount();

    vi.spyOn(api.imChannels, 'health').mockResolvedValue(
      jsonResponse(makeImHealth(true, {
        status: 'disabled_error',
        reason: 'SQLITE_CORRUPT',
        autoConnectEnabled: false,
      })),
    );
    render(<DiagnosticsSettingsTab />);

    const errBadge = await screen.findByText('imOpsMetrics.healthStatus.disabled_error');
    expect(errBadge.getAttribute('title')).toBe('SQLITE_CORRUPT');
    expect(screen.queryByText('disabled_error')).toBeNull();
  });

  it('falls back to raw health status text for unknown enum values', async () => {
    vi.spyOn(api.bots, 'getMetrics').mockResolvedValue(
      jsonResponse({ success: true, data: { metrics: makeBotMetrics() } }),
    );
    vi.spyOn(api.imChannels, 'health').mockResolvedValue(
      jsonResponse(makeImHealth(true, {
        status: 'custom_unknown_state',
        autoConnectEnabled: false,
      })),
    );

    render(<DiagnosticsSettingsTab />);

    expect(await screen.findByText('custom_unknown_state')).toBeTruthy();
  });

  it('ignores stale Bot telemetry responses when switching 30d/7d windows rapidly', async () => {
    vi.spyOn(api.imChannels, 'health').mockResolvedValue(jsonResponse(makeImHealth(true)));
    let resolveSlow30!: (res: Response) => void;
    const base = makeBotMetrics();
    vi.spyOn(api.bots, 'getMetrics').mockImplementation(async (params) => {
      if (params?.days === 30) {
        return new Promise<Response>((resolve) => { resolveSlow30 = resolve; });
      }
      return jsonResponse({
        success: true,
        data: {
          metrics: makeBotMetrics({
            windowDays: 7,
            retrieval: {
              ...base.retrieval,
              embedding: { ...base.retrieval.embedding, model: 'fast-7d-model' },
            },
          }),
        },
      });
    });

    render(<DiagnosticsSettingsTab />);
    fireEvent.click(screen.getAllByRole('button', { name: /botTelemetry\.windowDays/i })[0]!);
    expect(await screen.findByText('fast-7d-model')).toBeTruthy();

    resolveSlow30(jsonResponse({
      success: true,
      data: {
        metrics: makeBotMetrics({
          windowDays: 30,
          retrieval: {
            ...base.retrieval,
            embedding: { ...base.retrieval.embedding, model: 'stale-30d-model' },
          },
        }),
      },
    }));
    await waitFor(() => {
      expect(screen.queryByText('stale-30d-model')).toBeNull();
    });
    expect(screen.getByText('fast-7d-model')).toBeTruthy();
  });
});

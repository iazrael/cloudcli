/**
 * Antigravity Quota Provider Tests
 *
 * Exercises quota fetching, parsing, in-memory caching, and error resilience.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { IProvider } from '@/shared/interfaces.js';

import {
  ANTIGRAVITY_QUOTA_COMMAND_TIMEOUT_MS,
  fetchAntigravityQuota,
  resetAntigravityQuotaCache,
} from '../list/antigravity/antigravity-quota.provider.js';
import { createProviderTokenUsageService } from '../services/provider-token-usage.service.js';

const mockAgyUsageOutput = JSON.stringify({
  command: {
    name: 'usage',
    data: {
      description: 'Test quota description',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models: Gemini Flash, Gemini Pro',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'Weekly refresh',
              window: 'weekly',
              remaining_fraction: 0.564,
              reset_time: '2026-09-04T08:36:58Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: '5-hour refresh',
              window: '5h',
              remaining_fraction: 0.755,
              reset_time: '2026-09-03T04:14:40Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models: Claude Opus, Claude Sonnet',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.545,
              reset_time: '2026-09-04T02:30:53Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1.0,
              reset_time: '2026-09-03T05:15:12Z',
            },
          ],
        },
      ],
    },
  },
});

test('fetchAntigravityQuota parses agy CLI output into normalized groups and buckets', async () => {
  resetAntigravityQuotaCache();

  let executedCommand: string[] = [];
  const result = await fetchAntigravityQuota(
    {},
    {
      resolveEnginePath: () => '/bin/agy',
      runCommand: async (_execPath, args) => {
        executedCommand = args;
        return { stdout: mockAgyUsageOutput, stderr: '' };
      },
      now: () => 100_000,
    },
  );

  assert.ok(result);
  assert.equal(executedCommand.join(' '), '--output-format json --print /usage');
  assert.equal(result.groups.length, 2);

  const geminiGroup = result.groups[0];
  assert.equal(geminiGroup.name, 'Gemini Models');
  assert.equal(geminiGroup.buckets.length, 2);
  assert.equal(geminiGroup.buckets[0].id, 'gemini-weekly');
  assert.equal(geminiGroup.buckets[0].window, 'weekly');
  assert.equal(geminiGroup.buckets[0].remainingFraction, 0.564);
  assert.equal(geminiGroup.buckets[0].resetTime, '2026-09-04T08:36:58Z');

  assert.equal(geminiGroup.buckets[1].id, 'gemini-5h');
  assert.equal(geminiGroup.buckets[1].window, '5h');
  assert.equal(geminiGroup.buckets[1].remainingFraction, 0.755);
});

test('fetchAntigravityQuota caches response and does not re-invoke agy CLI within TTL', async () => {
  resetAntigravityQuotaCache();

  let callCount = 0;
  const deps = {
    resolveEnginePath: () => '/bin/agy',
    runCommand: async () => {
      callCount += 1;
      return { stdout: mockAgyUsageOutput, stderr: '' };
    },
    now: () => 1_000_000,
  };

  const first = await fetchAntigravityQuota({}, deps);
  const second = await fetchAntigravityQuota({}, deps);

  assert.equal(callCount, 1);
  assert.deepEqual(first, second);

  // With forceRefresh = true, it should invoke CLI again
  const refreshed = await fetchAntigravityQuota({ forceRefresh: true }, deps);
  assert.equal(callCount, 2);
  assert.ok(refreshed);
});

test('fetchAntigravityQuota returns null gracefully on execution failure or missing binary', async () => {
  resetAntigravityQuotaCache();

  const missingBinary = await fetchAntigravityQuota(
    {},
    {
      resolveEnginePath: () => null,
      runCommand: async () => {
        throw new Error('Should not run');
      },
      now: () => 1_000_000,
    },
  );
  assert.equal(missingBinary, null);

  const commandError = await fetchAntigravityQuota(
    {},
    {
      resolveEnginePath: () => '/bin/agy',
      runCommand: async () => {
        throw new Error('Command failed: agy exit 1');
      },
      now: () => 1_000_000,
    },
  );
  assert.equal(commandError, null);
});

test('providerTokenUsageService routes getProviderQuota correctly by provider', async () => {
  const quota = {
    groups: [
      {
        name: 'Gemini Models',
        buckets: [
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.8,
          },
        ],
      },
    ],
    updatedAt: '2026-09-03T08:00:00.000Z',
  };

  const service = createProviderTokenUsageService({
    resolveProvider: (provider: string) => ({
      auth: provider === 'antigravity' ? { getQuota: async () => quota } : {},
      sessions: {},
    }) as unknown as Pick<IProvider, 'sessions' | 'auth'>,
  });

  const antigravityQuota = await service.getProviderQuota('antigravity');
  assert.ok(antigravityQuota);
  assert.equal(antigravityQuota.groups[0].name, 'Gemini Models');

  const claudeQuota = await service.getProviderQuota('claude');
  assert.equal(claudeQuota, null);
});

test('quota command timeout leaves headroom for slow agy /usage runs', () => {
  // agy 1.5.9 (2026-11-14 build) needs ~8-11s for a healthy `agy /usage`
  // (token refresh + backend round trip), so a 10s ceiling intermittently
  // killed healthy calls and surfaced as an empty quota card in the UI.
  assert.ok(ANTIGRAVITY_QUOTA_COMMAND_TIMEOUT_MS >= 30_000);
});

/** Minimal groups payload so normalizeQuotaPayload reaches the reset parsing. */
function buildUsageStdout(extra: Record<string, unknown>): string {
  return JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.5,
                reset_time: '2026-12-03T09:25:32Z',
              },
            ],
          },
        ],
        ...extra,
      },
    },
  });
}

async function fetchQuotaWithStdout(stdout: string, now: number) {
  resetAntigravityQuotaCache();
  return fetchAntigravityQuota(
    {},
    {
      resolveEnginePath: () => '/bin/agy',
      runCommand: async () => ({ stdout, stderr: '' }),
      now: () => now,
    },
  );
}

const BANKED_TEST_NOW = Date.parse('2026-11-29T00:00:00Z');

test('fetchAntigravityQuota maps top-level banked_resets onto reset credits', async () => {
  const stdout = buildUsageStdout({
    banked_resets: [
      {
        reset_id: 'reset-1',
        provider: 'Gemini Models',
        expires_at: '2026-12-15T00:00:00Z',
      },
      {
        reset_id: 'reset-2',
        provider: 'Gemini Models',
        expires_at: '2026-12-20T00:00:00Z',
        is_claimed: true,
      },
      {
        reset_id: 'reset-3',
        provider: 'Gemini Models',
        expires_at: '2026-11-01T00:00:00Z',
      },
    ],
  });

  const result = await fetchQuotaWithStdout(stdout, BANKED_TEST_NOW);
  assert.ok(result?.resetCredits);
  const { credits } = result.resetCredits;
  assert.equal(credits.length, 3);

  assert.deepEqual(credits[0], {
    id: 'reset-1',
    resetType: 'Gemini Models',
    available: true,
    expireTime: '2026-12-15T00:00:00.000Z',
  });
  // Already-claimed and expired cards stay listed but not spendable.
  assert.equal(credits[1].available, false);
  assert.equal(credits[2].available, false);
});

test('fetchAntigravityQuota falls back to the group name for group-scoped banked_resets', async () => {
  const stdout = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.1,
              },
            ],
            banked_resets: [{ reset_id: 'reset-3p' }],
          },
        ],
      },
    },
  });

  const result = await fetchQuotaWithStdout(stdout, BANKED_TEST_NOW);
  assert.ok(result?.resetCredits);
  assert.deepEqual(result.resetCredits.credits[0], {
    id: 'reset-3p',
    resetType: 'Claude and GPT models',
    available: true,
  });
});

test('fetchAntigravityQuota scans the printed /usage table when no structured resets exist', async () => {
  const payload = JSON.parse(buildUsageStdout({})) as { response?: string };
  payload.response = [
    'Gemini Models\tWeekly Limit Remaining\t50%\t2026-12-03T09:25:32Z',
    '2 banked Gemini Models available (expires Dec 3, 2026)',
    '1 banked Claude and GPT models available (no expiration)',
  ].join('\n');

  const result = await fetchQuotaWithStdout(JSON.stringify(payload), BANKED_TEST_NOW);
  assert.ok(result?.resetCredits);
  const { credits } = result.resetCredits;
  assert.equal(credits.length, 2);

  // One `N banked` line is one card with N uses; the panel sums `remaining`.
  assert.deepEqual(credits[0], {
    id: 'banked-Gemini Models-0',
    resetType: 'Gemini Models',
    available: true,
    remaining: 2,
    expireTime: new Date(Date.parse('Dec 3, 2026')).toISOString(),
  });
  assert.equal(Date.parse(credits[0].expireTime ?? ''), Date.parse('Dec 3, 2026'));
  assert.equal(credits[1].remaining, 1);
  assert.equal(credits[1].expireTime, undefined);
});

test('fetchAntigravityQuota prefers structured banked_resets over the printed table', async () => {
  const payload = JSON.parse(
    buildUsageStdout({ banked_resets: [{ reset_id: 'reset-json', provider: 'Gemini Models' }] }),
  ) as { response?: string };
  payload.response = '2 banked Gemini Models available (expires Dec 3, 2026)';

  const result = await fetchQuotaWithStdout(JSON.stringify(payload), BANKED_TEST_NOW);
  assert.ok(result?.resetCredits);
  assert.equal(result.resetCredits.credits.length, 1);
  assert.equal(result.resetCredits.credits[0].id, 'reset-json');
});

test('fetchAntigravityQuota leaves resetCredits absent when agy reports no banked resets', async () => {
  const result = await fetchQuotaWithStdout(mockAgyUsageOutput, BANKED_TEST_NOW);
  assert.ok(result);
  assert.equal(result.resetCredits, undefined);
});

test('fetchAntigravityQuota skips malformed banked reset entries without losing groups', async () => {
  const stdout = buildUsageStdout({
    banked_resets: ['junk', null, 42, { provider: 'Gemini Models', expires_at: 'not-a-date' }],
  });

  const result = await fetchQuotaWithStdout(stdout, BANKED_TEST_NOW);
  assert.ok(result?.resetCredits);
  const { credits } = result.resetCredits;
  // Non-object entries are dropped; the unparsable expiry just yields none.
  assert.equal(credits.length, 1);
  assert.equal(credits[0].expireTime, undefined);
  assert.equal(result.groups.length, 1);
  assert.equal(result.groups[0].buckets.length, 1);
});

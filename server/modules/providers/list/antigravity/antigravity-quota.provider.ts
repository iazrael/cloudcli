/**
 * Antigravity Quota Provider
 *
 * Interacts with the `agy` CLI to fetch account-level quota status, including
 * 5-hour rolling limit buckets and weekly limit buckets across model groups.
 * Banked quota resets (agy 1.5.18+, claimable once remaining quota drops below
 * a server-side threshold) are surfaced read-only as reset credits when the
 * `/usage` output reports them; spending one has no non-interactive CLI path.
 *
 * @module antigravity-quota.provider
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type {
  ProviderQuotaBucket,
  ProviderQuotaData,
  ProviderQuotaGroup,
  ProviderQuotaResetCredit,
} from '@/shared/types.js';
import { createProviderQuotaCache, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import { tryResolveEnginePath } from './antigravity-engine-path.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';

const execFileAsync = promisify(execFile);

export type AntigravityQuotaBucket = ProviderQuotaBucket;
export type AntigravityQuotaGroup = ProviderQuotaGroup;
export type AntigravityQuotaData = ProviderQuotaData;

type RawAgyBucket = {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
};

/**
 * One banked quota reset as the CLI may report it.
 *
 * agy 1.5.18+ carries these behind a server-side experiment flag and no print
 * sample with an unlocked reset has been captured yet (resets only unlock
 * below the provider's remaining-quota threshold), so every field name here is
 * probed tolerantly from the CLI binary's model types and may not match the
 * real payload; readers must tolerate absence and skip unusable entries.
 */
type RawAgyBankedReset = {
  reset_id?: string;
  provider?: string;
  group?: string;
  kind?: string;
  expires_at?: string;
  expire_time?: string;
  is_claimed?: boolean;
};

type RawAgyGroup = {
  name?: string;
  description?: string;
  buckets?: RawAgyBucket[];
  banked_resets?: RawAgyBankedReset[];
};

type RawAgyUsageResponse = {
  /** Human-readable quota table printed by `/usage` in print mode. */
  response?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: RawAgyGroup[];
      banked_resets?: RawAgyBankedReset[];
    };
  };
};

type AntigravityQuotaDependencies = {
  resolveEnginePath: () => string | null;
  runCommand: (executablePath: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  now: () => number;
};

/**
 * Wall-clock ceiling for the `agy /usage` subprocess.
 *
 * A healthy `agy /usage` on agy 1.5.9 (2026-11-14 build) takes ~8-11s — the CLI
 * refreshes its token and round-trips the backend on every call — so the
 * previous 10s ceiling intermittently killed healthy runs; the catch block then
 * mapped that to null and the Token Usage modal showed "no quota data". 30s
 * leaves headroom for the slow runs without hanging a manual refresh.
 *
 * Consumers: tests pin this lower bound (antigravity-quota.test.ts).
 */
export const ANTIGRAVITY_QUOTA_COMMAND_TIMEOUT_MS = 30_000;

const defaultDependencies: AntigravityQuotaDependencies = {
  resolveEnginePath: tryResolveEnginePath,
  runCommand: async (executablePath, args) => {
    return execFileAsync(executablePath, args, {
      timeout: ANTIGRAVITY_QUOTA_COMMAND_TIMEOUT_MS,
      encoding: 'utf8',
      env: buildAntigravitySubprocessEnv(),
      windowsHide: true,
    });
  },
  now: () => Date.now(),
};

const CACHE_TTL_MS = 120_000; // 2 minutes
const quotaCache = createProviderQuotaCache<AntigravityQuotaData>(CACHE_TTL_MS);

/**
 * Matches the `/usage` text line agy renders from its `%d banked %s available
 * (%s)` format, e.g. `2 banked Gemini Models available (expires Dec 3, 2026)`.
 * Anchored loosely so surrounding table formatting cannot break the capture.
 */
const BANKED_RESET_LINE_PATTERN = /(\d+)\s+banked\s+(.+?)\s+available\s+\((.+?)\)/;

/**
 * Normalizes one expiry mention to an ISO string. Accepts raw ISO timestamps
 * and prose like `expires Dec 3, 2026`; `no expiration` and unparseable text
 * yield undefined, which the reset-card panel renders as no deadline.
 */
function readResetExpiryTime(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const normalized = text.trim().replace(/^expires?\s+/i, '');
  if (!normalized || /^no expiration$/i.test(normalized)) return undefined;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

/**
 * Maps one banked-reset record onto the shared reset-credit card model.
 *
 * The scope text (provider/group/kind, falling back to the owning group's
 * name) doubles as the `resetType`: the panel labels unknown types with the
 * raw string, which keeps the model group the card covers visible without
 * guessing agy's semantics. Already-claimed and expired cards stay in the
 * list with `available: false`, mirroring the Claude provider's treatment of
 * spent grants. Returns null for records nothing readable can be built from.
 */
function normalizeBankedResetEntry(
  entry: unknown,
  index: number,
  fallbackScope: string | undefined,
  nowTimestamp: number,
): ProviderQuotaResetCredit | null {
  const record = readObjectRecord(entry);
  if (!record) return null;

  const scope = readOptionalString(record.provider)
    ?? readOptionalString(record.group)
    ?? readOptionalString(record.kind)
    ?? fallbackScope;
  const expireTime = readResetExpiryTime(
    readOptionalString(record.expires_at) ?? readOptionalString(record.expire_time),
  );
  const expired = expireTime ? Date.parse(expireTime) <= nowTimestamp : false;

  return {
    id: readOptionalString(record.reset_id) ?? `banked-${scope ?? 'unknown'}-${index}`,
    resetType: scope ?? 'all',
    available: record.is_claimed !== true && !expired,
    ...(expireTime ? { expireTime } : {}),
  };
}

/**
 * Reads banked resets from the structured part of the `/usage` payload: a
 * top-level list beside the groups, or per-group lists, both optional.
 */
function extractBankedResetsFromPayload(raw: RawAgyUsageResponse, nowTimestamp: number): ProviderQuotaResetCredit[] {
  const credits: ProviderQuotaResetCredit[] = [];
  const data = readObjectRecord(raw.command?.data);
  const topLevel = Array.isArray(data?.banked_resets) ? data?.banked_resets : [];
  topLevel.forEach((entry, index) => {
    const credit = normalizeBankedResetEntry(entry, credits.length, undefined, nowTimestamp);
    if (credit) credits.push(credit);
  });

  const groupsRaw = Array.isArray(raw.command?.data?.groups) ? raw.command?.data?.groups : [];
  for (const group of groupsRaw) {
    const groupResets = Array.isArray(group.banked_resets) ? group.banked_resets : [];
    for (const entry of groupResets) {
      const credit = normalizeBankedResetEntry(entry, credits.length, group.name, nowTimestamp);
      if (credit) credits.push(credit);
    }
  }

  return credits;
}

/**
 * Fallback reader that scans the printed `/usage` table for banked-reset
 * lines. Only used when the structured payload carried no reset at all, so
 * the two sources can never double-count one card. A `N banked <scope>`
 * line stands for N identical cards and becomes one credit with `remaining: N`.
 */
function extractBankedResetsFromText(response: string | undefined): ProviderQuotaResetCredit[] {
  if (!response) return [];
  const credits: ProviderQuotaResetCredit[] = [];
  for (const line of response.split(/\r?\n/)) {
    const match = BANKED_RESET_LINE_PATTERN.exec(line);
    if (!match) continue;
    const count = Math.max(1, Number.parseInt(match[1], 10) || 1);
    const scope = match[2].trim();
    if (!scope) continue;
    const expireTime = readResetExpiryTime(match[3]);
    credits.push({
      id: `banked-${scope}-${credits.length}`,
      resetType: scope,
      available: true,
      remaining: count,
      ...(expireTime ? { expireTime } : {}),
    });
  }
  return credits;
}

/**
 * Collects the account's banked quota resets from one `/usage` payload.
 * Structured entries win; the printed-table scan runs only as a fallback
 * because the unlocked payload shape has never been captured. An empty result
 * keeps `resetCredits` off the quota payload (no cards is not an error).
 */
function extractBankedResetCredits(raw: RawAgyUsageResponse, nowTimestamp: number): ProviderQuotaResetCredit[] {
  const fromPayload = extractBankedResetsFromPayload(raw, nowTimestamp);
  return fromPayload.length > 0 ? fromPayload : extractBankedResetsFromText(raw.response);
}

function normalizeQuotaPayload(raw: RawAgyUsageResponse, nowTimestamp: number): AntigravityQuotaData | null {
  const groupsRaw = raw.command?.data?.groups;
  if (!Array.isArray(groupsRaw) || groupsRaw.length === 0) {
    return null;
  }

  const groups: AntigravityQuotaGroup[] = groupsRaw
    .map((group) => {
      const name = typeof group.name === 'string' ? group.name.trim() : 'Unknown Group';
      const description = typeof group.description === 'string' ? group.description : undefined;
      const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];

      const buckets: AntigravityQuotaBucket[] = rawBuckets
        .map((bucket) => {
          const rawFraction = Number(bucket.remaining_fraction);
          const remainingFraction = Number.isFinite(rawFraction)
            ? Math.max(0, Math.min(1, rawFraction))
            : 0;

          return {
            id: typeof bucket.id === 'string' ? bucket.id : 'unknown',
            name: typeof bucket.name === 'string' ? bucket.name : 'Limit',
            description: typeof bucket.description === 'string' ? bucket.description : undefined,
            window: typeof bucket.window === 'string' ? bucket.window : 'unknown',
            remainingFraction,
            resetTime: typeof bucket.reset_time === 'string' ? bucket.reset_time : undefined,
          };
        })
        .filter((bucket) => Boolean(bucket.id));

      return {
        name,
        description,
        buckets,
      };
    })
    .filter((group) => group.buckets.length > 0);

  if (groups.length === 0) {
    return null;
  }

  const resetCredits = extractBankedResetCredits(raw, nowTimestamp);

  return {
    groups,
    updatedAt: new Date(nowTimestamp).toISOString(),
    // Antigravity splits its allowance by model family: a Gemini group beside
    // a Claude/GPT one, each naming its family in its own text.
    partitioning: 'model-family',
    ...(resetCredits.length > 0 ? { resetCredits: { credits: resetCredits } } : {}),
  };
}

/**
 * Fetches the current Antigravity quota and limit status by invoking the CLI.
 * Consumed by provider-token-usage.service.ts and commands.routes.ts to enrich
 * Token Usage presentations with 5-hour and weekly quota meters.
 */
export async function fetchAntigravityQuota(
  options: { forceRefresh?: boolean } = {},
  dependencyOverrides: Partial<AntigravityQuotaDependencies> = {},
): Promise<AntigravityQuotaData | null> {
  const deps: AntigravityQuotaDependencies = {
    ...defaultDependencies,
    ...dependencyOverrides,
  };

  return quotaCache.get(
    options,
    async () => {
      try {
        const enginePath = deps.resolveEnginePath();
        if (!enginePath) {
          return null;
        }

        const { stdout } = await deps.runCommand(enginePath, [
          '--output-format',
          'json',
          '--print',
          '/usage',
        ]);

        if (!stdout || !stdout.trim()) {
          return null;
        }

        const parsed = JSON.parse(stdout) as RawAgyUsageResponse;
        return normalizeQuotaPayload(parsed, deps.now());
      } catch (error) {
        // Quota refresh is cache-gated (2 min TTL), so failures are infrequent:
        // surface them instead of silently mapping to null, which only shows up
        // as an empty quota card in the UI and leaves diagnosis nothing to read.
        console.warn('[Antigravity] agy /usage quota fetch failed:', error);
        return null;
      }
    },
    deps.now,
  );
}

/**
 * Resets the in-memory quota cache.
 * Consumed primarily in unit test suites.
 */
export function resetAntigravityQuotaCache(): void {
  quotaCache.reset();
}

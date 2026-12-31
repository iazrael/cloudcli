/**
 * Passive account evidence from ordinary ACP session setup. The settings
 * endpoint never opens a conversation to check login or plan information.
 */

import fs from 'node:fs';

import type { ProviderAuthStatus } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

import { ACCOUNT_DETAILS_TTL_MS } from '../../services/account-details-cache.js';

import { antigravityKeychainGeneration } from './antigravity-credential-store.js';
import { getAntigravityOauthTokenPath } from './antigravity-data-root.js';

type AccountEvidence = NonNullable<ProviderAuthStatus['antigravityAccount']>;
type ScopedObservation = {
  scope: string;
  evidence: AccountEvidence;
  expiresAt: number;
};

let observation: ScopedObservation | undefined;
let attemptRevision = 0;

/**
 * Match handshakes to observable file or macOS keychain generations.
 * Without modification metadata no account-specific evidence is retained.
 * Consumers: `antigravity-auth.provider.ts` and `antigravity-account-observation.ts`.
 */
export function accountScope(enginePath: string): string | null {
  const tokenPath = getAntigravityOauthTokenPath();
  try {
    const stat = fs.statSync(tokenPath, { bigint: true });
    if (!stat.isFile()) return null;
    return JSON.stringify([
      enginePath, tokenPath, fs.realpathSync(tokenPath),
      String(stat.dev), String(stat.ino), String(stat.size),
      String(stat.mtimeNs), String(stat.ctimeNs),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const generation = antigravityKeychainGeneration();
      return generation ? JSON.stringify([enginePath, tokenPath, generation]) : null;
    }
    console.warn('[Antigravity] Cannot determine credential file generation');
    return null;
  }
}

function readTier(payload: unknown): string | undefined {
  const meta = readObjectRecord(readObjectRecord(payload)?._meta);
  const provider = readObjectRecord(meta?.antigravity);
  const name = readObjectRecord(provider?.tier)?.name;
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim();
  // A tier is a display label, not an email, token, URL or arbitrary payload.
  return /^[\p{L}\p{N}][\p{L}\p{N} ._()+-]{0,63}$/u.test(trimmed) ? trimmed : undefined;
}

function isExplicitAuthRequired(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error) || error.code !== -32000) return false;
  // Generic JSON-RPC server failures also use -32000 (quota, conversation
  // missing, etc.). Only an explicit auth-required message is meaningful.
  return /^agy acp -32000: (authentication required|not logged in|not signed in|auth_required|login required)[.!]?$/i.test(error.message.trim());
}

/**
 * Starts an observation for the session manager's already-requested
 * handshake. The callback accepts sanitized evidence only, never stores a
 * raw ACP response/error, and cannot report a handshake belonging to an old
 * credential-file generation or superseded concurrent attempt.
 */
export function beginAntigravityAccountObservation(enginePath: string): {
  succeeded(payload: unknown): void;
  failed(error: unknown): void;
} {
  const revision = ++attemptRevision;
  const scope = accountScope(enginePath);
  if (observation?.scope !== scope) observation = undefined;

  const store = (state: AccountEvidence['state'], tier?: string) => {
    if (revision !== attemptRevision) return;
    if (!scope || scope !== accountScope(enginePath)) {
      observation = undefined;
      return;
    }
    const observedAt = Date.now();
    // A handshake without a tier does not renew or erase the last known plan.
    const previous = observation?.evidence;
    const keepPlan = state !== 'auth_required' && previous?.tierExpiresAt && previous.tierExpiresAt > observedAt;
    const plan = tier
      ? { tier, tierExpiresAt: observedAt + ACCOUNT_DETAILS_TTL_MS }
      : keepPlan ? { tier: previous.tier, tierExpiresAt: previous.tierExpiresAt } : {};
    observation = {
      scope,
      evidence: { state, observedAt, ...plan },
      expiresAt: observedAt + (state === 'verified' ? 5 * 60_000 : 15_000),
    };
  };

  return {
    succeeded(payload) {
      store('verified', readTier(payload));
    },
    failed(error) {
      store(isExplicitAuthRequired(error) ? 'auth_required' : 'unknown');
    },
  };
}

/**
 * ProviderAuth reads only unexpired evidence for the same credential-file
 * generation. Presence of a local token/keychain entry is a separate fact.
 */
export function readAntigravityAccountObservation(enginePath: string): AccountEvidence | undefined {
  if (!observation) return undefined;
  const now = Date.now();
  const { tier, tierExpiresAt, ...evidence } = observation.evidence;
  const plan = tier && tierExpiresAt && now < tierExpiresAt ? { tier, tierExpiresAt } : undefined;
  if ((!plan && now >= observation.expiresAt) || accountScope(enginePath) !== observation.scope) {
    observation = undefined;
    return undefined;
  }
  // A cached label says nothing about whether the current session is verified.
  return now < observation.expiresAt ? { ...evidence, ...plan } : { state: 'stored', ...plan };
}

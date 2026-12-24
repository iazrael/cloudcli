/**
 * In-memory per-session opaque Bearer token issuer and revoker for `/mcp/bots`.
 *
 * Every active Bot session receives a random 256-bit opaque token bound strictly
 * to `(botId, sessionId, generation)`. Tokens are scoped to the session's active
 * lifetime (not rotated on every turn) so resident provider sessions keep reusing
 * their engine processes cleanly, and are immediately invalidated with a monotonic
 * `generation` bump when the Bot archives, the session archives, `/clear`
 * detaches the provider session, interactive ownership changes, or an explicit revocation occurs.
 *
 * Consumers: `bots-mcp.routes.ts`, `bots-runtime.service.ts`, and Batch 2a tests.
 */

import { randomBytes } from 'node:crypto';

import type { BotSessionTokenClaims } from '@/shared/types.js';

export type IssuedBotSessionToken = BotSessionTokenClaims & {
  token: string;
  owner?: number;
};

export type BotAuthService = {
  issueSessionToken(botId: string, sessionId: string, owner?: number): IssuedBotSessionToken;
  resolveToken(authorizationHeader: string | undefined): BotSessionTokenClaims | null;
  revokeSessionToken(sessionId: string): boolean;
  revokeBotTokens(botId: string): number;
  getSessionGeneration(sessionId: string): number;
  clearAll(): void;
};

function parseBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = trimmed.slice('bearer '.length).trim();
  return token.length > 0 ? token : null;
}

/**
 * Creates an isolated in-memory Bot MCP token store (exported factory for tests).
 */
export function createBotAuthService(): BotAuthService {
  const byToken = new Map<string, IssuedBotSessionToken>();
  const bySessionId = new Map<string, IssuedBotSessionToken>();
  const generationBySessionId = new Map<string, number>();

  const bumpGeneration = (sessionId: string): number => {
    const next = (generationBySessionId.get(sessionId) ?? 0) + 1;
    generationBySessionId.set(sessionId, next);
    return next;
  };

  const revokeOneSession = (sessionId: string): boolean => {
    const existing = bySessionId.get(sessionId);
    bumpGeneration(sessionId);
    if (!existing) {
      return false;
    }
    bySessionId.delete(sessionId);
    byToken.delete(existing.token);
    return true;
  };

  return {
    issueSessionToken(botId: string, sessionId: string, owner?: number): IssuedBotSessionToken {
      const existing = bySessionId.get(sessionId);
      if (existing && existing.botId === botId && existing.owner === owner) {
        return existing;
      }

      if (existing) {
        bySessionId.delete(sessionId);
        byToken.delete(existing.token);
      }

      const generation = bumpGeneration(sessionId);
      const issued: IssuedBotSessionToken = {
        ...(owner ? { owner } : {}),
        token: randomBytes(32).toString('hex'),
        botId,
        sessionId,
        generation,
      };
      bySessionId.set(sessionId, issued);
      byToken.set(issued.token, issued);
      return issued;
    },

    resolveToken(authorizationHeader: string | undefined): BotSessionTokenClaims | null {
      const token = parseBearerToken(authorizationHeader);
      if (!token) {
        return null;
      }
      const record = byToken.get(token);
      if (!record) {
        return null;
      }
      // Double-check session pointer & generation match so stale tokens never pass.
      const current = bySessionId.get(record.sessionId);
      if (!current || current.token !== token || current.generation !== record.generation) {
        return null;
      }
      return {
        botId: record.botId,
        sessionId: record.sessionId,
        generation: record.generation,
      };
    },

    revokeSessionToken(sessionId: string): boolean {
      return revokeOneSession(sessionId);
    },

    revokeBotTokens(botId: string): number {
      const targetSessions: string[] = [];
      for (const entry of bySessionId.values()) {
        if (entry.botId === botId) {
          targetSessions.push(entry.sessionId);
        }
      }
      let revoked = 0;
      for (const sessionId of targetSessions) {
        if (revokeOneSession(sessionId)) {
          revoked += 1;
        }
      }
      return revoked;
    },

    getSessionGeneration(sessionId: string): number {
      return generationBySessionId.get(sessionId) ?? 0;
    },

    clearAll(): void {
      byToken.clear();
      bySessionId.clear();
      generationBySessionId.clear();
    },
  };
}

export const botAuthService = createBotAuthService();

/**
 * Transport-layer principal resolution and ephemeral in-memory session tokens
 * for chat-side coordinator sessions.
 *
 * Tokens never enter prompts, tool arguments, transcripts, WS frames, or logs.
 *
 * Consumers: `execution.routes.ts`, `execution.module.ts`, and `server/index.ts`.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { sessionsDb } from '@/modules/database/index.js';

import { getExecutionSettings, permissionModeSchema } from './execution-settings.service.js';
import type { ExecutionCaller } from './execution-kernel.service.js';

const TOKEN_LIFETIME_MS = 60 * 60 * 1000;

type CoordinatorTokenEntry = {
  userId: number | null;
  coordinatorSessionId: string;
  projectPath: string;
  depth: number;
  generation: number;
  issuedAt: number;
};

const sessionTokens = new Map<string, CoordinatorTokenEntry>();
const tokenBySession = new Map<string, { token: string; generation: number }>();
let generationCounter = 0;

/** Derives a stable, non-reversible principal key fingerprint from an external Bearer token. */
export function buildExternalPrincipalKey(token: string): string {
  const digest = createHash('sha256').update(token).digest('hex').slice(0, 16);
  return `external:${digest}`;
}

/** Issues or returns an ephemeral in-memory MCP token bound to one depth-0 coordinator session. */
export function issueCoordinatorToken(input: {
  userId: number | null;
  coordinatorSessionId: string;
  projectPath: string;
  depth?: number;
}): { token: string; generation: number } | null {
  const depth = input.depth ?? 0;
  if (depth > 0) {
    return null;
  }
  const existing = tokenBySession.get(input.coordinatorSessionId);
  if (existing) {
    const entry = sessionTokens.get(existing.token);
    if (entry?.userId === input.userId && entry.projectPath === input.projectPath && Date.now() - entry.issuedAt < TOKEN_LIFETIME_MS) return existing;
    revokeCoordinatorToken(input.coordinatorSessionId);
  }
  const token = randomBytes(32).toString('base64url');
  const generation = ++generationCounter;
  sessionTokens.set(token, {
    userId: input.userId,
    coordinatorSessionId: input.coordinatorSessionId,
    projectPath: input.projectPath,
    depth: 0,
    generation,
    issuedAt: Date.now(),
  });
  const record = { token, generation };
  tokenBySession.set(input.coordinatorSessionId, record);
  return record;
}

/** Revokes an ephemeral coordinator token when a session ends or is deleted. */
export function revokeCoordinatorToken(coordinatorSessionId: string): void {
  const existing = tokenBySession.get(coordinatorSessionId);
  if (!existing) return;
  tokenBySession.delete(coordinatorSessionId);
  sessionTokens.delete(existing.token);
}

/** Resolves an Authorization header strictly into an unforgeable `ExecutionCaller`. */
export function resolveMcpCaller(input: {
  authorizationHeader: string | undefined;
  externalToken: string | undefined;
  externalRoots: string[];
  defaultUserId: () => number | null;
}): ExecutionCaller | null {
  const header = input.authorizationHeader ?? '';
  if (!header.startsWith('Bearer ')) {
    return null;
  }
  const presented = header.slice('Bearer '.length).trim();
  if (!presented) {
    return null;
  }

  // 1) Check external static Bearer token (constant-time compare).
  if (input.externalToken && input.externalToken.length >= 32) {
    const actual = Buffer.from(presented);
    const expected = Buffer.from(input.externalToken);
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
      return {
        principalKey: buildExternalPrincipalKey(input.externalToken),
        callerType: 'external',
        userId: input.defaultUserId(),
        allowedRoots: input.externalRoots,
      };
    }
  }

  // 2) Check ephemeral in-memory coordinator session token.
  const entry = sessionTokens.get(presented);
  if (entry) {
    const row = sessionsDb.getSessionById(entry.coordinatorSessionId);
    const settings = getExecutionSettings();
    if (!row || row.isArchived || Date.now() - entry.issuedAt >= TOKEN_LIFETIME_MS
      || !settings.enabled || row.project_path !== entry.projectPath || !permissionModeSchema.safeParse(row.permission_mode ?? 'default').success) {
      revokeCoordinatorToken(entry.coordinatorSessionId);
      return null;
    }
    return {
      principalKey: `session:${entry.coordinatorSessionId}`,
      callerType: 'session',
      userId: entry.userId,
      coordinatorSessionId: entry.coordinatorSessionId,
      coordinatorPermissionMode: row.permission_mode ?? 'default',
      projectPath: entry.projectPath,
      depth: entry.depth,
    };
  }

  return null;
}

/** Settings route revokes all resident credentials when orchestration is disabled. */
export function revokeAllCoordinatorTokens(): void {
  sessionTokens.clear();
  tokenBySession.clear();
}

/** Execution module renews only active, still-authorized turns, independently of tool traffic. */
export function renewCoordinatorTokens(busy: (id: string) => boolean): void {
  if (!sessionTokens.size) return;
  if (!getExecutionSettings().enabled) return revokeAllCoordinatorTokens();
  for (const entry of sessionTokens.values()) {
    const id = entry.coordinatorSessionId;
    const row = sessionsDb.getSessionById(id);
    if (!row || row.isArchived || row.project_path !== entry.projectPath
        || tokenBySession.get(id)?.generation !== entry.generation
        || Date.now() - entry.issuedAt >= TOKEN_LIFETIME_MS
        || !permissionModeSchema.safeParse(row.permission_mode ?? 'default').success) {
      revokeCoordinatorToken(id);
    } else if (busy(id)) entry.issuedAt = Date.now();
  }
}

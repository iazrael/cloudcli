import type { SessionTitleSource } from '@/shared/types.js';
import { decideSessionTitle, isPlaceholderSessionTitle } from '@/shared/utils.js';

/**
 * Shared title metadata returned by provider synchronizers.
 *
 * All writes converge on `decideSessionTitle()` / `sessionsDb.applySessionTitle()`
 * using the canonical precedence order:
 * `placeholder < content < engine < ai < engine_user < user`.
 */
export type DerivedSessionTitle = {
  /** Best title visible right now; null when the engine offers none. */
  name: string | null;
  /** True when the engine generated the title itself (its own naming). */
  generated: boolean;
  /** Explicit ownership source; inferred from `generated` when omitted. */
  source?: SessionTitleSource;
};

/**
 * Resolves the canonical `SessionTitleSource` for a `DerivedSessionTitle`.
 * Consumed by `SqliteSessionSynchronizer` and provider synchronizer tests.
 */
export function resolveDerivedTitleSource(derived: DerivedSessionTitle): SessionTitleSource {
  if (!derived.name || isPlaceholderSessionTitle(derived.name)) {
    return 'placeholder';
  }
  return derived.source ?? (derived.generated ? 'engine' : 'content');
}

export function resolveSessionTitle(input: {
  nameLocked: boolean;
  isBotSession?: boolean;
  existingName: string | null | undefined;
  existingSource?: SessionTitleSource | null;
  fallbackTitle: string;
  derived: DerivedSessionTitle;
}): string | null {
  const existingName = input.existingName ?? null;
  const currentSource: SessionTitleSource = input.nameLocked
    ? 'user'
    : (input.existingSource ?? (isPlaceholderSessionTitle(existingName) ? 'placeholder' : 'engine'));

  if (input.nameLocked) {
    return existingName;
  }

  const candidateName = input.derived.name ?? input.fallbackTitle;
  const candidateSource = input.derived.name
    ? resolveDerivedTitleSource(input.derived)
    : 'placeholder';

  const decision = decideSessionTitle({
    currentName: existingName,
    currentSource,
    candidateName,
    candidateSource,
    isBotSession: input.isBotSession,
  });

  if (decision.action === 'applied') {
    return decision.nextName;
  }
  return existingName ?? input.fallbackTitle;
}

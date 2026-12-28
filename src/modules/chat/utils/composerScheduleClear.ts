/**
 * Whether a finished schedule round trip may clear the composer: only the
 * scope the text was scheduled from (or the brand-new session created for it)
 * may be cleared, and only while it still holds exactly that text. Both texts
 * compare trim-normalized because scheduling submits the trimmed content —
 * trailing whitespace the user left behind is still ours to clear, not newer typing.
 */
export function shouldClearComposerAfterSchedule(scope: {
  scopeAtSubmit: string | null;
  scopeNow: string | null;
  targetSessionId?: string | null;
  composerText: string;
  scheduledText: string;
}): boolean {
  const matchesOwnerScope = scope.scopeNow === scope.scopeAtSubmit
    || (Boolean(scope.targetSessionId) && scope.scopeNow === scope.targetSessionId);
  return matchesOwnerScope && scope.composerText.trim() === scope.scheduledText;
}

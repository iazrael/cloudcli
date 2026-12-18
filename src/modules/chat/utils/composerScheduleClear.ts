/**
 * Whether a finished schedule round trip may clear the composer: only the
 * scope the text was scheduled from may be cleared, and only while it still
 * holds exactly that text. Both texts compare trim-normalized because
 * scheduling submits the trimmed content — trailing whitespace the user
 * left behind is still ours to clear, not newer typing.
 */
export function shouldClearComposerAfterSchedule(scope: {
  scopeAtSubmit: string | null;
  scopeNow: string | null;
  composerText: string;
  scheduledText: string;
}): boolean {
  return scope.scopeNow === scope.scopeAtSubmit && scope.composerText.trim() === scope.scheduledText;
}

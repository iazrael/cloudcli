/** Display-only metadata lifetime shared by Codex, Antigravity and its passive ACP plan. */
export const ACCOUNT_DETAILS_TTL_MS = 24 * 60 * 60_000;

type Details = { email?: string; plan?: string; expiresAt?: number };

/**
 * One slot per provider instance. Never caches credentials, login decisions or failed lookups.
 * Consumers: `codex-auth.provider.ts`, `antigravity-auth.provider.ts`, and provider auth tests.
 */
export class AccountDetailsCache {
  private entry?: { scope: string; result: Promise<Details>; expiresAt?: number };

  /** A logout or changed identity also invalidates any pending completion. */
  invalidateUnless(scope: string | null): void {
    if (this.entry?.scope !== scope) this.entry = undefined;
  }

  async read(scope: string | null, load: () => Promise<Details>): Promise<Details> {
    this.invalidateUnless(scope);
    if (!scope) return load();
    if (this.entry && (!this.entry.expiresAt || this.entry.expiresAt > Date.now())) {
      return this.entry.result;
    }
    const entry: NonNullable<AccountDetailsCache['entry']> = {
      scope,
      result: load().then(details => {
        if (entry !== this.entry || (!details.email && !details.plan)) return {};
        entry.expiresAt = Date.now() + ACCOUNT_DETAILS_TTL_MS;
        return { ...details, expiresAt: entry.expiresAt };
      }).finally(() => {
        if (entry === this.entry && !entry.expiresAt) this.entry = undefined;
      }),
    };
    this.entry = entry;
    return entry.result;
  }
}

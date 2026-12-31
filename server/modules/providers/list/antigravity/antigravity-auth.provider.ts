/**
 * Antigravity Auth Provider
 *
 * Implements IProviderAuth for the Antigravity CLI (agy).
 * Detects whether the CLI is installed and configured on the system.
 *
 * @module antigravity-auth.provider
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

import type { IProviderAuth } from '@/shared/interfaces.js';
import type { CliVersionProbe, ProviderAuthStatus, ProviderQuotaData } from '@/shared/types.js';
import { extractEmailFromJwt } from '@/shared/utils.js';

import { AccountDetailsCache } from '../../services/account-details-cache.js';

import { accountScope, readAntigravityAccountObservation } from './antigravity-account-observation.js';
import { hasStoredAntigravityCredential } from './antigravity-credential-store.js';
import { getAntigravityCliDataDirArgs, getAntigravityOauthTokenPath } from './antigravity-data-root.js';
import { getEngineVersion, tryResolveEnginePath } from './antigravity-engine-path.js';
import { fetchAntigravityQuota } from './antigravity-quota.provider.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';

/**
 * One credential record as found in the agy OAuth token file. The exact
 * schema is not stable across agy versions, so every field is optional and
 * callers must tolerate absence.
 */
type AntigravityTokenInfo = {
  accessToken: string | null;
  refreshToken: string | null;
  /** Epoch milliseconds when the access token expires, if the file says. */
  expiresAtMs: number | null;
  email: string | null;
};

/**
 * Reads the first string value for one of `keys` from a record.
 */
function readStringField(record: Record<string, unknown> | null, keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

/**
 * Reads the access-token expiry from common agy/gcloud-style fields.
 * Accepts ISO strings and epoch values in seconds or milliseconds.
 */
function readExpiryMs(record: Record<string, unknown> | null): number | null {
  if (!record) return null;
  for (const key of ['expiry', 'expires_at', 'expiry_time']) {
    const value = record[key];
    if (typeof value === 'string' && value) {
      const parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
    if (typeof value === 'number' && value > 0) {
      // Values below 10^12 are seconds-since-epoch, anything larger is ms.
      return value < 1e12 ? value * 1000 : value;
    }
  }
  return null;
}

/**
 * Extracts the account email from the token record, checking explicit email
 * fields first and then the `id_token` JWT payload, which Google-issued
 * tokens carry.
 */
function readEmail(record: Record<string, unknown> | null): string | null {
  const email = readStringField(record, ['email', 'account_email']);
  if (email) return email;

  const idToken = readStringField(record, ['id_token']);
  return extractEmailFromJwt(idToken);
}

/**
 * Parses the agy OAuth token file. The schema varies across agy versions —
 * some write the credential fields at the top level, some nest them under a
 * `token` key — so both shapes are probed.
 */
function parseTokenFile(raw: string): AntigravityTokenInfo {
  const buildInfo = (record: Record<string, unknown> | null): AntigravityTokenInfo => ({
    accessToken: readStringField(record, ['access_token']),
    refreshToken: readStringField(record, ['refresh_token']),
    expiresAtMs: readExpiryMs(record),
    email: readEmail(record),
  });

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const topLevel = buildInfo(parsed);
    const nested = buildInfo(typeof parsed.token === 'object' && parsed.token !== null
      ? parsed.token as Record<string, unknown>
      : null);

    return {
      accessToken: topLevel.accessToken ?? nested.accessToken,
      refreshToken: topLevel.refreshToken ?? nested.refreshToken,
      expiresAtMs: topLevel.expiresAtMs ?? nested.expiresAtMs,
      email: topLevel.email ?? nested.email,
    };
    } catch {
      // Unparseable content: report a present-but-opaque credential.
      return opaqueCredential();
    }
}

/**
 * Builds the credential shape for credentials that exist but whose details
 * this process cannot read.
 */
function opaqueCredential(): AntigravityTokenInfo {
  return {
    accessToken: null,
    refreshToken: null,
    expiresAtMs: null,
    email: null,
  };
}

/**
 * Reads and classifies the agy OAuth credential. Returns `null` only when agy
 * has no credentials anywhere (never logged in, or the stored credential was
 * removed too).
 *
 * The token file written by a completed `agy` login counts as authenticated;
 * so does a credential-store login (macOS keychain, Windows Credential
 * Manager, or the Linux desktop keyring) when the file is gone, because agy
 * silently refreshes from the store on its next run — and agy 1.5+ on Linux
 * writes the login there only, never to the token file. `installation_id` and
 * `settings.json` are created on first launch regardless of login state, so
 * they must never mark the provider as authenticated.
 */
function readAntigravityCredential(): AntigravityTokenInfo | null {
  const tokenFile = getAntigravityOauthTokenPath();
  if (fs.existsSync(tokenFile)) {
    try {
      return parseTokenFile(fs.readFileSync(tokenFile, 'utf8'));
    } catch {
      // Unreadable file: present-but-opaque, treated like an unparseable one.
      return opaqueCredential();
    }
  }

  if (hasStoredAntigravityCredential()) {
    // Store-only credentials are live but opaque: expiry and email stay
    // inside the item agy owns, and `isCredentialValid` treats an unknown
    // expiry as valid so an existing user is never locked out.
    return opaqueCredential();
  }

  return null;
}

/**
 * Decides whether a parsed credential still counts as logged in. An expired
 * access token only disqualifies the credential when no refresh token
 * exists — agy silently refreshes on the next run otherwise. Credentials
 * whose expiry cannot be determined stay authenticated (previous behavior),
 * so an unknown schema never locks an existing user out.
 */
function isCredentialValid(credential: AntigravityTokenInfo): boolean {
  if (credential.expiresAtMs === null) {
    return true;
  }
  if (credential.refreshToken) {
    return true;
  }
  return Date.now() < credential.expiresAtMs;
}

export class AntigravityProviderAuth implements IProviderAuth {
  private readonly details = new AccountDetailsCache();

  /**
   * CLI version card probe (GET /providers/cli/status). The engine resolver
   * already knows installation and version, so no extra subprocess runs here;
   * the eager background probe makes the version null for the first moments
   * after startup.
   *
   * Consumer: provider-cli.service.
   */
  checkInstalled(): CliVersionProbe {
    const enginePath = tryResolveEnginePath();
    if (!enginePath) {
      return { installed: false, exitCode: null, version: null };
    }
    return { installed: true, exitCode: 0, version: getEngineVersion() };
  }

  /**
   * Returns Antigravity CLI installation and authentication status.
   * Never throws errors for uninstalled/unauthenticated states.
   */
  async getStatus(): Promise<ProviderAuthStatus> {
    const enginePath = tryResolveEnginePath();

    if (!enginePath) {
      this.details.invalidateUnless(null);
      return {
        installed: false,
        provider: 'antigravity',
        authenticated: false,
        email: null,
        method: null,
        error: 'Antigravity CLI (agy) is not installed. Visit https://antigravity.google/docs to install it.',
        loginCommand: 'agy',
      };
    }

    const version = getEngineVersion();
    const credential = readAntigravityCredential();
    const locallyValid = credential !== null && isCredentialValid(credential);
    const observed = readAntigravityAccountObservation(enginePath);
    // A keychain-only observation already matched the item's modification date.
    // An unreadable or opaque token file has no attributable account.
    const evidence = (credential?.accessToken || credential?.refreshToken || !fs.existsSync(getAntigravityOauthTokenPath()))
      ? observed : undefined;
    // A successful handshake is scoped to the same stored credential
    // generation. Don't claim verification if the local credential expired.
    const antigravityAccount = evidence?.state === 'auth_required' || (locallyValid && evidence)
      ? evidence
      : { state: locallyValid ? 'stored' as const : 'unknown' as const };
    const authenticated = locallyValid && antigravityAccount.state !== 'auth_required';
    this.details.invalidateUnless(authenticated && !credential?.email ? accountScope(enginePath) : null);
    const expired = credential !== null && !isCredentialValid(credential);

    return {
      installed: true,
      provider: 'antigravity',
      installedVersion: version,
      authenticated,
      antigravityAccount,
      email: authenticated ? credential?.email ?? null : null,
      method: authenticated ? (version ? `Google Antigravity CLI ${version}` : 'Google OAuth') : null,
      error: authenticated
        ? undefined
        : (antigravityAccount.state === 'auth_required'
          ? 'Antigravity ACP requires login. Run `agy` in your terminal to log in again.'
          : expired
          ? 'Antigravity CLI login has expired. Run `agy` in your terminal to log in again.'
          : 'Antigravity CLI is not logged in. Run `agy` in your terminal to log in.'),
      loginCommand: 'agy',
    };
  }

  /** Settings fallback for logins whose local credential does not expose an email. */
  async getAccountDetails() {
    const engine = tryResolveEnginePath();
    if (!engine) {
      this.details.invalidateUnless(null);
      return {};
    }
    const scope = accountScope(engine);
    return this.details.read(scope, async () => {
      const { stdout } = await promisify(execFile)(
        engine, ['login', '--status', ...getAntigravityCliDataDirArgs()],
        { timeout: 5000, maxBuffer: 8192, windowsHide: true, encoding: 'utf8', env: buildAntigravitySubprocessEnv() },
      );
      const match = /^Signed in as ([^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+)(?: \(Google OAuth\))?\.?$/u.exec(stdout.trim());
      return match && scope === accountScope(engine) ? { email: match[1] } : {};
    });
  }

  /**
   * Reads account-level quota (5-hour and weekly limits) via the agy CLI.
   * Consumer: the provider token-usage service (GET /providers/quota).
   */
  async getQuota(options?: { forceRefresh?: boolean }): Promise<ProviderQuotaData | null> {
    return fetchAntigravityQuota(options);
  }
}

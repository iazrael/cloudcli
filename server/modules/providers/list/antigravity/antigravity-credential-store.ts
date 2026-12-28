/**
 * Antigravity Credential Store Probe
 *
 * Detects an agy login kept outside the OAuth token file, in the operating
 * system's credential store: the macOS login keychain (service `gemini`,
 * account `antigravity`), the Windows Credential Manager generic credential
 * (`gemini:antigravity`), or the Linux Secret Service item (attributes
 * `service=gemini`, `username=antigravity`) — all written by agy through the
 * Go keyring library.
 *
 * agy writes the token file on a completed login, but later refreshes can
 * update only the credential store — and a failed refresh can clear the file
 * while the stored copy stays valid — so the file alone under-reports
 * authenticated state and traps the UI in its login prompt.
 *
 * @module antigravity-credential-store
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';

/**
 * The macOS keychain addresses the agy credential as service + account;
 * Windows Credential Manager joins them into a single target name.
 */
const ANTIGRAVITY_KEYCHAIN_SERVICE = 'gemini';
const ANTIGRAVITY_KEYCHAIN_ACCOUNT = 'antigravity';
const ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET = `${ANTIGRAVITY_KEYCHAIN_SERVICE}:${ANTIGRAVITY_KEYCHAIN_ACCOUNT}`;

/**
 * Environment switch that disables every credential-store probe. Test suites
 * set it so a fixture tree stays the only credential source under test.
 */
const SKIP_CREDENTIAL_STORE_ENV = 'CLOUDCLI_ANTIGRAVITY_SKIP_CREDENTIAL_STORE';

/**
 * The pre-refactor probe honored these names. Keep accepting them so an
 * existing test harness or sandbox config does not silently start reading the
 * real keychain after upgrading.
 */
const LEGACY_SKIP_ENV_VARS = ['CLOUDCLI_SKIP_KEYCHAIN', 'CLOUDCLI_ANTIGRAVITY_SKIP_KEYCHAIN'];

/**
 * Runs one read-only credential-store query and returns its stdout. Injectable
 * so tests can exercise both platform probes on any machine.
 */
type CredentialStoreCommandRunner = (command: string, args: string[]) => string;

function runCredentialStoreCommand(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000,
    windowsHide: true,
  });
}

function macKeychainAttributes(run: CredentialStoreCommandRunner): string {
  return run('security', [
    'find-generic-password',
    '-s', ANTIGRAVITY_KEYCHAIN_SERVICE,
    '-a', ANTIGRAVITY_KEYCHAIN_ACCOUNT,
  ]);
}

function credentialStoreDisabled(): boolean {
  return process.env[SKIP_CREDENTIAL_STORE_ENV] === '1'
    || LEGACY_SKIP_ENV_VARS.some(name => process.env[name] === '1');
}

/** Account observations use only the macOS item's modification date, never its secret. */
export function antigravityKeychainGeneration(run: CredentialStoreCommandRunner = runCredentialStoreCommand): string | null {
  if (run === runCredentialStoreCommand && (credentialStoreDisabled() || process.platform !== 'darwin')) return null;
  try {
    return macKeychainAttributes(run).match(/"mdat"<timedate>=0x([0-9a-f]+)/i)?.[1] ?? null;
  } catch (error) {
    if ((error as { status?: number }).status !== 44) {
      console.warn('[Antigravity] Could not verify keychain modification date');
    }
    return null;
  }
}

/**
 * macOS login keychain: `security find-generic-password` exits non-zero when
 * the item is missing, so a successful run is the signal. `security` prints
 * item attributes only (never the password without `-w`), keeping the probe
 * read-only.
 *
 * Consumers: hasStoredAntigravityCredential; the antigravity test suite, which
 * injects a runner to pin both outcomes.
 */
export function hasMacKeychainCredential(run: CredentialStoreCommandRunner = runCredentialStoreCommand): boolean {
  try {
    macKeychainAttributes(run);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows Credential Manager: `cmdkey /list` always exits 0 — even when
 * nothing matches — so the serialized `target=gemini:antigravity` entry line is
 * the signal. The unfiltered listing is used on purpose: `cmdkey
 * /list:<target>` echoes the requested target in its header even when nothing
 * is stored, which would make a naive match always true.
 *
 * Consumers: hasStoredAntigravityCredential; the antigravity test suite, which
 * injects a runner to pin both outcomes.
 */
export function hasWindowsCredentialManagerCredential(
  run: CredentialStoreCommandRunner = runCredentialStoreCommand,
): boolean {
  try {
    const stdout = run('cmdkey', ['/list']);
    // Anchor the target to the end of its line: `target=gemini:antigravity-foo`
    // must not count as a login for `gemini:antigravity`.
    return stdout
      .toLowerCase()
      .split(/\r?\n/)
      .some((line) => line.trimEnd().endsWith(`target=${ANTIGRAVITY_WINDOWS_CREDENTIAL_TARGET}`));
  } catch {
    return false;
  }
}

/**
 * Session bus address for the Linux probe. It is passed to `gdbus` explicitly
 * instead of relying on the inherited environment: a server started by PM2 (or
 * a systemd user unit) may never have exported `DBUS_SESSION_BUS_ADDRESS` while
 * still owning the standard user bus under the runtime directory.
 */
function getSessionBusAddress(): string | null {
  const explicit = process.env.DBUS_SESSION_BUS_ADDRESS;
  if (explicit) return explicit;
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  // A D-Bus address is always a POSIX path, whatever platform builds it.
  return runtimeDir ? `unix:path=${path.posix.join(runtimeDir, 'bus')}` : null;
}

/**
 * Linux Secret Service: agy 1.5+ writes the login through the Go keyring
 * library into the desktop keyring as a generic item with attributes
 * `service=gemini`, `username=antigravity`, and no longer creates
 * `antigravity-oauth-token` in the data root. `gdbus` (glib2) is used because
 * it ships with both GNOME and KDE desktops, unlike `secret-tool`.
 *
 * `SearchItems` returns the unlocked and the locked matches; a path in either
 * list means the credential exists (an unknown lock state must not read as
 * logged out). A missing address, missing `gdbus`, or an unreachable bus all
 * yield false, which is the previous headless-server behavior.
 *
 * Consumers: hasStoredAntigravityCredential; the antigravity test suite, which
 * injects a runner to pin both outcomes.
 */
export function hasLinuxSecretServiceCredential(
  run: CredentialStoreCommandRunner = runCredentialStoreCommand,
): boolean {
  const address = getSessionBusAddress();
  if (!address) return false;
  try {
    const stdout = run('gdbus', [
      'call',
      '--address', address,
      '--dest', 'org.freedesktop.secrets',
      '--object-path', '/org/freedesktop/secrets',
      '--method', 'org.freedesktop.Secret.Service.SearchItems',
      `{'service': '${ANTIGRAVITY_KEYCHAIN_SERVICE}', 'username': '${ANTIGRAVITY_KEYCHAIN_ACCOUNT}'}`,
    ]);
    // `([objectpath '/org/freedesktop/secrets/collection/login/10'], @ao [])`
    // when found; `(@ao [], @ao [])` when the attributes match nothing.
    return /objectpath\s+'[^']+'/.test(stdout);
  } catch {
    return false;
  }
}

/**
 * Detects whether agy has login credentials in the current platform's
 * credential store: the macOS keychain, the Windows Credential Manager, or the
 * Linux desktop keyring (Secret Service). Set
 * `CLOUDCLI_ANTIGRAVITY_SKIP_CREDENTIAL_STORE=1` to force a negative result
 * (test isolation).
 *
 * Consumers: AntigravityProviderAuth, as the credential fallback when the
 * OAuth token file is absent.
 */
export function hasStoredAntigravityCredential(): boolean {
  if (credentialStoreDisabled()) {
    return false;
  }
  if (process.platform === 'darwin') {
    return hasMacKeychainCredential();
  }
  if (process.platform === 'win32') {
    return hasWindowsCredentialManagerCredential();
  }
  if (process.platform === 'linux') {
    return hasLinuxSecretServiceCredential();
  }
  return false;
}

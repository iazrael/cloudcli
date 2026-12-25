/**
 * Isolated credential storage for Bot IM channel connections.
 *
 * Security invariants:
 * - File mode stores credentials in `<dataDir>/im-credentials.json` (dir `0700`,
 *   file `0600`) using atomic same-directory temp file + `fsyncSync` + `renameSync`.
 * - In-memory database mode (`:memory:`) uses a pure in-memory store so tests never
 *   write `./im-credentials.json` into the workspace root.
 * - Read-only `env:VAR_NAME` references are restricted to an explicit prefix allowlist
 *   (`CLOUDCLI_IM_*`, `SLACK_*`) so arbitrary secrets like `JWT_SECRET` cannot be read.
 *
 * Consumers: `server/modules/im-channels/` services and tests.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getDatabasePath, isInMemoryDatabasePath } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

export type SlackCredentialInput = {
  /** Plaintext `xoxb-...` token or `env:SLACK_...` / `env:CLOUDCLI_IM_...` reference. */
  botToken: string;
  /** Plaintext `xapp-...` Socket Mode token or `env:SLACK_...` / `env:CLOUDCLI_IM_...` reference. */
  appToken: string;
  /** Optional signing secret (not required for pure Socket Mode, defaulted internally if omitted). */
  signingSecret?: string;
};

export type ResolvedSlackCredentials = {
  botToken: string;
  appToken: string;
  signingSecret: string;
};

type StoredSlackCredentialEntry = {
  platform: 'slack';
  botToken: string;
  appToken: string;
  signingSecret?: string;
  updatedAt: string;
};

/** Verified self-login result consumed by the Weixin transport. Never construct from client-submitted identity data. */
export type WeixinCredentials = { accountId: string; ownerId: string; token: string; baseUrl: string };

type StoredCredentialEntry = StoredSlackCredentialEntry | (WeixinCredentials & {platform: 'weixin'; updatedAt: string});

type CredentialsFilePayload = {
  version: 1;
  entries: Record<string, StoredCredentialEntry>;
};

const ALLOWED_ENV_REF_PATTERN = /^env:(CLOUDCLI_IM_|SLACK_)[A-Z0-9_]{1,64}$/;

function isEnvRef(value: string): boolean {
  return value.startsWith('env:');
}

function validateSecretOrEnvRef(value: string, fieldLabel: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AppError(`${fieldLabel} is required.`, {
      code: 'IM_CREDENTIAL_REQUIRED',
      statusCode: 400,
    });
  }
  if (isEnvRef(trimmed) && !ALLOWED_ENV_REF_PATTERN.test(trimmed)) {
    throw new AppError(
      `Invalid environment reference for ${fieldLabel}. Only CLOUDCLI_IM_* and SLACK_* prefixes are permitted.`,
      {
        code: 'IM_INVALID_ENV_REF',
        statusCode: 400,
      },
    );
  }
  return trimmed;
}

function resolveSecretValue(stored: string, fieldLabel: string): string {
  if (!isEnvRef(stored)) {
    return stored;
  }
  if (!ALLOWED_ENV_REF_PATTERN.test(stored)) {
    throw new AppError(`Disallowed environment reference for ${fieldLabel}.`, {
      code: 'IM_INVALID_ENV_REF',
      statusCode: 400,
    });
  }
  const envName = stored.slice('env:'.length);
  const resolved = process.env[envName]?.trim();
  if (!resolved) {
    throw new AppError(`Environment variable "${envName}" for ${fieldLabel} is not set or empty.`, {
      code: 'IM_ENV_CREDENTIAL_MISSING',
      statusCode: 400,
    });
  }
  return resolved;
}

function maskSingleSecret(value: string): string {
  const trimmed = value.trim();
  if (isEnvRef(trimmed)) {
    return trimmed;
  }
  if (trimmed.length <= 8) {
    return '****';
  }
  return `${trimmed.slice(0, 5)}…${trimmed.slice(-4)}`;
}

/** Formats a safe masked summary for Slack bot + app tokens without exposing plaintext. */
export function maskSlackCredentials(input: { botToken: string; appToken: string }): string {
  return `bot:${maskSingleSecret(input.botToken)} | app:${maskSingleSecret(input.appToken)}`;
}

/**
 * Creates the IM credential store service.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImCredentialsService(options: {
  /** Explicit credentials file path override (for file-mode unit tests). */
  filePath?: string;
} = {}) {
  const memoryEntries = new Map<string, StoredCredentialEntry>();

  const resolveFilePath = (): string | null => {
    if (options.filePath) {
      return isInMemoryDatabasePath(options.filePath) ? null : options.filePath;
    }
    const authDbPath = getDatabasePath();
    if (isInMemoryDatabasePath(authDbPath)) {
      return null;
    }
    return path.join(path.dirname(authDbPath), 'im-credentials.json');
  };

  const readFileEntries = (filePath: string): Record<string, StoredCredentialEntry> => {
    if (!fs.existsSync(filePath)) {
      return {};
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CredentialsFilePayload>;
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
      throw new AppError('IM credentials file is malformed.', {
        code: 'IM_CREDENTIALS_CORRUPT',
        statusCode: 500,
      });
    }
    return parsed.entries;
  };

  const writeFileEntriesAtomic = (
    filePath: string,
    entries: Record<string, StoredCredentialEntry>,
  ): void => {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      console.warn('[IM] Cannot restrict credential directory permissions.');
    }
    const tempPath = path.join(dir, `.im-credentials.${process.pid}.${randomUUID()}.tmp`);
    const payload: CredentialsFilePayload = { version: 1, entries };
    const serialized = `${JSON.stringify(payload, null, 2)}\n`;
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      console.warn('[IM] Cannot restrict credential file permissions.');
    }
  };

  return {
    getResolvedFilePath(): string | null {
      return resolveFilePath();
    },

    saveWeixinCredentials(input: WeixinCredentials): { credentialRef: string; credentialMask: string } {
      if (![input.accountId, input.ownerId, input.token, input.baseUrl].every(s => typeof s === 'string' && s.trim())) {
        throw new AppError('Incomplete verified Weixin self-login.', { code: 'IM_INVALID_WEIXIN_LOGIN', statusCode: 400 });
      }
      const filePath = resolveFilePath();
      // POSIX chmod cannot ensure a private Windows ACL. Never silently persist a real token there.
      if (filePath !== null && process.platform === 'win32') {
        throw new AppError('Weixin credential storage needs a protected Windows store.', { code: 'IM_WEIXIN_STORE_UNSUPPORTED', statusCode: 400 });
      }
      const credentialRef = `cred_${randomUUID()}`;
      const entry: StoredCredentialEntry = { platform: 'weixin', accountId: input.accountId,
        ownerId: input.ownerId, token: input.token, baseUrl: input.baseUrl, updatedAt: new Date().toISOString() };
      if (filePath === null) memoryEntries.set(credentialRef, entry);
      else writeFileEntriesAtomic(filePath, { ...readFileEntries(filePath), [credentialRef]: entry });
      return { credentialRef, credentialMask: '微信授权（已隐藏）' };
    },

    resolveWeixinCredentials(credentialRef: string): WeixinCredentials {
      const filePath = resolveFilePath();
      const entry = filePath === null ? memoryEntries.get(credentialRef) : readFileEntries(filePath)[credentialRef];
      if (entry?.platform !== 'weixin') {
        throw new AppError('Weixin credentials unavailable.', { code: 'IM_CREDENTIALS_NOT_FOUND', statusCode: 404 });
      }
      return { accountId: entry.accountId, ownerId: entry.ownerId, token: entry.token, baseUrl: entry.baseUrl };
    },

    saveSlackCredentials(
      input: SlackCredentialInput,
      existingCredentialRef?: string,
    ): { credentialRef: string; credentialMask: string } {
      const botToken = validateSecretOrEnvRef(input.botToken, 'botToken');
      const appToken = validateSecretOrEnvRef(input.appToken, 'appToken');
      const signingSecret = input.signingSecret?.trim()
        ? validateSecretOrEnvRef(input.signingSecret, 'signingSecret')
        : undefined;

      const credentialRef = existingCredentialRef?.trim() || `cred_${randomUUID()}`;
      const entry: StoredSlackCredentialEntry = {
        platform: 'slack',
        botToken,
        appToken,
        ...(signingSecret ? { signingSecret } : {}),
        updatedAt: new Date().toISOString(),
      };

      const filePath = resolveFilePath();
      if (filePath === null) {
        memoryEntries.set(credentialRef, entry);
      } else {
        const all = readFileEntries(filePath);
        all[credentialRef] = entry;
        writeFileEntriesAtomic(filePath, all);
      }

      return {
        credentialRef,
        credentialMask: maskSlackCredentials({ botToken, appToken }),
      };
    },

    resolveSlackCredentials(credentialRef: string): ResolvedSlackCredentials {
      const filePath = resolveFilePath();
      const entry = filePath === null
        ? memoryEntries.get(credentialRef)
        : readFileEntries(filePath)[credentialRef];
      if (entry?.platform !== 'slack') {
        throw new AppError(`Credentials "${credentialRef}" not found.`, {
          code: 'IM_CREDENTIALS_NOT_FOUND',
          statusCode: 404,
        });
      }
      return {
        botToken: resolveSecretValue(entry.botToken, 'botToken'),
        appToken: resolveSecretValue(entry.appToken, 'appToken'),
        signingSecret: entry.signingSecret
          ? resolveSecretValue(entry.signingSecret, 'signingSecret')
          : 'socket-mode-unused',
      };
    },

    resolveDraftSlackCredentials(input: SlackCredentialInput): ResolvedSlackCredentials {
      const botToken = validateSecretOrEnvRef(input.botToken, 'botToken');
      const appToken = validateSecretOrEnvRef(input.appToken, 'appToken');
      const signingSecret = input.signingSecret?.trim()
        ? validateSecretOrEnvRef(input.signingSecret, 'signingSecret')
        : undefined;
      return {
        botToken: resolveSecretValue(botToken, 'botToken'),
        appToken: resolveSecretValue(appToken, 'appToken'),
        signingSecret: signingSecret
          ? resolveSecretValue(signingSecret, 'signingSecret')
          : 'socket-mode-unused',
      };
    },

    deleteCredentials(credentialRef: string): void {
      const filePath = resolveFilePath();
      if (filePath === null) {
        memoryEntries.delete(credentialRef);
        return;
      }
      if (!fs.existsSync(filePath)) {
        return;
      }
      const all = readFileEntries(filePath);
      if (credentialRef in all) {
        delete all[credentialRef];
        writeFileEntriesAtomic(filePath, all);
      }
    },

    clearInMemory(): void {
      memoryEntries.clear();
    },
  };
}

export type ImCredentialsService = ReturnType<typeof createImCredentialsService>;

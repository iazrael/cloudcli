/**
 * Persistent global schedule settings for periodic Bot memory dreaming
 * (`app_config` key `bot_dream_settings`).
 *
 * Controls whether automatic dreaming is enabled and which local wall-clock
 * window (`windowStart`–`windowEnd`, `HH:MM` 24-hour format, supporting overnight
 * wrap such as `23:00`–`02:00`) is allowed to launch background dreaming runs.
 *
 * Consumers: `bot-memory-dream.service.ts`, `bots.routes.ts`, and backend tests.
 */

import { appConfigDb } from '@/modules/database/index.js';
import type {
  BotDreamSettingsView,
  UpdateBotDreamSettingsInput,
} from '@/shared/types.js';
import { AppError, getErrorCode } from '@/shared/utils.js';

const SETTINGS_KEY = 'bot_dream_settings';
const WALL_CLOCK_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

const DEFAULT_SETTINGS: BotDreamSettingsView = {
  enabled: false,
  windowStart: '04:00',
  windowEnd: '06:00',
};

function parseWallClockMinutes(raw: unknown): number | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = WALL_CLOCK_REGEX.exec(raw.trim());
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return Number.parseInt(match[1], 10) * 60 + Number.parseInt(match[2], 10);
}

function readStoredSettings(): BotDreamSettingsView | null {
  let raw: string | null = null;
  try {
    raw = appConfigDb.get(SETTINGS_KEY);
  } catch (error) {
    console.warn('[BotDream] Cannot read dream settings, using defaults.', getErrorCode(error));
    return null;
  }
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const enabled = typeof parsed?.enabled === 'boolean' ? parsed.enabled : DEFAULT_SETTINGS.enabled;
    const windowStart = typeof parsed?.windowStart === 'string' ? parsed.windowStart.trim() : '';
    const windowEnd = typeof parsed?.windowEnd === 'string' ? parsed.windowEnd.trim() : '';
    const startMins = parseWallClockMinutes(windowStart);
    const endMins = parseWallClockMinutes(windowEnd);
    if (startMins === null || endMins === null || startMins === endMins) {
      console.warn('[BotDream] Invalid persisted dream window, using defaults.');
      return { ...DEFAULT_SETTINGS, enabled };
    }
    return {
      enabled,
      windowStart,
      windowEnd,
    };
  } catch {
    console.warn('[BotDream] Invalid dream settings JSON, using defaults.');
    return null;
  }
}

/**
 * Returns the effective global Bot memory dreaming settings.
 * Consumers: `bot-memory-dream.service.ts`, `bots.routes.ts`, and tests.
 */
export function getBotDreamSettingsView(): BotDreamSettingsView {
  return readStoredSettings() ?? { ...DEFAULT_SETTINGS };
}

/**
 * Validates and persists global Bot memory dreaming settings in `app_config`.
 * Consumers: `bots.routes.ts` and tests.
 */
export function updateBotDreamSettings(
  input: UpdateBotDreamSettingsInput,
): BotDreamSettingsView {
  const windowStart = typeof input.windowStart === 'string' ? input.windowStart.trim() : '';
  const windowEnd = typeof input.windowEnd === 'string' ? input.windowEnd.trim() : '';
  const startMins = parseWallClockMinutes(windowStart);
  const endMins = parseWallClockMinutes(windowEnd);

  if (startMins === null || endMins === null) {
    throw new AppError('windowStart and windowEnd must use 24-hour HH:MM format (00:00–23:59).', {
      code: 'INVALID_BOT_DREAM_SETTINGS',
      statusCode: 400,
    });
  }
  if (startMins === endMins) {
    throw new AppError('windowStart and windowEnd cannot be identical.', {
      code: 'INVALID_BOT_DREAM_SETTINGS',
      statusCode: 400,
    });
  }

  const next: BotDreamSettingsView = {
    enabled: Boolean(input.enabled),
    windowStart,
    windowEnd,
  };
  appConfigDb.set(SETTINGS_KEY, JSON.stringify(next));
  return { ...next };
}

/**
 * Clears saved Bot memory dreaming settings back to defaults (`enabled: false`, `04:00`–`06:00`).
 * Consumers: `bots.routes.ts` and tests.
 */
export function resetBotDreamSettings(): BotDreamSettingsView {
  appConfigDb.remove(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS };
}

/**
 * Returns true when `date`'s local wall-clock time falls within `[windowStart, windowEnd)`,
 * supporting overnight windows where `windowStart > windowEnd` (e.g. `23:00`–`02:00`).
 * Consumers: `bot-memory-dream.service.ts` and tests.
 */
export function isTimeWithinDreamWindow(
  date: Date,
  settings: Pick<BotDreamSettingsView, 'windowStart' | 'windowEnd'>,
): boolean {
  const startMins = parseWallClockMinutes(settings.windowStart);
  const endMins = parseWallClockMinutes(settings.windowEnd);
  if (startMins === null || endMins === null || startMins === endMins) {
    return false;
  }
  const nowMins = date.getHours() * 60 + date.getMinutes();
  if (startMins < endMins) {
    return nowMins >= startMins && nowMins < endMins;
  }
  return nowMins >= startMins || nowMins < endMins;
}

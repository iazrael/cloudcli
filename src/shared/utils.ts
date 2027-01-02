import type { i18n as I18n } from 'i18next';
import { clsx, type ClassValue } from 'clsx';
import { defaultUrlTransform } from 'react-markdown';
import { twMerge } from 'tailwind-merge';

import { BOT_COORDINATOR_PROVIDERS, ESCAPE_LAYER_SELECTOR, PLUGIN_TRANSLATION_KEYS } from '@/shared/constants';
import { PROVIDER_FALLBACK_CATALOG } from '@/shared/providerCatalogFallback';
import type {
  BotCoordinatorProvider,
  ChatAttachment,
  LLMProvider,
  ProviderModelsDefinition,
  Plugin,
  Project,
  ProjectSession,
  ProviderModelOption,
  QuickSettingsTab,
  ShellLaunchMode,
  SlashCommand,
} from '@/shared/types';

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

/** Detects whether the app runs inside an installed standalone PWA shell (standard display-mode, iOS navigator.standalone, or Android TWA). */
export const getIsPWA = (): boolean => {
  if (typeof window === 'undefined') {
    return false;
  }

  const navigatorWithStandalone = window.navigator as (Navigator & { standalone?: boolean }) | undefined;

  return (
    window.matchMedia?.('(display-mode: standalone)')?.matches === true ||
    Boolean(navigatorWithStandalone?.standalone) ||
    (typeof document !== 'undefined' && document.referrer.includes('android-app://'))
  );
};

/**
 * Detects iOS and iPadOS devices, including iPad desktop-mode Safari (`MacIntel` with touch points).
 * Used by chat's `useVoiceInput` and `ChatComposer` for iOS WebKit audio and PWA permission handling.
 */
export const isIosDevice = (): boolean => {
  if (typeof navigator === 'undefined') {
    return false;
  }
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent || '')) {
    return true;
  }
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
};

//----------------- STORED OUTPUT REFERENCES ------------
/** Chat output previews and export builders recognize only content-addressed display assets. */
export function collectStoredOutputAssets(content: string): string[] {
  return [...new Set(content.match(/\/api\/assets\/(?:images\/inline-[a-f0-9]{64}\.(?:png|jpg|gif|webp|svg)|files\/output-[a-f0-9]{64}\.txt)/g) ?? [])];
}

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined') {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- NOTIFICATION SOUND ------------

/** localStorage key holding the user's completion-sound preference. Private to the sound helpers. */
const NOTIFICATION_SOUND_ENABLED_STORAGE_KEY = 'notificationSoundEnabled';

/** Idle delay after scheduling the 290ms two-tone chime before closing the AudioContext so iOS PWAs never suspend with a live audio session. */
const NOTIFICATION_AUDIO_IDLE_CLOSE_MS = 600;

/**
 * Upper bound for waiting on `AudioContext.resume()` so a hung resume never leaks an open audio handle.
 * Must stay above `SPOKEN_NAME_LATE_LIMIT_MS` (2000ms) so delayed-resume speech suppression still observes the wait.
 */
const NOTIFICATION_AUDIO_RESUME_TIMEOUT_MS = 2500;

/** Lazily created and reused within a short burst, then closed once idle. */
let audioContext: AudioContext | null = null;

/** Pending idle-close timer for the shared notification AudioContext. */
let audioContextCloseTimer: ReturnType<typeof setTimeout> | null = null;

/** Guards one-time registration of page-background teardown listeners for notification audio. */
let notificationAudioLifecycleBound = false;

/** Tracks active microphone capture so notification audio never steals the OS/WebKit audio session mid-dictation. */
let voiceCaptureActive = false;

/** Marks whether live microphone capture is active; used by `useVoiceInput` to suppress competing notification playback. */
export const setVoiceCaptureActive = (active: boolean): void => {
  voiceCaptureActive = active;
};

/** Reports whether live microphone capture currently owns the page's audio session. */
export const isVoiceCaptureActive = (): boolean => voiceCaptureActive;

const clearNotificationAudioCloseTimer = (): void => {
  if (audioContextCloseTimer !== null) {
    clearTimeout(audioContextCloseTimer);
    audioContextCloseTimer = null;
  }
};

/** Closes and releases the shared notification AudioContext before background suspension or iOS `PlayAndRecord` capture. */
export const closeNotificationAudioContext = (): void => {
  clearNotificationAudioCloseTimer();
  const ctx = audioContext;
  audioContext = null;
  if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') {
    void Promise.resolve(ctx.close()).catch(() => {
      console.warn('Unable to close notification audio context');
    });
  }
};

const scheduleNotificationAudioClose = (context: AudioContext): void => {
  clearNotificationAudioCloseTimer();
  audioContextCloseTimer = setTimeout(() => {
    audioContextCloseTimer = null;
    if (audioContext === context) {
      closeNotificationAudioContext();
    }
  }, NOTIFICATION_AUDIO_IDLE_CLOSE_MS);
};

const ensureNotificationAudioLifecycleListeners = (): void => {
  if (notificationAudioLifecycleBound || typeof window === 'undefined') {
    return;
  }
  notificationAudioLifecycleBound = true;
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') {
        closeNotificationAudioContext();
      }
    });
  }
  window.addEventListener('pagehide', closeNotificationAudioContext);
};

/** Reports whether the user has left completion sounds on; defaults to on when unset. */
export const isNotificationSoundEnabled = (): boolean => {
  if (typeof localStorage === 'undefined') {
    return true;
  }

  return localStorage.getItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY) !== 'false';
};

/** Persists the user's completion-sound preference; call it from settings toggles. */
export const setNotificationSoundEnabled = (enabled: boolean): void => {
  if (typeof localStorage === 'undefined') {
    return;
  }

  localStorage.setItem(NOTIFICATION_SOUND_ENABLED_STORAGE_KEY, String(enabled));
};

/** Returns the shared AudioContext, creating it on first use. Private to the sound helpers. */
const getAudioContext = (): AudioContext | null => {
  const Ctor =
    typeof window !== 'undefined'
      ? window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!Ctor) {
    return null;
  }

  ensureNotificationAudioLifecycleListeners();
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new Ctor();
  }

  return audioContext;
};

/** Schedules one synthesized sine tone on the shared context. Private to `playNotificationSound`. */
const playTone = (
  context: AudioContext,
  frequency: number,
  startsAt: number,
  duration: number,
  peakVolume: number,
): void => {
  const oscillator = context.createOscillator();
  const gain = context.createGain();

  oscillator.type = 'sine';
  oscillator.frequency.setValueAtTime(frequency, startsAt);

  // Shape the volume so the synthesized tone starts and stops cleanly.
  gain.gain.setValueAtTime(0.0001, startsAt);
  gain.gain.exponentialRampToValueAtTime(peakVolume, startsAt + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, startsAt + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startsAt);
  oscillator.stop(startsAt + duration + 0.02);
};

/** Races `context.resume()` against a bounded timeout and cleans up the timer on settlement. */
const resumeNotificationAudioContext = (context: AudioContext): Promise<boolean> =>
  new Promise<boolean>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(false);
    }, NOTIFICATION_AUDIO_RESUME_TIMEOUT_MS);

    let resumePromise: Promise<void>;
    try {
      resumePromise = Promise.resolve(context.resume());
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      reject(error);
      return;
    }

    resumePromise.then(
      () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/**
 * Plays the two-tone notification chime, honouring the user's preference unless `force`
 * is set (settings previews pass `force` so the user can hear the sound while it is off).
 */
export const playNotificationSound = async ({ force = false } = {}): Promise<void> => {
  if (voiceCaptureActive) {
    return;
  }
  if (!force && !isNotificationSoundEnabled()) {
    return;
  }
  if (!force && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return;
  }

  const context = getAudioContext();
  if (!context) {
    return;
  }

  clearNotificationAudioCloseTimer();
  try {
    const initialState = context.state as string;
    if (initialState === 'suspended' || initialState === 'interrupted') {
      const resumed = await resumeNotificationAudioContext(context);
      if (!resumed) {
        if (audioContext === context) {
          closeNotificationAudioContext();
        }
        return;
      }
    }
    if (audioContext !== context) {
      return;
    }
    if (voiceCaptureActive) {
      closeNotificationAudioContext();
      return;
    }
    if (
      (context.state as string) !== 'running'
      || (!force && typeof document !== 'undefined' && document.visibilityState !== 'visible')
    ) {
      closeNotificationAudioContext();
      return;
    }

    const now = context.currentTime;
    playTone(context, 740, now, 0.12, 0.075);
    playTone(context, 988, now + 0.11, 0.16, 0.06);
    scheduleNotificationAudioClose(context);
  } catch (error) {
    // Browsers may block audio until the page receives a user gesture.
    console.warn('Unable to play notification sound:', error);
    if (audioContext === context) {
      closeNotificationAudioContext();
    }
  }
};

/** Plays the chime for a finished assistant turn; named for the chat call site it serves. */
export const playChatCompletionSound = (options = {}): Promise<void> => playNotificationSound(options);

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'CloudCLI';

/**
 * Resolves the human-readable label for a session.
 *
 * Every provider's session row carries its label in `summary` — the
 * synchronizers write whatever they derive (Cursor: the transcript's first
 * user line) into `custom_name`, and the row surfaces that as `summary`. So
 * there is nothing here to tell providers apart, and the Cursor branch that
 * used to read a `name` field no endpoint sends only hid the real label.
 */
/** DOM id of a quick settings tab button; pairs with `getQuickSettingsTabPanelId`. */
export const getQuickSettingsTabId = (tab: QuickSettingsTab): string => `quick-settings-tab-${tab}`;

/** DOM id of the tabpanel a quick settings tab controls; pairs with `getQuickSettingsTabId`. */
export const getQuickSettingsTabPanelId = (tab: QuickSettingsTab): string => `quick-settings-tabpanel-${tab}`;

export const isSkillCommand = (command: SlashCommand): boolean =>
  command.type === 'skill' || command.metadata?.type === 'skill';

/**
 * Whether a slash command goes to the engine as message text instead of being
 * run by cloudcli: a provider skill, or an engine command such as `/compact`.
 * Picking one from the menu inserts it into the composer; sending it skips the
 * built-in command handler.
 */
export const isEnginePromptCommand = (command: SlashCommand): boolean =>
  isSkillCommand(command) || command.type === 'engine';

/**
 * Reads a session's own name: the persisted `summary` (the custom name the sessions
 * API returns for every provider), else the `name` a Cursor session object may carry
 * locally, else ''. Used by `getSessionTitle` and by the spoken session name, which
 * says nothing in place of a placeholder.
 */
export const getSessionOwnName = (session: ProjectSession): string =>
  (session.summary as string) || (session.name as string) || '';

export const getSessionTitle = (session: ProjectSession): string =>
  getSessionOwnName(session) || 'New Session';

/**
 * Worktree label for a session running in a git worktree of its owning
 * project ("feat/x"): the branch name, falling back to the worktree
 * directory's basename for a detached checkout. Null for main-checkout
 * sessions, whose rows carry no worktree metadata.
 *
 * Used by the workspace header subtitle and the sidebar session rows.
 */
export const getSessionWorktreeLabel = (session: ProjectSession | null): string | null => {
  if (!session) {
    return null;
  }

  const branch = typeof session.worktreeBranch === 'string' ? session.worktreeBranch.trim() : '';
  if (branch) {
    return branch;
  }

  const worktreePath = typeof session.worktreePath === 'string' ? session.worktreePath.trim() : '';
  if (!worktreePath) {
    return null;
  }

  // Server paths arrive normalized per-platform (Windows keeps backslashes),
  // so split on both separators before taking the last segment.
  const segments = worktreePath.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? null;
};

/**
 * The full session subtitle: owning project name plus the worktree label when
 * the session runs in a worktree ("MirLite · feat/x"). Mirrors the
 * "repo · branch" naming the open-worktree-as-project flow uses, so both
 * surfaces read the same. Rendered by WorkspaceTitle.
 */
export const getSessionSubtitle = (projectDisplayName: string, session: ProjectSession | null): string => {
  const worktreeLabel = getSessionWorktreeLabel(session);
  return worktreeLabel ? `${projectDisplayName} · ${worktreeLabel}` : projectDisplayName;
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

//----------------- DOCUMENT TITLE NOTIFICATIONS ------------

const COMPLETION_TITLE_INDICATOR = '[Done]';
const TITLE_INDICATOR_CLEAR_DELAY_MS = 2000;

// Completion notifications retain their clear deadline and return listeners.
let clearTimer: number | null = null;
let returnListenersAttached = false;

const getIndicatorPrefix = () => `${COMPLETION_TITLE_INDICATOR} `;

const stripIndicator = (title: string): string => {
  const prefix = getIndicatorPrefix();
  return title.startsWith(prefix) ? title.slice(prefix.length) : title;
};

const pageIsActive = (): boolean => (
  document.visibilityState === 'visible' && document.hasFocus()
);

const removeReturnListeners = (): void => {
  if (!returnListenersAttached || typeof window === 'undefined') {
    return;
  }

  document.removeEventListener('visibilitychange', handleUserReturn);
  window.removeEventListener('focus', handleUserReturn, true);
  window.removeEventListener('click', handleUserReturn, true);
  returnListenersAttached = false;
};

const clearTitleIndicator = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  removeReturnListeners();
  removePageInactiveListener();

  if (document.title.startsWith(getIndicatorPrefix())) {
    document.title = stripIndicator(document.title);
  }
};

const removePageInactiveListener = (): void => {
  document.removeEventListener('visibilitychange', handlePageInactive);
};

const scheduleClear = (): void => {
  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
  }

  clearTimer = window.setTimeout(() => {
    clearTitleIndicator();
  }, TITLE_INDICATOR_CLEAR_DELAY_MS);

  removePageInactiveListener();
  document.addEventListener('visibilitychange', handlePageInactive, { once: true });
};

function handleUserReturn(): void {
  if (!pageIsActive()) {
    return;
  }

  // Background completions keep the marker indefinitely. A tab click normally
  // surfaces as visibility/focus, while an in-page click is a useful fallback.
  scheduleClear();
}

function handlePageInactive(): void {
  if (document.visibilityState !== 'hidden') {
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
}

/** Chat realtime completion uses the shared page-title notification lifecycle. */
export const showCompletionTitleIndicator = (): void => {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }

  const baseTitle = stripIndicator(document.title || 'CloudCLI');
  document.title = `${getIndicatorPrefix()}${baseTitle}`;

  if (pageIsActive()) {
    scheduleClear();
    return;
  }

  if (clearTimer !== null) {
    window.clearTimeout(clearTimer);
    clearTimer = null;
  }

  if (!returnListenersAttached) {
    document.addEventListener('visibilitychange', handleUserReturn);
    window.addEventListener('focus', handleUserReturn, true);
    window.addEventListener('click', handleUserReturn, true);
    returnListenersAttached = true;
  }
};

/**
 * Workspace selection updates the base document title. Same-session metadata
 * updates preserve a pending completion marker; navigating to another target
 * clears that marker through the existing notification cleanup path.
 */
export function setPageTitle(title: string, preserveCompletion: boolean): void {
  if (!preserveCompletion) clearTitleIndicator();
  document.title = `${preserveCompletion && document.title.startsWith(getIndicatorPrefix()) ? getIndicatorPrefix() : ''}${title}`;
}

// ---------------------------

// Fork: storage access guarded for contexts where localStorage is unavailable.
export const safeLocalStorage = {
  setItem: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch (error: any) {
      if (error?.name === 'QuotaExceededError') {
        console.warn('localStorage quota exceeded, clearing old data');

        // The draft mirror is the largest disposable thing in storage, and
        // dropping it costs nothing: the server copy is authoritative and is
        // read back on the next hydrate.
        localStorage.removeItem('chat-drafts');

        try {
          localStorage.setItem(key, value);
        } catch (retryError) {
          console.error('Failed to save to localStorage even after cleanup:', retryError);
        }
      } else {
        console.error('localStorage error:', error);
      }
    }
  },
  getItem: (key: string): string | null => {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      console.error('localStorage getItem error:', error);
      return null;
    }
  },
  removeItem: (key: string) => {
    try {
      localStorage.removeItem(key);
    } catch (error) {
      console.error('localStorage removeItem error:', error);
    }
  },
};

// ---------------------------

//----------------- BUILD VERSION DISPLAY ------------

/**
 * Formats the version line shown by the auth loading screen and the settings
 * About tab. `commit` comes from `git describe --tags --always --dirty`: when
 * it is tag-anchored (`v2.1.0`, `v2.1.0-5-g273e294`) it already carries the
 * version, so it is shown alone — prefixing the package version would read
 * "v2.1.0(v2.1.0)" on release day. Only the bare `--always` hash fallback
 * (built from a tree no tag can reach) is shown next to the package
 * version, and an absent commit leaves the plain package version.
 */
export function formatBuildVersion(version: string, commit: string): string {
  if (!commit) {
    return version ? `v${version}` : '';
  }
  if (/^v\d/.test(commit)) {
    return commit;
  }
  return `v${version}(${commit})`;
}

/**
 * Normalizes a git commit hash for cross-source comparison between the server's
 * full `dist/build-info.json` commit and the client's short `BUILD_INFO.commit`
 * (which may include a `-dirty` suffix). Returns null for unknown/non-hex values.
 */
function normalizeGitHash(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().replace(/-dirty$/i, '').toLowerCase();
  return /^[0-9a-f]{7,40}$/.test(normalized) ? normalized : null;
}

/**
 * Reports whether two git commit identifiers refer to different builds. Returns
 * false when either side is missing or non-hex (dev servers, release tarballs)
 * so callers never show a bogus reload or highlight state.
 */
export function isDifferentBuildCommit(
  first: string | null | undefined,
  second: string | null | undefined,
): boolean {
  const normalizedFirst = normalizeGitHash(first);
  const normalizedSecond = normalizeGitHash(second);
  if (!normalizedFirst || !normalizedSecond) {
    return false;
  }
  return !normalizedFirst.startsWith(normalizedSecond) && !normalizedSecond.startsWith(normalizedFirst);
}

/**
 * Reloads the current page while bypassing cached assets from the previous
 * build. Used after a self-update completes or when the user accepts a reload prompt.
 */
export function hardReloadPage(): void {
  const url = new URL(window.location.href);
  url.searchParams.set('_hardReload', Date.now().toString());
  window.location.replace(url.toString());
}

// ---------------------------

//----------------- FILE DOWNLOAD HAND-OFF ------------

/**
 * Hands a finished blob to the user as a saved file. On touch screens — the
 * iOS installed PWA especially — an `<a download>` click navigates the webview
 * to the blob URL instead of downloading, and coming back reloads the whole
 * app; the Web Share API is the platform answer there (Save to Files, AirDrop,
 * …) and never navigates away. Desktop browsers keep the classic download
 * link: those with Web Share support would otherwise pop their system share
 * sheet instead of downloading, and dismissing it silently did nothing.
 * Used by the chat file cards and transcript export, the file tree, the code
 * editor, and the diagnostics report.
 */
export async function saveOrShareBlob(blob: Blob, filename: string): Promise<void> {
  const file = new File([blob], filename, { type: blob.type });

  if (navigator.maxTouchPoints > 0 && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      // Dismissing the sheet is a normal outcome, not a failure.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      // Anything else (e.g. a stale user gesture) falls through to the link.
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Revoking in the same task can cancel the download before the browser has
  // started it — the same race downloadBlob guards against above.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- WORKSPACE PATH CLASSIFICATION ------------

/**
 * Whether an absolute path points outside the given project — a workspace-
 * external document served read-only (Antigravity plan files, temp-dir HTML
 * reports). Windows drive paths (`C:/…`) count as absolute and compare
 * case-insensitively; relative paths are never external. The editor sidebar
 * decides the read-only badge with it, and the large-file open guard picks the
 * matching download endpoint with it.
 */
export function isWorkspaceExternalPath(filePath: string, projectPath?: string | null): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/');
  const isWindowsPath = /^[a-zA-Z]:\//.test(normalizedPath);
  if (!normalizedPath.startsWith('/') && !isWindowsPath) return false;

  const comparablePath = isWindowsPath ? normalizedPath.toLowerCase() : normalizedPath;
  const projectPrefix = projectPath
    ? `${projectPath.replace(/\\/g, '/').replace(/\/+$/, '')}/`
    : null;
  const comparablePrefix = projectPrefix && isWindowsPath ? projectPrefix.toLowerCase() : projectPrefix;
  return !comparablePrefix || !comparablePath.startsWith(comparablePrefix);
}

// ---------------------------

//----------------- REQUEST IDENTITY ------------

/** Creates an identity for one user action; reuse it for retries of that action. */
export function createClientRequestId(): string {
  // Non-secure contexts (plain-HTTP LAN access) have no crypto.randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `submit-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Generates a v4 UUID for ids that must keep the standard 36-char shape. */
export function randomUuid(): string {
  // Non-secure contexts (plain-HTTP LAN access) have no crypto.randomUUID.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // getRandomValues exists in every engine that has crypto, secure or not;
  // keep the v4 shape so downloads' OPFS cleanup can still match temp names.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------

//----------------- CHAT ATTACHMENTS ------------

/**
 * Whether an uploaded chat attachment is an image, by MIME type or, for
 * descriptors that carry none, by file extension. Splits a message's
 * attachments into the `images` and `files` its timeline row shows.
 */
export function isImageAttachment(attachment: ChatAttachment): boolean {
  if (attachment.mimeType?.startsWith('image/')) return true;
  return /\.(gif|jpe?g|png|svg|webp)$/i.test(attachment.path || attachment.name || '');
}

// ---------------------------

//----------------- MARKDOWN URLS ------------

/** 聊天渲染与地址识别共用：仅识别带明确图片扩展名的文件引用或 HTTP 地址，不读取文件。 */
export function isImageReference(value: string): boolean {
  const reference = value.trim();
  const imageExtension = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)$/i;
  if (!reference || /[\r\n<>"'`|]/.test(reference)) return false;
  if (/^(?:https?:\/\/|\/\/)/i.test(reference)) {
    try {
      return imageExtension.test(new URL(reference, window.location.href).pathname);
    } catch {
      return false;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(reference) && !/^(?:file:\/\/|[a-z]:[/\\])/i.test(reference)) return false;
  if (/\s/.test(reference) && !/^(?:[/\\]|\.{1,2}[/\\]|[a-z]:[/\\]|file:\/\/)/i.test(reference)) return false;
  if (/^[^/\\]*=/.test(reference)) return false;
  return imageExtension.test(reference) || imageExtension.test(reference.split(/[?#]/)[0]);
}

/**
 * Whether a URL points at a local file (`file://`). Providers such as
 * Antigravity link workspace-external documents and their images this way.
 */
export const isFileUrl = (url?: string): boolean => /^file:\/\//i.test(url ?? '');

/** Whether a URL is a Windows absolute path, in either separator or percent-escaped form. */
export const isWindowsAbsolutePath = (url?: string): boolean =>
  /^[a-zA-Z]:([/\\]|%5[cC])/i.test(url ?? '');

/**
 * The `urlTransform` hook to hand react-markdown: it keeps `file://` URLs and
 * Windows absolute paths verbatim and delegates every other URL to the
 * library's default sanitization, whose `file:` handling would strip the scheme
 * and destroy the path. Use it for any markdown that can reference local files.
 */
export const markdownUrlTransform = (url: string): string =>
  isFileUrl(url) || isWindowsAbsolutePath(url) ? url : defaultUrlTransform(url);

/**
 * Converts a `file://` URL back into an absolute filesystem path, decoding
 * percent-escapes so paths with spaces or non-ASCII characters survive. Returns
 * undefined for anything that is not a local `file://` URL (remote hosts such
 * as `file://server/share` are not local paths).
 */
export const filePathFromFileUrl = (href?: string): string | undefined => {
  if (!isFileUrl(href)) {
    return undefined;
  }
  try {
    const url = new URL(href as string);
    if (url.host && url.host !== 'localhost') {
      return undefined;
    }
    return decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
};

/**
 * Turns a markdown link `href` into the filesystem reference the code editor
 * should open. react-markdown percent-escapes non-ASCII characters and spaces
 * before handing an href to a custom renderer, so those are decoded back; web
 * and other non-file schemes are left alone instead of being decoded.
 */
// Markdown hrefs are URLs, while the editor needs a filesystem path. Decode
// once at this boundary; repeated decoding would rename literal `%20` files.
// Match one UTF-8 character at a time so a literal percent or an invalid byte
// sequence cannot prevent valid escapes elsewhere from decoding.
const decodeFileHref = (value: string): string => value.replace(
  /%(?:[0-7][\da-f]|[cd][\da-f]%[89ab][\da-f]|e[\da-f](?:%[89ab][\da-f]){2}|f[0-4](?:%[89ab][\da-f]){3})/gi,
  (encodedCharacter) => {
    try {
      return decodeURIComponent(encodedCharacter);
    } catch {
      // Preserve invalid UTF-8 (including overlong or surrogate encodings).
      return encodedCharacter;
    }
  },
);

export const fileReferenceFromMarkdownHref = (href?: string): string | undefined => {
  if (!href) {
    return undefined;
  }

  if (isFileUrl(href)) {
    return filePathFromFileUrl(href) ?? href;
  }

  if (!isWindowsAbsolutePath(href) && /^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return href;
  }

  return decodeFileHref(href);
};

/**
 * Reads a `datetime-local` input value as the instant the user picked.
 *
 * The input carries no zone, and `new Date(value)` reads it in the browser's
 * zone — which is what the user meant, since they picked it off their own
 * clock. Returns null for an empty or malformed value.
 */
export function readLocalDateTimeInputValue(value: string): Date | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Formats an instant for a `datetime-local` input, in the browser's zone.
 *
 * The inverse of `readLocalDateTimeInputValue`, so editing an existing one-off
 * task shows its time instead of shifting it by the zone offset.
 */
export function toLocalDateTimeInputValue(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Resolves the settings card text and workspace tab label from the same plugin translation. */
export function getLocalizedPluginText(
  plugin: Pick<Plugin, 'name' | 'displayName' | 'description'>,
  i18n: Pick<I18n, 'resolvedLanguage' | 'language' | 'getFixedT'>,
) {
  const { displayName, description } = plugin;
  const locale = i18n.resolvedLanguage ?? i18n.language;
  if (locale === 'en' || !Object.prototype.hasOwnProperty.call(PLUGIN_TRANSLATION_KEYS, plugin.name)) {
    return { name: displayName, description };
  }

  const translationKey = PLUGIN_TRANSLATION_KEYS[plugin.name as keyof typeof PLUGIN_TRANSLATION_KEYS];
  const t = i18n.getFixedT(locale, 'settings', `pluginSettings.${translationKey}`);
  return {
    name: t('name', { defaultValue: displayName, fallbackLng: false }),
    description: t('description', { defaultValue: description, fallbackLng: false }),
  };
}

// ---------------------------

//----------------- IMAGE VIEWER ------------

const HOME_DIR_PATTERN = /^(?:~|(?:\/(?:Users|home)|[a-zA-Z]:\/[Uu]sers)\/[^/]+)(?:\/(.*))?$/;
const WINDOWS_DRIVE_PATTERN = /^([a-zA-Z]:)(?:\/(.*))?$/;

function abbreviateAnchoredSegments(anchor: string, segments: string[], foldFromLength: number): string {
  if (segments.length === 0) {
    if (anchor === '') return '/';
    if (anchor === '~') return '~';
    return anchor.endsWith(':') ? `${anchor}/` : anchor;
  }
  const prefix = anchor === '' ? '/' : `${anchor}/`;
  if (segments.length < foldFromLength) {
    return `${prefix}${segments.join('/')}`;
  }
  if (foldFromLength === 3) {
    return `${anchor}/…/${segments.slice(-2).join('/')}`;
  }
  return `${prefix}${segments[0]}/…/${segments.slice(-2).join('/')}`;
}

/** Folds project-relative segments the way external paths fold: four or more render as `<first>/…/<last-2>`. */
function abbreviateRelativeSegments(segments: string[]): string {
  if (segments.length === 0) {
    return '.';
  }
  if (segments.length < 4) {
    return segments.join('/');
  }
  return `${segments[0]}/…/${segments.slice(-2).join('/')}`;
}

/**
 * Formats a file path or remote URL for compact viewer headers while callers
 * retain the full original value for `title` tooltips and clipboard copy.
 * Paths inside `projectPath` render relative to the project, folding deep
 * relative paths to `<first>/…/<last-2>`; external local paths collapse home
 * prefixes to `~` and fold deep segments the same way; remote URLs drop
 * protocol/query/hash and fold deep paths to `<host>/…/<last-2>`.
 */
export function formatViewerDisplayPath(filePath: string, projectPath?: string | null): string {
  const trimmed = filePath.trim();
  if (!trimmed) return '';

  if (/^(https?:\/\/|\/\/)/i.test(trimmed)) {
    try {
      const url = new URL(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
      if (url.host) {
        const segments = url.pathname.split('/').filter(Boolean);
        return abbreviateAnchoredSegments(url.host, segments, 3);
      }
    } catch {
      // Fall through to local path formatting if the string is not a valid URL.
    }
  }

  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/');
  const withoutTrailing = normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)
    ? normalized.replace(/\/+$/, '')
    : normalized;
  const isWindowsAbs = /^[a-zA-Z]:(?:\/|$)/.test(withoutTrailing);
  const isPosixAbs = withoutTrailing.startsWith('/');
  const isHomeRelative = withoutTrailing === '~' || withoutTrailing.startsWith('~/');

  // Relative paths already belong to the active project.
  if (!isWindowsAbs && !isPosixAbs && !isHomeRelative) {
    const stripped = withoutTrailing.replace(/^(?:\.\/)+/, '');
    return abbreviateRelativeSegments(stripped.split('/').filter(Boolean));
  }

  // Match the active project root before home-directory folding so project files under `/Users/...` stay relative.
  if (projectPath) {
    const normalizedProject = projectPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
    if (normalizedProject) {
      const comparablePath = isWindowsAbs ? withoutTrailing.toLowerCase() : withoutTrailing;
      const comparableProject = isWindowsAbs ? normalizedProject.toLowerCase() : normalizedProject;
      if (comparablePath === comparableProject) return '.';
      if (comparablePath.startsWith(`${comparableProject}/`)) {
        return abbreviateRelativeSegments(
          withoutTrailing.slice(normalizedProject.length + 1).split('/').filter(Boolean),
        );
      }
    }
  }

  const homeMatch = withoutTrailing.match(HOME_DIR_PATTERN);
  if (homeMatch) {
    const segments = (homeMatch[1] ?? '').split('/').filter(Boolean);
    return abbreviateAnchoredSegments('~', segments, 4);
  }

  const driveMatch = withoutTrailing.match(WINDOWS_DRIVE_PATTERN);
  if (driveMatch) {
    const segments = (driveMatch[2] ?? '').split('/').filter(Boolean);
    return abbreviateAnchoredSegments(driveMatch[1], segments, 4);
  }

  const segments = withoutTrailing.slice(1).split('/').filter(Boolean);
  return abbreviateAnchoredSegments('', segments, 4);
}

/** Resolves a safe user-facing path for image viewers, hiding signed media URLs and embedded data/blob URLs. */
export function resolveImageDisplayPath(src: string, filePath?: string): string | undefined {
  if (filePath) return filePath;
  if (!/^(https?:\/\/|\/\/)/i.test(src)) return undefined;
  try {
    return new URL(src, window.location.href).pathname.startsWith('/api/media/') ? undefined : src;
  } catch {
    return undefined;
  }
}

// ---------------------------

//----------------- ESCAPE LAYERS ------------

/** Returns true when `element` is the topmost Escape-dismissible layer, ignoring earlier siblings so self `aria-modal` never blocks itself. */
export function isTopEscapeLayer(element: HTMLElement | null): boolean {
  if (!element) return false;
  for (const layer of document.querySelectorAll(ESCAPE_LAYER_SELECTOR)) {
    if (layer === element) continue;
    if (
      element.contains(layer) ||
      Boolean(element.compareDocumentPosition(layer) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------

//----------------- PROVIDER MODEL LOOKUP ------------

const ONE_MILLION_CONTEXT_SUFFIX = '[1m]';

/**
 * The catalog entry a saved model choice stands for: the exact id, or the base entry for a
 * 1M alias such as `opus[1m]`. Claude Code dropped its separate 1M entries once its base
 * aliases ran at 1M context (measured on 2.1.303: `opus` and `opus[1m]` both report a
 * 1,000,000-token window), so an old saved choice maps onto its base model without loss.
 * Used by chat's provider state (saved choices, effort tiers) and its model menu.
 */
export const findCatalogModelOption = (
  options: readonly ProviderModelOption[],
  model: string | null | undefined,
): ProviderModelOption | null => {
  if (!model) return null;
  const exact = options.find((option) => option.value === model);
  if (exact) return exact;
  if (!model.endsWith(ONE_MILLION_CONTEXT_SUFFIX)) return null;
  const base = model.slice(0, -ONE_MILLION_CONTEXT_SUFFIX.length);
  return options.find((option) => option.value === base) ?? null;
};

type CoordinatorModelCatalog = Partial<Record<LLMProvider, ProviderModelsDefinition>>;
const coordinators = /* @__PURE__ */ new Set<string>(BOT_COORDINATOR_PROVIDERS);

/** Narrow a selected engine to the provider kinds supported by a Bot coordinator. */
export function resolveCoordinatorProvider(provider: LLMProvider, fallback: BotCoordinatorProvider): BotCoordinatorProvider {
  return coordinators.has(provider) ? provider as BotCoordinatorProvider : fallback;
}

/** Local override, server model default, built-in default, then caller's translated placeholder. */
export function coordinatorModelDisplay(catalog: CoordinatorModelCatalog, provider: BotCoordinatorProvider, model: string, placeholder: () => string) {
  const entry = catalog[provider];
  const effectiveId = model.trim() || entry?.DEFAULT || PROVIDER_FALLBACK_CATALOG[provider]?.defaultModel || '';
  const option = findCatalogModelOption(entry?.OPTIONS ?? [], effectiveId);
  return { effectiveId, option, label: option?.label || effectiveId || placeholder() };
}

/** Preserve explicit model effort only if the selected model advertises that choice. */
export function selectCoordinatorModel(
  catalog: CoordinatorModelCatalog, nextProvider: LLMProvider, model: string, fallback: BotCoordinatorProvider, currentEffort: string,
) {
  const provider = resolveCoordinatorProvider(nextProvider, fallback);
  const option = findCatalogModelOption(catalog[provider]?.OPTIONS ?? [], model);
  const effort = option?.effort?.values?.some(({ value }) => value === currentEffort) ? currentEffort : '';
  return { provider, model, effort };
}

// ---------------------------

//----------------- FOCUS AND EDITABLE ELEMENTS ------------

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/**
 * Walks through open shadow roots to return the deepest currently focused element.
 * Used by `iosPwaStatusBar` and `useVisualViewportKeyboardOffset` to detect keyboard focus.
 */
export function getDeepActiveElement(): Element | null {
  if (typeof document === 'undefined') {
    return null;
  }
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/**
 * Reports whether `element` accepts text input via a virtual or physical keyboard
 * (text-like `<input>`, `<textarea>`, or `contentEditable` hosts that are neither disabled nor readOnly).
 * Used by `iosPwaStatusBar` and `useVisualViewportKeyboardOffset`.
 */
export function isEditableElement(element: Element | null): boolean {
  if (!element) {
    return false;
  }
  if (element instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(element.type.toLowerCase()) && !element.readOnly && !element.disabled;
  }
  if (element instanceof HTMLTextAreaElement) {
    return !element.readOnly && !element.disabled;
  }
  return element instanceof HTMLElement && element.isContentEditable;
}

// ---------------------------

//----------------- WORKSPACE LABELS ------------

/**
 * Resolves a human-readable label for a workspace path across multi-project panels:
 * registered display name first, `.worktrees/` paths folded onto their repository's
 * display name, system temp directories mapped to `temporaryLabel`, otherwise basename.
 * Used by the executions and scheduled-jobs modules.
 */
export function formatWorkspaceProjectLabel(
  projectPath: string,
  projectNames: Readonly<Record<string, string>>,
  temporaryLabel: string,
): string {
  const direct = projectNames[projectPath];
  if (direct) return direct;
  const marker = '/.worktrees/';
  const worktreeIndex = projectPath.indexOf(marker);
  if (worktreeIndex > 0) {
    const repoName = projectNames[projectPath.slice(0, worktreeIndex)];
    if (repoName) return `${repoName} · ${projectPath.slice(worktreeIndex + marker.length)}`;
  }
  const basename = projectPath.split('/').filter(Boolean).pop() ?? projectPath;
  return /^\/(private\/)?var\/folders\/.+\/T\//.test(projectPath)
    ? temporaryLabel
    : basename;
}

// ---------------------------
//----------------- COMPOSER TEXTAREA SIZING ------------

/**
 * Auto-size measurement shared by the chat composer textarea and the
 * `ExpandableTextarea` form primitive (moved here from the chat module when
 * the latter became the second consumer).
 */
type ComposerTextareaResizeResult = {
  /** Whether the textarea content currently spans more than two lines. */
  expanded: boolean;
  /** Resolved line-height in pixels, cached by callers to avoid repeated getComputedStyle lookups. */
  lineHeight: number;
  /** True when resizing was skipped (e.g. fullscreen flex layout or already pinned at maxHeight). */
  skipped: boolean;
};

const MIN_TEXTAREA_HEIGHT_PX = 22;
const DEFAULT_LINE_HEIGHT_PX = 24;
/** Tolerance in pixels so default two-line textareas do not trigger fullscreen prematurely. */
const EXPANDED_LINE_TOLERANCE_PX = 2;

function readPositiveMaxHeightPx(target: HTMLTextAreaElement): number | null {
  const raw = window.getComputedStyle(target).maxHeight;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readVerticalPaddingPx(target: HTMLTextAreaElement): number {
  const computed = window.getComputedStyle(target);
  const top = Number.parseFloat(computed.paddingTop);
  const bottom = Number.parseFloat(computed.paddingBottom);
  return (Number.isFinite(top) ? top : 0) + (Number.isFinite(bottom) ? bottom : 0);
}

function readVerticalBorderPx(target: HTMLTextAreaElement): number {
  const computed = window.getComputedStyle(target);
  if (computed.boxSizing !== 'border-box') {
    return 0;
  }
  const top = Number.parseFloat(computed.borderTopWidth);
  const bottom = Number.parseFloat(computed.borderBottomWidth);
  return (Number.isFinite(top) ? top : 0) + (Number.isFinite(bottom) ? bottom : 0);
}

function resolveLineHeightPx(target: HTMLTextAreaElement, cachedLineHeight: number | null): number {
  if (cachedLineHeight && Number.isFinite(cachedLineHeight) && cachedLineHeight > 0) {
    return cachedLineHeight;
  }
  const parsed = Number.parseInt(window.getComputedStyle(target).lineHeight, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LINE_HEIGHT_PX;
}

/**
 * Auto-sizes a textarea without jittering long drafts.
 *
 * - In fullscreen mode (`data-fullscreen-editor="true"`), height is owned by flex layout.
 * - When the textarea is already pinned to its CSS `max-height` ceiling and still
 *   overflows, skip the `height = 'auto'` collapse-and-measure round-trip so typing
 *   inside long text never resets `scrollTop` or jumps the caret.
 * - Whenever measurement is required, clamp the written height to `max-height` and
 *   restore `scrollTop` immediately afterwards.
 * - `expanded` subtracts vertical padding so 1–2 lines of text stay compact and
 *   the fullscreen button only appears once content exceeds two lines.
 */
export function resizeComposerTextarea(
  target: HTMLTextAreaElement,
  cachedLineHeight: number | null = null,
): ComposerTextareaResizeResult {
  const lineHeight = resolveLineHeightPx(target, cachedLineHeight);
  const verticalPadding = readVerticalPaddingPx(target);
  const verticalBorder = readVerticalBorderPx(target);
  const twoLineThreshold = lineHeight * 2 + EXPANDED_LINE_TOLERANCE_PX;

  if (target.dataset.fullscreenEditor === 'true') {
    const expanded = target.scrollHeight - verticalPadding > twoLineThreshold;
    return { expanded, lineHeight, skipped: true };
  }

  const maxHeight = readPositiveMaxHeightPx(target);
  if (
    maxHeight !== null
    && target.clientHeight + verticalBorder >= maxHeight - 1
    && target.scrollHeight > target.clientHeight + 1
  ) {
    return {
      expanded:
        target.scrollHeight - verticalPadding > twoLineThreshold
        || maxHeight - verticalPadding - verticalBorder > twoLineThreshold,
      lineHeight,
      skipped: true,
    };
  }

  const prevScrollTop = target.scrollTop;
  target.style.height = 'auto';
  const rawHeight = Math.max(MIN_TEXTAREA_HEIGHT_PX, target.scrollHeight + verticalBorder);
  const nextHeight = maxHeight !== null ? Math.min(rawHeight, maxHeight) : rawHeight;
  target.style.height = `${nextHeight}px`;

  if (target.scrollTop !== prevScrollTop) {
    target.scrollTop = prevScrollTop;
  }

  return {
    expanded: rawHeight - verticalPadding - verticalBorder > twoLineThreshold,
    lineHeight,
    skipped: false,
  };
}

// ---------------------------

//----------------- TOUCH ENVIRONMENT DETECTION ------------

/**
 * Returns true when the current browser environment exposes touch or coarse-pointer input,
 * used by the built-in terminal and mobile TouchBar to avoid auto-popping the OS soft keyboard.
 */
export function isTouchCapableEnvironment(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  return (
    navigator.maxTouchPoints > 0 ||
    'ontouchstart' in window ||
    window.matchMedia?.('(pointer: coarse)')?.matches === true
  );
}

// ---------------------------

//----------------- SHELL LAUNCH MODE ------------

/**
 * Normalizes explicit `mode` and legacy `isPlainShell` / `initialCommand` props
 * into a canonical `ShellLaunchMode` at the shell entry boundary so internal
 * hooks only deal with a single resolved mode.
 */
export function resolveShellLaunchMode(options: {
  mode?: ShellLaunchMode | null;
  isPlainShell?: boolean | null;
  initialCommand?: string | null;
}): ShellLaunchMode {
  if (options.mode) {
    return options.mode;
  }
  if (options.initialCommand) {
    return 'command';
  }
  if (options.isPlainShell) {
    return 'interactive';
  }
  return 'agent';
}

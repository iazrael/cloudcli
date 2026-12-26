import {
  Bell,
  Bot,
  GitBranch,
  Info,
  KeyRound,
  MonitorPlay,
  Palette,
  Plug,
} from 'lucide-react';
import type { ComponentType } from 'react';

import type {
  FileStatusCode,
  LLMProvider,
  McpProvider,
  McpTransport,
  SettingsMainTab,
  ShellModifiers,
} from '@/shared/types';
import type { UserPreferenceKey } from '@/shared/userSettings';

/** The four buckets the git changes view sorts working-tree files into. */
type GitStatusFileGroup = 'modified' | 'added' | 'deleted' | 'untracked';

//----------------- BRANDING ------------

/**
 * Font stack used to render the CloudCLI wordmark consistently wherever the brand name
 * appears as text. Apply it inline so the wordmark does not inherit a themed font.
 */
export const CLOUDCLI_WORDMARK_FONT_FAMILY =
  'ui-sans-serif, system-ui, sans-serif, Apple Color Emoji, Segoe UI Emoji, Segoe UI Symbol, Noto Color Emoji';

// ---------------------------

//----------------- APPLICATION VERSION ------------

/**
 * Version of the installed package, baked into the client bundle at build time.
 * Compare it with the version reported by `/health` to detect a package that was
 * updated without restarting the server. Empty outside a Vite build (for example
 * under the `tsx` test runner), where no build-time value is injected.
 */
export const APP_VERSION: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '';

/**
 * Build fingerprint baked into the client bundle at build time: `commit` is the
 * tag-anchored `git describe --tags --always --dirty` of the built tree (e.g.
 * `v2.1.0`, `v2.1.0-5-g273e294`, or just the short hash when no tag is
 * reachable, suffixed `-dirty` for uncommitted changes), `buildTime` the build
 * timestamp, and `describe` the same identity from the same command.
 * Unlike `APP_VERSION` they change on every build, so a stale PWA window can be
 * told apart from the latest deploy. Empty strings outside a Vite build (for
 * example under the `tsx` test runner).
 */
export const BUILD_INFO: { commit: string; buildTime: string; describe: string } =
  typeof __BUILD_INFO__ === 'object' && __BUILD_INFO__ !== null
    ? __BUILD_INFO__
    : { commit: '', buildTime: '', describe: '' };

/**
 * GitHub repository this app is published to. Update checks
 * (`useVersionCheck`), release links and repo links must point here — this
 * fork is versioned and released independently of the upstream project, so
 * checking upstream's releases would report stale versions and fake updates.
 */
export const GITHUB_REPO_OWNER = 'iazrael';
export const GITHUB_REPO_NAME = 'cloudcli';

/** Web URL of the repository above, for links that want the whole repo. */
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}`;

// ---------------------------

//----------------- SETTINGS NAVIGATION ------------

/** Shape of one entry in `SETTINGS_MAIN_TABS`; only that constant needs it. */
type SettingsMainTabMeta = {
  id: SettingsMainTab;
  label: string;
  keywords: string;
  icon: ComponentType<{ className?: string }>;
};

/**
 * The ordered list of top-level settings tabs. The settings sidebar renders it directly and
 * the command palette turns each entry into an "open settings" command, so both stay in sync.
 */
export const SETTINGS_MAIN_TABS: SettingsMainTabMeta[] = [
  { id: 'agents', label: 'Agents', keywords: 'agents subagents claude code', icon: Bot },
  { id: 'bots', label: 'Bot Memory', keywords: 'bots memory embedding vector semantic omlx ollama', icon: Bot },
  { id: 'appearance', label: 'Appearance', keywords: 'appearance theme dark light language', icon: Palette },
  { id: 'git', label: 'Git', keywords: 'git github commits', icon: GitBranch },
  { id: 'api', label: 'API Tokens', keywords: 'api tokens auth keys', icon: KeyRound },
  { id: 'browser', label: 'Browser', keywords: 'browser playwright chromium automation', icon: MonitorPlay },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications alerts push', icon: Bell },
  { id: 'plugins', label: 'Plugins', keywords: 'plugins extensions integrations', icon: Plug },
  { id: 'about', label: 'About', keywords: 'about version info', icon: Info },
];

// ---------------------------

//----------------- CHAT REASONING EFFORT ------------

/**
 * Sentinel effort value meaning "use whatever the model defaults to". The composer's model
 * menu renders it as the first choice and the provider state treats it as "no explicit effort".
 */
export const DEFAULT_EFFORT_VALUE = 'default';

/**
 * Short display labels for the known reasoning-effort tiers, shown where space is tight:
 * the composer's model menu and the executions module's coordinator task strip. Unknown
 * effort strings fall back to their raw value at the call site.
 */
export const DEPTH_TIER_DEFAULTS: Record<string, string> = {
  default: 'Default',
  none: 'Off',
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'Xhigh',
  max: 'Max',
};

/**
 * Fallback display labels for non-depth effort mode strings (e.g. `ultra`, `thinking`).
 * Shared across `BotFormModal` and `BotConsolidationSettingsSection`.
 */
export const EFFORT_MODE_TITLES: Record<string, string> = {
  ultra: 'Ultra',
  ultracode: 'Ultracode',
  persistent: 'Persistent',
  thinking: 'Thinking',
};

// ---------------------------

//----------------- LARGE FILE OPEN LIMITS ------------

/** Files above this size ask before opening in the editor: loading a document this big stalls the pane, so the dialog offers a direct download instead. */
export const LARGE_FILE_OPEN_BYTES = 10 * 1024 * 1024;

/** Human-readable form of the open threshold, shown in the confirm dialog's message. */
export const LARGE_FILE_OPEN_LABEL = '10MB';

// ---------------------------

//----------------- CHAT ATTACHMENT LIMITS ------------

/** Most attachments one composer draft can hold. */
export const MAX_ATTACHMENT_COUNT = 10;

/** Largest chat attachment in megabytes, matching the limit `/api/assets/files` enforces. */
export const MAX_ATTACHMENT_SIZE_MB = 10;

/** `MAX_ATTACHMENT_SIZE_MB` in bytes, for comparing against `File.size` before uploading. */
export const MAX_ATTACHMENT_SIZE_BYTES = MAX_ATTACHMENT_SIZE_MB * 1024 * 1024;

/** Human-readable form of the attachment size limit, shown on an oversized attachment. */
export const MAX_ATTACHMENT_SIZE_LABEL = `${MAX_ATTACHMENT_SIZE_MB}MB`;

// ---------------------------

//----------------- GIT CHANGE GROUPS ------------

/** Shape of one entry in `FILE_STATUS_GROUPS`; only that constant needs it. */
type GitStatusGroupEntry = {
  key: GitStatusFileGroup;
  status: FileStatusCode;
};

/**
 * The order in which the git changes view groups files, and the status code each group holds.
 * Both the change list and the status-grouping helper iterate it so the two stay aligned.
 */
export const FILE_STATUS_GROUPS: GitStatusGroupEntry[] = [
  { key: 'modified', status: 'M' },
  { key: 'added', status: 'A' },
  { key: 'deleted', status: 'D' },
  { key: 'untracked', status: 'U' },
];

// ---------------------------

//----------------- MCP SERVER CAPABILITIES ------------

/** Display name for each provider that can host MCP servers, used in headings and buttons. */
export const MCP_PROVIDER_NAMES: Record<McpProvider, string> = {
  claude: 'Claude',
  cursor: 'Cursor',
  codex: 'Codex',
  opencode: 'OpenCode',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
};

/** Transports offered when configuring a global (provider-agnostic) MCP server. */
export const MCP_GLOBAL_SUPPORTED_TRANSPORTS: McpTransport[] = ['stdio', 'http'];

// ---------------------------

//----------------- QUICK SETTINGS PANEL ROWS ------------

/**
 * Class list for one row in the quick settings panel. Shared so plain rows and the clickable
 * toggle row (which appends `cursor-pointer`) stay visually identical.
 */
export const SETTING_ROW_CLASS =
  'flex items-center justify-between p-3 rounded-lg bg-muted/60 hover:bg-accent transition-colors border border-transparent hover:border-border';

// ---------------------------

//----------------- TERMINAL ------------

/**
 * Delay before the terminal is measured and fitted after it is attached. Gives the browser one
 * layout pass so the initial fit and the resize message sent to the backend use real dimensions.
 */
export const TERMINAL_INIT_DELAY_MS = 100;

/** Default terminal font size in CSS pixels when the user has not customized `terminalFontSize`. */
export const DEFAULT_TERMINAL_FONT_SIZE = 14;

/** Maximum UTF-16 character length accepted from an OSC 52 clipboard write request (`64 KiB`). */
export const MAX_OSC_CLIPBOARD_LENGTH = 65_536;

/** Default unarmed state for the mobile terminal's sticky virtual modifier keys. */
export const EMPTY_SHELL_MODIFIERS: ShellModifiers = {
  ctrl: false,
  alt: false,
  shift: false,
};

// ---------------------------

//----------------- CODE EDITOR DISPLAY SETTINGS ------------

/**
 * The four localStorage keys the code-editor display settings used to live
 * under, kept only so `userSettings` can migrate an existing install onto the
 * stored `codeEditorSettings` preference. Nothing writes them any more.
 */
export const CODE_EDITOR_STORAGE_KEYS = {
  wordWrap: 'codeEditorWordWrap',
  showMinimap: 'codeEditorShowMinimap',
  lineNumbers: 'codeEditorLineNumbers',
  fontSize: 'codeEditorFontSize',
} as const;

/**
 * Values applied when a code-editor setting has never been written. These are
 * the editor's own historical defaults; the settings dialog used to carry its
 * own copy with a different fontSize, so merely opening it rewrote the user's
 * editor font.
 */
export const CODE_EDITOR_DEFAULTS = {
  wordWrap: false,
  showMinimap: true,
  lineNumbers: true,
  fontSize: '12',
} as const;


// ---------------------------

//----------------- PROVIDER TOOL SETTINGS STORAGE ------------

/**
 * Per-provider preference key holding that provider's tool-permission
 * settings, sent with every `chat.send`.
 *
 * `opencode` maps to its own key rather than falling through to Claude's:
 * without the entry the lookup would hit Claude's key and OpenCode sessions
 * would silently inherit Claude's `skipPermissions`.
 */
export const PROVIDER_PERMISSION_PREFERENCE_KEYS: Record<LLMProvider, UserPreferenceKey> = {
  claude: 'claudePermissions',
  cursor: 'cursorPermissions',
  codex: 'codexPermissions',
  opencode: 'opencodePermissions',
  zcode: 'zcodePermissions',
  antigravity: 'antigravityPermissions',
};

//----------------- ACCOUNT LIFECYCLE ------------
/** 退出登录或切换账号时清除临时图片票据，平台模式也适用。 */
export const AUTH_ACCOUNT_CHANGED_EVENT = 'auth-account-changed';

//----------------- MARKDOWN REFERENCE PLUGINS ------------
/** remark 引用插件（remarkFileReferences / remarkImageReferences）遇到这些节点类型时跳过整棵子树：链接、代码块、公式和 HTML 内部不做转换。 */
export const REMARK_SKIP_CONTAINER_RE = /^(?:link|linkReference|image|imageReference|code|math|inlineMath|html)$/;

/**
 * Tool name the backend gives an MCP server's request for input ("elicitation") when it
 * forwards it as a permission request. The permission banner draws it with the elicitation
 * panel, and the composer steps aside while one is open, as it does for a question.
 */
export const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

//----------------- SCHEDULED JOBS ------------

/**
 * Session-rotation periods (in days) offered for a scheduled task that reuses
 * a session; `0` stands for "never rotate" and is sent to the API as `null`.
 * Used by the scheduled-jobs edit form and the chat composer's task popover so
 * both offer the same choices.
 */
export const SCHEDULED_JOB_ROTATE_AFTER_DAYS_OPTIONS = [0, 1, 3, 7, 14, 30];

//----------------- KEYBOARD ESCAPE LAYERS ------------

/**
 * Matches an open layer that dismisses itself on Escape: a menu, a modal
 * dialog, or any overlay marked with `data-escape-layer`. Page-wide Escape
 * handlers (closing the code editor, stopping a running chat turn) check for it
 * with `document.querySelector` and step aside while one is open, so dismissing
 * the layer is all that Escape does.
 */
export const ESCAPE_LAYER_SELECTOR = '[data-escape-layer], [aria-modal="true"], [role="menu"]';

// ---------------------------

//----------------- PLUGIN LOCALIZATION ------------

/** Links installed manifest IDs to the settings resource shared by recommendation cards and tab labels. */
export const PLUGIN_TRANSLATION_KEYS = {
  'project-stats': 'starterPlugin',
  'web-terminal': 'terminalPlugin',
  'workspace-scheduled-prompts': 'scheduledPromptPlugin',
  'prism': 'prismCloudCLI',
  'session-manager': 'sessionManagerPlugin',
  'token-cost-calculator': 'tokenCostCalculatorPlugin',
  'task-queue': 'taskQueuePlugin',
  'claude-github-issue': 'githubIssuesBoardPlugin',
  'claude-usage': 'claudeUsagePlugin',
  'codex-usage': 'codexUsagePlugin',
  'glm-usage': 'glmUsagePlugin',
  'agent-monitor': 'agentMonitorPlugin',
} as const;

// ---------------------------

//----------------- MULTI-INSTANCE BOTS ------------

/** Strict UTF-8 serialized JSON byte ceiling for a Bot's L1 working state (matches backend `BOT_WORKING_STATE_MAX_BYTES`). */
export const BOT_WORKING_STATE_MAX_BYTES = 2048;

/** Maximum character length for a Bot's L0 `soulPrompt` (matches backend `BOT_SOUL_PROMPT_MAX_CHARS`). */
export const BOT_SOUL_PROMPT_MAX_CHARS = 8000;

/** Ordered list of Coordinator providers supported for project-scoped Bots. */
export { BOT_COORDINATOR_PROVIDERS } from '@shared/protocol/capabilities';

/** Custom browser event dispatched whenever a Bot is created, updated, archived, restored, or its L1 state changes. */
export const BOTS_CHANGED_EVENT = 'cloudcli:bots-changed';

/** Custom browser event dispatched (e.g. from CommandPalette) to open the sidebar's global Tasks Hub dialog. */
export const OPEN_TASKS_HUB_EVENT = 'cloudcli:open-tasks-hub';


//----------------- VOICE INPUT DISPLAY ------------
/** Number of recent 100ms RMS samples shown in the ephemeral composer waveform. */
export const VOICE_WAVE_HISTORY_SIZE = 24;
// ---------------------------

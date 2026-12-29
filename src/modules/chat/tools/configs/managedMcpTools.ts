/**
 * Display metadata and semantic input summarizers for CloudCLI's built-in managed
 * MCP servers (`cloudcli-bot`, `cloudcli-execution`, `cloudcli-scheduled-tasks`,
 * `cloudcli-browser`), plus friendly parsing for arbitrary third-party `mcp__*` ids.
 *
 * Consumers: `toolConfigs.ts`, `ToolRenderer.tsx`, `ToolGroupContainer.tsx`,
 * `toolGrouping.ts`, `PermissionRequestsBanner.tsx`, and `managedMcpTools.test.tsx`.
 */

type ManagedMcpServerId =
  | 'cloudcli-bot'
  | 'cloudcli-execution'
  | 'cloudcli-scheduled-tasks'
  | 'cloudcli-browser';

type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

type ManagedMcpToolSpec = {
  server: ManagedMcpServerId;
  tool: string;
  serverKey: string;
  defaultServerLabel: string;
  titleKey: string;
  defaultTitle: string;
  descriptionKey: string;
  defaultDescription: string;
  riskLevel: 'read' | 'write' | 'destructive';
  summarizeInput?: (input: Record<string, unknown>, translate: TranslateFn) => string | null;
};

export type ResolvedMcpToolPresentation = {
  /** Whether the raw tool name is an MCP tool (managed or third-party). */
  isMcp: boolean;
  /** Whether this tool belongs to one of CloudCLI's built-in managed MCP servers. */
  isManaged: boolean;
  /** Canonical server identifier when parsed from `mcp__<server>__<tool>` or managed registry. */
  serverId: string | null;
  /** Human-readable server badge label (localized for managed servers). */
  serverLabel: string | null;
  /** Human-readable tool title (localized for managed servers). */
  title: string;
  /** Concise one-line explanation of what the tool does (present for managed tools). */
  description: string | null;
  /** Semantic one-line summary of the tool's arguments, or null when nothing meaningful exists. */
  inputSummary: string | null;
  /** Risk classification used for subtle styling cues in permission cards. */
  riskLevel: 'read' | 'write' | 'destructive' | null;
  /** Original provider tool identifier for diagnostics / expandable details. */
  rawToolName: string;
};

const MCP_NAMESPACED_PATTERN = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/;

function truncateText(text: string, maxLen = 64): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return '';
  }
  return normalized.length > maxLen ? `${normalized.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…` : normalized;
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function readStringArrayLength(value: unknown): number {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).length : 0;
}

function fallbackTranslate(key: string, options?: Record<string, unknown>): string {
  const fallback = typeof options?.defaultValue === 'string' ? options.defaultValue : key;
  if (!options) {
    return fallback;
  }
  return fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const replacement = options[name];
    return replacement === undefined || replacement === null ? '' : String(replacement);
  });
}

function formatMemoryCategory(category: string, t: TranslateFn): string {
  const defaults: Record<string, string> = {
    decision: 'Decision',
    experience: 'Experience',
    preference: 'Preference',
    observation: 'Observation',
  };
  if (!defaults[category]) {
    return category;
  }
  return t(`chat:managedMcp.memoryCategories.${category}`, { defaultValue: defaults[category] });
}

const SERVER_LABELS: Record<ManagedMcpServerId, { key: string; defaultLabel: string }> = {
  'cloudcli-bot': {
    key: 'chat:managedMcp.servers.bot',
    defaultLabel: 'Bot Memory',
  },
  'cloudcli-execution': {
    key: 'chat:managedMcp.servers.execution',
    defaultLabel: 'Orchestration',
  },
  'cloudcli-scheduled-tasks': {
    key: 'chat:managedMcp.servers.scheduledTasks',
    defaultLabel: 'Schedules',
  },
  'cloudcli-browser': {
    key: 'chat:managedMcp.servers.browser',
    defaultLabel: 'Browser',
  },
};

function defineManagedTool(spec: Omit<ManagedMcpToolSpec, 'serverKey' | 'defaultServerLabel' | 'titleKey' | 'descriptionKey'>): ManagedMcpToolSpec {
  const serverMeta = SERVER_LABELS[spec.server];
  return {
    ...spec,
    serverKey: serverMeta.key,
    defaultServerLabel: serverMeta.defaultLabel,
    titleKey: `chat:managedMcp.tools.${spec.tool}.title`,
    descriptionKey: `chat:managedMcp.tools.${spec.tool}.description`,
  };
}

const MANAGED_MCP_TOOL_SPECS: readonly ManagedMcpToolSpec[] = [
  // ---- cloudcli-bot (8 tools) ----
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_agenda',
    defaultTitle: 'Manage Workbench Agenda',
    defaultDescription: 'Inspect, update, schedule autonomous checks, or resolve items on this Bot’s single-source-of-truth workbench agenda.',
    riskLevel: 'write',
    summarizeInput: (input, t) => {
      const act = readString(input, 'action');
      const title = readString(input, 'title', 'resolutionNote', 'detail');
      if (act === 'list') {
        return t('chat:managedMcp.summaries.readBotState', { defaultValue: 'Current profile & workbench' });
      }
      if (act === 'resolve') {
        const outcome = readString(input, 'outcome');
        return [outcome, title ? truncateText(title, 44) : readString(input, 'id')].filter(Boolean).join(' · ') || null;
      }
      return title ? truncateText(title, 56) : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_state_get',
    defaultTitle: 'Read Bot Workbench',
    defaultDescription: 'Read this Bot’s role profile, current workbench goals/blockers, and recent active memories.',
    riskLevel: 'read',
    summarizeInput: (_input, t) => t('chat:managedMcp.summaries.readBotState', { defaultValue: 'Current profile & workbench' }),
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_state_patch',
    defaultTitle: 'Update Bot Workbench',
    defaultDescription: 'Update this Bot’s active goals, blockers, or next wakeup note.',
    riskLevel: 'write',
    summarizeInput: (input, t) => {
      const parts: string[] = [];
      const goals = readStringArrayLength(input.activeGoals);
      const blockers = readStringArrayLength(input.blockers);
      const wakeup = readString(input, 'nextWakeupNote');
      if (goals > 0) {
        parts.push(t('chat:managedMcp.summaries.goalsCount', { count: goals, defaultValue: '{{count}} goals' }));
      }
      if (blockers > 0) {
        parts.push(t('chat:managedMcp.summaries.blockersCount', { count: blockers, defaultValue: '{{count}} blockers' }));
      }
      if (wakeup) {
        parts.push(truncateText(wakeup, 36));
      }
      return parts.length > 0 ? parts.join(' · ') : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_memory_recall',
    defaultTitle: 'Search Bot Memory',
    defaultDescription: 'Search this Bot’s saved experiences, decisions, and preferences.',
    riskLevel: 'read',
    summarizeInput: (input, t) => {
      const query = readString(input, 'query');
      return query
        ? truncateText(query, 56)
        : t('chat:managedMcp.summaries.recentMemories', { defaultValue: 'Recent memories' });
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_memory_read',
    defaultTitle: 'Read Knowledge Document',
    defaultDescription: 'Read an external read-only knowledge base document by its qmd:// URI.',
    riskLevel: 'read',
    summarizeInput: (input) => {
      const uri = readString(input, 'uri');
      if (!uri) {
        return null;
      }
      const fromLine = typeof input.fromLine === 'number' && Number.isFinite(input.fromLine)
        ? Math.floor(input.fromLine)
        : null;
      const suffix = fromLine && fromLine > 1 ? ` (L${fromLine}+)` : '';
      return truncateText(`${uri}${suffix}`, 60);
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_memory_retain',
    defaultTitle: 'Save Bot Memory',
    defaultDescription: 'Save a durable experience, decision, observation, or preference to this Bot’s memory ledger.',
    riskLevel: 'write',
    summarizeInput: (input, t) => {
      const content = readString(input, 'content');
      const category = readString(input, 'category');
      if (content && category) {
        return `[${formatMemoryCategory(category, t)}] ${truncateText(content, 52)}`;
      }
      if (content) {
        return truncateText(content, 56);
      }
      return null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_memory_invalidate',
    defaultTitle: 'Invalidate Bot Memory',
    defaultDescription: 'Mark an outdated or incorrect memory record as invalidated and remove it from active recall.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const targetId = readString(input, 'targetRecordId');
      return targetId ? truncateText(targetId, 48) : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-bot',
    tool: 'bot_profile_propose',
    defaultTitle: 'Propose Bot Persona',
    defaultDescription: 'Propose an updated persona & operating rules draft for user review (read-only until applied).',
    riskLevel: 'read',
    summarizeInput: (input) => {
      const summary = readString(input, 'summary', 'soulPrompt');
      return summary ? truncateText(summary, 56) : null;
    },
  }),

  // ---- cloudcli-execution ----
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_capabilities',
    defaultTitle: 'Check Orchestration Capacity',
    defaultDescription: 'Inspect available engines, models, and worker concurrency slots.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'provider') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_dispatch',
    defaultTitle: 'Dispatch Worker Task',
    defaultDescription: 'Dispatch one or more isolated background worker tasks under the session permission limit.',
    riskLevel: 'write',
    summarizeInput: (input, t) => {
      if (Array.isArray(input.tasks) && input.tasks.length > 0) {
        return t('chat:managedMcp.summaries.batchTasks', {
          count: input.tasks.length,
          defaultValue: '{{count}} tasks in batch',
        });
      }
      const prompt = readString(input, 'prompt');
      const provider = readString(input, 'provider');
      if (provider && prompt) {
        return `${provider} · ${truncateText(prompt, 44)}`;
      }
      return prompt ? truncateText(prompt, 56) : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_ack',
    defaultTitle: 'Acknowledge Task Results',
    defaultDescription: 'Stop pending notifications for results already handled.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'taskId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_batch_seal',
    defaultTitle: 'Seal Task Batch',
    defaultDescription: 'Seal a batch so all finished worker tasks report back together.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'batchId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_continue',
    defaultTitle: 'Continue Worker Task',
    defaultDescription: 'Send follow-up rework instructions to an existing worker session and worktree.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const prompt = readString(input, 'prompt');
      return prompt ? truncateText(prompt, 56) : (readString(input, 'taskId') || null);
    },
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_get',
    defaultTitle: 'Inspect Worker Task',
    defaultDescription: 'Check a worker task’s status, Git diff summary, and latest reply.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'taskId', 'runId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_list',
    defaultTitle: 'List Worker Tasks',
    defaultDescription: 'List orchestrated worker tasks belonging to this session.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'batchId', 'projectPath') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_cancel',
    defaultTitle: 'Cancel Worker Task',
    defaultDescription: 'Cancel a running or queued worker task.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'reason', 'taskId', 'runId', 'requestId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_merge',
    defaultTitle: 'Merge Task Branch',
    defaultDescription: 'Merge a completed worker task’s worktree branch back into the target branch.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'message', 'taskId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-execution',
    tool: 'task_cleanup',
    defaultTitle: 'Clean Up Task Worktree',
    defaultDescription: 'Remove a finished worker task’s temporary worktree and optional branch.',
    riskLevel: 'destructive',
    summarizeInput: (input) => readString(input, 'taskId') || null,
  }),

  // ---- cloudcli-scheduled-tasks (6 tools) ----
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'create_scheduled_task',
    defaultTitle: 'Create Scheduled Task',
    defaultDescription: 'Create a recurring cron schedule or one-off scheduled prompt run.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const name = readString(input, 'name', 'prompt');
      const schedule = readString(input, 'cron', 'runAt');
      if (name && schedule) {
        return `${truncateText(name, 36)} · ${schedule}`;
      }
      return name ? truncateText(name, 56) : (schedule || null);
    },
  }),
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'list_scheduled_tasks',
    defaultTitle: 'List Scheduled Tasks',
    defaultDescription: 'List scheduled tasks, their next run time, and latest status.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'projectPath', 'sessionId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'update_scheduled_task',
    defaultTitle: 'Update Scheduled Task',
    defaultDescription: 'Modify a scheduled task’s prompt, timing, or enabled state.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'name', 'cron', 'runAt', 'id') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'delete_scheduled_task',
    defaultTitle: 'Delete Scheduled Task',
    defaultDescription: 'Permanently delete a scheduled task and its run history.',
    riskLevel: 'destructive',
    summarizeInput: (input) => readString(input, 'id') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'run_scheduled_task_now',
    defaultTitle: 'Run Scheduled Task Now',
    defaultDescription: 'Trigger a scheduled task immediately without altering its schedule.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'id') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-scheduled-tasks',
    tool: 'get_scheduled_task_runs',
    defaultTitle: 'Inspect Task Runs',
    defaultDescription: 'Read recent execution records and outcomes for a scheduled task.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'id') || null,
  }),

  // ---- cloudcli-browser (14 tools) ----
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_create_session',
    defaultTitle: 'Start Browser Session',
    defaultDescription: 'Launch an agent-controlled browser session.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'profileName') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_list_sessions',
    defaultTitle: 'List Browser Sessions',
    defaultDescription: 'List active remote browser sessions.',
    riskLevel: 'read',
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_snapshot',
    defaultTitle: 'Capture Page Snapshot',
    defaultDescription: 'Capture page metadata, visible text, and screenshot of the current tab.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'sessionId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_take_screenshot',
    defaultTitle: 'Take Screenshot',
    defaultDescription: 'Capture a fresh screenshot of the current browser tab.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'sessionId') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_navigate',
    defaultTitle: 'Open Web Page',
    defaultDescription: 'Navigate the controlled browser session to an HTTP or HTTPS URL.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const url = readString(input, 'url');
      return url ? truncateText(url, 60) : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_click',
    defaultTitle: 'Click Element',
    defaultDescription: 'Click a page element by text, CSS selector, or coordinates.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const target = readString(input, 'text', 'selector');
      if (target) {
        return truncateText(target, 56);
      }
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        return `(${input.x}, ${input.y})`;
      }
      return null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_type',
    defaultTitle: 'Type in Browser',
    defaultDescription: 'Type text into the focused field or matching CSS selector.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const text = readString(input, 'text');
      return text ? truncateText(text, 56) : (readString(input, 'selector') || null);
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_fill_form',
    defaultTitle: 'Fill Web Form',
    defaultDescription: 'Fill multiple web form inputs by CSS selector.',
    riskLevel: 'write',
    summarizeInput: (input, t) => {
      const count = Array.isArray(input.fields) ? input.fields.length : 0;
      return count > 0
        ? t('chat:managedMcp.summaries.formFieldsCount', { count, defaultValue: '{{count}} fields' })
        : null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_press_key',
    defaultTitle: 'Press Key',
    defaultDescription: 'Send a keyboard shortcut or key press to the browser.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'key') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_select_option',
    defaultTitle: 'Select Dropdown Option',
    defaultDescription: 'Select one or more option values in a page dropdown.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'selector') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_upload_file',
    defaultTitle: 'Upload Local File',
    defaultDescription: 'Attach local host files to a web page file input.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      if (Array.isArray(input.paths)) {
        const first = input.paths.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
        if (first) {
          const base = first.split('/').pop() || first;
          return input.paths.length > 1 ? `${base} (+${input.paths.length - 1})` : base;
        }
      }
      return null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_wait_for',
    defaultTitle: 'Wait for Page',
    defaultDescription: 'Wait for visible text, a URL match, or a short delay.',
    riskLevel: 'read',
    summarizeInput: (input) => readString(input, 'text', 'url') || null,
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_tabs',
    defaultTitle: 'Manage Browser Tabs',
    defaultDescription: 'List, open, switch, or close tabs in the browser session.',
    riskLevel: 'write',
    summarizeInput: (input) => {
      const action = readString(input, 'action');
      const url = readString(input, 'url');
      if (action && url) {
        return `${action} · ${truncateText(url, 40)}`;
      }
      return action || url || null;
    },
  }),
  defineManagedTool({
    server: 'cloudcli-browser',
    tool: 'browser_close_session',
    defaultTitle: 'Close Browser Session',
    defaultDescription: 'Close an agent-controlled browser session.',
    riskLevel: 'write',
    summarizeInput: (input) => readString(input, 'sessionId') || null,
  }),
];

const SPEC_BY_SERVER_AND_TOOL = new Map<string, ManagedMcpToolSpec>();
const SPEC_BY_TOOL = new Map<string, ManagedMcpToolSpec>();

for (const spec of MANAGED_MCP_TOOL_SPECS) {
  SPEC_BY_SERVER_AND_TOOL.set(`${spec.server}:${spec.tool}`, spec);
  SPEC_BY_TOOL.set(spec.tool, spec);
}

/**
 * Parses `mcp__<server>__<tool>` into its server and tool segments, or null for non-MCP names.
 * Used by `toolConfigs.ts` and `managedMcpTools.ts`.
 */
export function parseNamespacedMcpToolName(toolName: string): { server: string; tool: string } | null {
  const match = MCP_NAMESPACED_PATTERN.exec(toolName);
  if (!match) {
    return null;
  }
  return { server: match[1], tool: match[2] };
}

function findManagedMcpSpecByParts(server: string, tool: string): ManagedMcpToolSpec | null {
  if (!tool) {
    return null;
  }
  if (server) {
    return SPEC_BY_SERVER_AND_TOOL.get(`${server}:${tool}`) ?? null;
  }
  return SPEC_BY_TOOL.get(tool) ?? null;
}

/**
 * Looks up a built-in CloudCLI managed MCP tool specification by full namespaced id
 * (`mcp__cloudcli-bot__bot_memory_retain`) or bare tool name (`bot_memory_retain`).
 */
function findManagedMcpSpec(toolName: string): ManagedMcpToolSpec | null {
  const parsed = parseNamespacedMcpToolName(toolName);
  if (parsed) {
    return findManagedMcpSpecByParts(parsed.server, parsed.tool);
  }
  return SPEC_BY_TOOL.get(toolName) ?? null;
}

/**
 * Extracts the wrapped server, tool name, and arguments from an Antigravity
 * `call_mcp_tool` invocation, or returns null for other tools.
 * Used by `toolConfigs.ts`, `ToolRenderer.tsx`, and `managedMcpTools.ts`.
 */
export function unwrapAntigravityMcpCall(
  toolName: string,
  input: unknown,
): { server: string; tool: string; args: unknown } | null {
  if (toolName !== 'call_mcp_tool') {
    return null;
  }
  const record = parseInputRecord(input);
  if (!record) {
    return null;
  }
  const server = readString(record, 'ServerName', 'serverName');
  const tool = readString(record, 'ToolName', 'toolName');
  if (!server && !tool) {
    return null;
  }
  const rawArgs = record.Arguments ?? record.arguments;
  const args = rawArgs === undefined ? undefined : (parseInputRecord(rawArgs) ?? rawArgs);
  return { server, tool, args };
}

/**
 * Formats an unknown third-party MCP server/tool identifier into a readable phrase
 * for permission dialogs (e.g. `create_issue` → `Create issue`).
 */
function humanizeMcpSegment(segment: string): string {
  const words = segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[_-]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  if (words.length === 0) {
    return segment;
  }
  return words
    .map((word, index) => (index === 0 ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word))
    .join(' ');
}

/**
 * Resolves display metadata for any tool call — localized title, source server badge,
 * short description, and semantic input summary for CloudCLI's managed MCP tools,
 * plus clean fallback formatting for third-party MCP tools.
 *
 * Used by `ToolRenderer`, `ToolGroupContainer`, `PermissionRequestsBanner`, and `toolConfigs`.
 */
export function resolveMcpToolPresentation(
  toolName: string,
  input?: unknown,
  translate: TranslateFn = fallbackTranslate,
): ResolvedMcpToolPresentation {
  const unwrapped = unwrapAntigravityMcpCall(toolName, input);
  if (unwrapped) {
    const spec = findManagedMcpSpecByParts(unwrapped.server, unwrapped.tool);
    const unwrappedArgs = unwrapped.args && typeof unwrapped.args === 'object' && !Array.isArray(unwrapped.args)
      ? (unwrapped.args as Record<string, unknown>)
      : null;
    const rawToolName = [unwrapped.server, unwrapped.tool].filter(Boolean).join('/') || toolName;

    if (spec) {
      return {
        isMcp: true,
        isManaged: true,
        serverId: spec.server,
        serverLabel: translate(spec.serverKey, { defaultValue: spec.defaultServerLabel }),
        title: translate(spec.titleKey, { defaultValue: spec.defaultTitle }),
        description: translate(spec.descriptionKey, { defaultValue: spec.defaultDescription }),
        inputSummary: unwrappedArgs && spec.summarizeInput ? spec.summarizeInput(unwrappedArgs, translate) : null,
        riskLevel: spec.riskLevel,
        rawToolName,
      };
    }

    return {
      isMcp: true,
      isManaged: false,
      serverId: unwrapped.server || null,
      serverLabel: unwrapped.server || null,
      title: unwrapped.tool ? humanizeMcpSegment(unwrapped.tool) : 'MCP',
      description: null,
      inputSummary: null,
      riskLevel: null,
      rawToolName,
    };
  }

  const parsed = parseNamespacedMcpToolName(toolName);
  const spec = findManagedMcpSpec(toolName);
  const recordInput = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null;

  if (spec) {
    return {
      isMcp: true,
      isManaged: true,
      serverId: spec.server,
      serverLabel: translate(spec.serverKey, { defaultValue: spec.defaultServerLabel }),
      title: translate(spec.titleKey, { defaultValue: spec.defaultTitle }),
      description: translate(spec.descriptionKey, { defaultValue: spec.defaultDescription }),
      inputSummary: recordInput && spec.summarizeInput ? spec.summarizeInput(recordInput, translate) : null,
      riskLevel: spec.riskLevel,
      rawToolName: toolName,
    };
  }

  if (parsed) {
    return {
      isMcp: true,
      isManaged: false,
      serverId: parsed.server,
      serverLabel: parsed.server,
      title: humanizeMcpSegment(parsed.tool),
      description: null,
      inputSummary: null,
      riskLevel: null,
      rawToolName: toolName,
    };
  }

  return {
    isMcp: false,
    isManaged: false,
    serverId: null,
    serverLabel: null,
    title: toolName,
    description: null,
    inputSummary: null,
    riskLevel: null,
    rawToolName: toolName,
  };
}

/**
 * Returns a localized readable label for a managed MCP tool, or null for non-managed tools.
 * Used by `formatToolDisplayName` in `toolConfigs.ts`.
 */
export function getManagedMcpToolTitle(
  toolName: string,
  translate: TranslateFn = fallbackTranslate,
): string | null {
  const spec = findManagedMcpSpec(toolName);
  if (!spec) {
    return null;
  }
  return translate(spec.titleKey, { defaultValue: spec.defaultTitle });
}

/**
 * Returns a semantic one-line argument summary for a managed MCP tool, or null when unmapped.
 * Used by `toolConfigs.ts`, `ToolRenderer.tsx`, and `ToolGroupContainer.tsx`.
 */
export function summarizeManagedMcpToolInput(
  toolName: string,
  input: unknown,
  translate: TranslateFn = fallbackTranslate,
): string | null {
  const unwrapped = unwrapAntigravityMcpCall(toolName, input);
  if (unwrapped) {
    const spec = findManagedMcpSpecByParts(unwrapped.server, unwrapped.tool);
    if (!spec?.summarizeInput || !unwrapped.args || typeof unwrapped.args !== 'object' || Array.isArray(unwrapped.args)) {
      return null;
    }
    return spec.summarizeInput(unwrapped.args as Record<string, unknown>, translate);
  }

  const spec = findManagedMcpSpec(toolName);
  if (!spec?.summarizeInput || !input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  return spec.summarizeInput(input as Record<string, unknown>, translate);
}

function parseInputRecord(input: unknown): Record<string, unknown> | null {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** Chat grouping and rendering keep managed task creation receipts in their own row. */
export function isScheduledTaskCreation(name: string, input?: unknown): boolean {
  const call = unwrapAntigravityMcpCall(name, input);
  const spec = call ? findManagedMcpSpecByParts(call.server, call.tool) : findManagedMcpSpec(name);
  return spec?.server === 'cloudcli-scheduled-tasks' && spec.tool === 'create_scheduled_task';
}

/**
 * Returns true when a tool call invokes `bot_profile_propose`, including bare names,
 * `mcp__cloudcli-bot__bot_profile_propose`, and Antigravity's `call_mcp_tool` wrapper.
 * Used by `ToolRenderer.tsx` and `toolGrouping.ts`.
 */
export function isBotProfileProposalTool(toolName: string, toolInput?: unknown): boolean {
  if (toolName === 'bot_profile_propose' || toolName === 'mcp__cloudcli-bot__bot_profile_propose') {
    return true;
  }
  const call = unwrapAntigravityMcpCall(toolName, toolInput);
  return call?.tool === 'bot_profile_propose' && (!call.server || call.server === 'cloudcli-bot');
}

/**
 * Extracts the underlying `bot_profile_propose` payload from either a direct call
 * or an Antigravity `call_mcp_tool` wrapper (`Arguments` / `arguments`).
 * Used by `ToolRenderer.tsx`.
 */
export function unwrapBotProfileProposalInput(toolName: string, toolInput: unknown): unknown {
  const call = unwrapAntigravityMcpCall(toolName, toolInput);
  return call?.args === undefined ? toolInput : call.args;
}

const BOT_READ_ONLY_MEMORY_TOOLS = new Set<string>([
  'bot_memory_recall',
  'bot_memory_read',
  'bot_state_get',
]);

/**
 * Resolves a read-only `cloudcli-bot` memory/knowledge tool call across bare names,
 * `mcp__cloudcli-bot__*` names, and Antigravity's `call_mcp_tool` wrapper.
 * Used by `botMemoryToolBadge.ts` to aggregate Bot-initiated memory lookups per turn.
 */
export function resolveBotMemoryReadOnlyTool(
  toolName: string,
  toolInput?: unknown,
): { tool: 'bot_memory_recall' | 'bot_memory_read' | 'bot_state_get'; args: Record<string, unknown> } | null {
  const unwrapped = unwrapAntigravityMcpCall(toolName, toolInput);
  if (unwrapped) {
    if (
      BOT_READ_ONLY_MEMORY_TOOLS.has(unwrapped.tool)
      && (!unwrapped.server || unwrapped.server === 'cloudcli-bot')
    ) {
      const args = parseInputRecord(unwrapped.args) ?? {};
      return {
        tool: unwrapped.tool as 'bot_memory_recall' | 'bot_memory_read' | 'bot_state_get',
        args,
      };
    }
    return null;
  }

  const spec = findManagedMcpSpec(toolName);
  if (!spec || spec.server !== 'cloudcli-bot' || !BOT_READ_ONLY_MEMORY_TOOLS.has(spec.tool)) {
    return null;
  }
  const args = parseInputRecord(toolInput) ?? {};
  return {
    tool: spec.tool as 'bot_memory_recall' | 'bot_memory_read' | 'bot_state_get',
    args,
  };
}

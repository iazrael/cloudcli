#!/usr/bin/env node
// The MCP executable must load the root environment bootstrap before reading configuration.
// eslint-disable-next-line boundaries/no-unknown
import '../../load-env.js';

import {
  mcpJson,
  readMcpNumber,
  readMcpOptionalString,
  readMcpString,
  serveMcpStdio,
  type McpToolDefinition,
} from '@/shared/mcp-stdio.js';

const apiUrl = (process.env.CLOUDCLI_SCHEDULED_JOBS_API_URL
  || 'http://127.0.0.1:3001/api/scheduled-jobs-mcp').replace(/\/$/, '');
const apiToken = process.env.CLOUDCLI_SCHEDULED_JOBS_MCP_TOKEN || '';
// Which engine this copy of the bridge belongs to, so a task created without an
// explicit provider defaults to the engine that created it.
const providerId = process.env.CLOUDCLI_SCHEDULED_JOBS_PROVIDER || '';
const API_TIMEOUT_MS = Number.parseInt(process.env.CLOUDCLI_SCHEDULED_JOBS_API_TIMEOUT_MS || '30000', 10);

/** The machine's IANA zone, so "09:00" means the user's 09:00 by default. */
function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

async function callScheduledJobsApi(toolName: string, input: Record<string, unknown>) {
  if (!apiToken) {
    throw new Error('CLOUDCLI_SCHEDULED_JOBS_MCP_TOKEN is not configured.');
  }

  const response = await fetch(`${apiUrl}/tools/${encodeURIComponent(toolName)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...input,
      context: {
        provider: providerId || undefined,
        timezone: localTimezone(),
      },
    }),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });

  const data = await response.json() as {
    success?: boolean;
    data?: unknown;
    error?: string | { message?: string };
  };
  if (!response.ok || data.success === false) {
    const message = typeof data.error === 'string' ? data.error : data.error?.message;
    throw new Error(message || `Scheduled tasks API request failed (${response.status})`);
  }
  return data.data;
}

const cronDescription =
  "Five-field cron expression (minute hour day month weekday), e.g. '0 9 * * 1-5' for weekdays at 09:00. "
  + 'Use this for a recurring task; use runAt instead for a one-off.';

const runAtDescription =
  'ISO 8601 instant for a one-off task, e.g. "2026-09-23T16:12:00+02:00". It fires once and then '
  + 'completes; do not pass cron at the same time.';

const rotateAfterDaysDescription =
  'Reused sessions only: once the bound session is this many days old, the next run moves to a fresh '
  + 'session and archives the old one, so the sidebar keeps one live session while it stays fast to open. '
  + 'Whole days (1-365); 0 turns rotation off.';

const tools: McpToolDefinition[] = [
  {
    name: 'create_scheduled_task',
    title: '创建定时任务',
    description:
      'Create a scheduled task that sends a prompt: a recurring task on a cron schedule, or a one-off at '
      + 'a specific instant (runAt) that fires once and then completes. Pass exactly one of cron or runAt. '
      + 'sessionMode decides where each occurrence goes: '
      + "'reuse' sends every run into one existing session, 'new' creates a fresh session "
      + 'per occurrence. Tasks default to reusing the session that called this tool; a conflicting occurrence '
      + 'is skipped while that session is busy, never interrupting a run in progress.',
    annotations: { title: '创建定时任务', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Short task name; derived from the prompt when omitted.' },
        prompt: { type: 'string', description: 'The prompt to send on every run.' },
        cron: { type: 'string', description: cronDescription },
        runAt: { type: 'string', description: runAtDescription },
        timezone: { type: 'string', description: 'IANA timezone; defaults to this machine\'s timezone.' },
        sessionId: { type: 'string', description: 'Bind runs to this existing session (forces sessionMode "reuse").' },
        sessionMode: {
          type: 'string',
          enum: ['reuse', 'new'],
          description:
            "'reuse': every run goes into one existing session (the calling session by default); a "
            + 'conflicting occurrence is skipped while that session is busy, so runs never interrupt it. '
            + "'new': each run creates its own session in the workspace, so occurrences never collide. "
            + 'Defaults to "reuse" when the calling session can be identified, otherwise falls back to "new".',
        },
        projectPath: { type: 'string', description: 'Workspace for the task. Required for sessionMode "new" unless a running session lets it be inferred; for "reuse" the bound session\'s workspace wins.' },
        provider: { type: 'string', description: 'Engine for new sessions; defaults to the calling engine.' },
        rotateAfterDays: { type: 'number', description: rotateAfterDaysDescription },
        permissionMode: { type: 'string', description: 'Permission mode for runs; defaults to bypassPermissions.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'list_scheduled_tasks',
    title: '查看定时任务',
    description:
      'List scheduled tasks with their schedule, next run, last status, and where each run goes. Scoped to '
      + 'the calling workspace when it can be inferred; pass projectPath to look at another workspace.',
    annotations: { title: '查看定时任务', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Only tasks in this workspace.' },
        sessionId: { type: 'string', description: 'Only tasks bound to this session.' },
      },
    },
  },
  {
    name: 'update_scheduled_task',
    title: '更新定时任务',
    description:
      'Update a scheduled task: name, prompt, schedule (cron for recurring, or runAt for a one-off; pass '
      + 'one at a time), timezone, permission mode, or enabled state (set enabled=false to pause it, true to '
      + 'resume), or session rotation (rotateAfterDays, reused sessions only). The session binding (reuse vs '
      + 'new, sessionId) cannot be changed here; delete the task and '
      + 'create a new one to switch it.',
    annotations: { title: '更新定时任务', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id from list_scheduled_tasks.' },
        name: { type: 'string' },
        prompt: { type: 'string' },
        cron: { type: 'string', description: cronDescription },
        runAt: { type: 'string', description: runAtDescription },
        timezone: { type: 'string' },
        permissionMode: { type: 'string' },
        rotateAfterDays: { type: 'number', description: rotateAfterDaysDescription },
        enabled: { type: 'boolean' },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_scheduled_task',
    title: '删除定时任务',
    description: 'Delete a scheduled task and its run history.',
    annotations: { title: '删除定时任务', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Task id from list_scheduled_tasks.' } },
      required: ['id'],
    },
  },
  {
    name: 'run_scheduled_task_now',
    title: '立即运行定时任务',
    description:
      'Start a task immediately without changing its schedule. Returns the run id; the run continues in '
      + 'the background, and its outcome appears in get_scheduled_task_runs.',
    annotations: { title: '立即运行定时任务', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Task id from list_scheduled_tasks.' } },
      required: ['id'],
    },
  },
  {
    name: 'get_scheduled_task_runs',
    title: '查看任务运行记录',
    description:
      'Show recent runs of a task: status (running/succeeded/failed/skipped/missed), error, session, and '
      + 'timestamps. Useful for checking whether a task has been succeeding.',
    annotations: { title: '查看任务运行记录', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id from list_scheduled_tasks.' },
        limit: { type: 'number', description: 'How many runs to return (1-50, default 50).' },
      },
      required: ['id'],
    },
  },
];

async function callTool(name: string, args: Record<string, unknown>) {
  switch (name) {
    case 'create_scheduled_task':
      return mcpJson(await callScheduledJobsApi(name, {
        name: readMcpOptionalString(args.name),
        prompt: readMcpString(args.prompt, 'prompt'),
        cron: readMcpOptionalString(args.cron),
        runAt: readMcpOptionalString(args.runAt),
        timezone: readMcpOptionalString(args.timezone),
        sessionId: readMcpOptionalString(args.sessionId),
        sessionMode: readMcpOptionalString(args.sessionMode),
        projectPath: readMcpOptionalString(args.projectPath),
        provider: readMcpOptionalString(args.provider),
        permissionMode: readMcpOptionalString(args.permissionMode),
        rotateAfterDays: readMcpNumber(args.rotateAfterDays),
      }));
    case 'list_scheduled_tasks':
      return mcpJson(await callScheduledJobsApi(name, {
        projectPath: readMcpOptionalString(args.projectPath),
        sessionId: readMcpOptionalString(args.sessionId),
      }));
    case 'update_scheduled_task':
      return mcpJson(await callScheduledJobsApi(name, {
        id: readMcpString(args.id, 'id'),
        name: readMcpOptionalString(args.name),
        prompt: readMcpOptionalString(args.prompt),
        cron: readMcpOptionalString(args.cron),
        runAt: readMcpOptionalString(args.runAt),
        timezone: readMcpOptionalString(args.timezone),
        permissionMode: readMcpOptionalString(args.permissionMode),
        rotateAfterDays: readMcpNumber(args.rotateAfterDays),
        enabled: typeof args.enabled === 'boolean' ? args.enabled : undefined,
      }));
    case 'delete_scheduled_task':
      return mcpJson(await callScheduledJobsApi(name, { id: readMcpString(args.id, 'id') }));
    case 'run_scheduled_task_now':
      return mcpJson(await callScheduledJobsApi(name, { id: readMcpString(args.id, 'id') }));
    case 'get_scheduled_task_runs':
      return mcpJson(await callScheduledJobsApi(name, {
        id: readMcpString(args.id, 'id'),
        limit: readMcpNumber(args.limit),
      }));
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

serveMcpStdio({
  serverName: 'cloudcli-scheduled-tasks',
  tools,
  callTool,
});

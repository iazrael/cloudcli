/**
 * Centralized tool configuration registry
 * Defines display behavior for all tool types 
 */

import {
  canonicalToolName,
  pickCommandField,
  pickEditSides,
  pickFilePath,
  pickWriteContent,
} from '@/modules/chat/tools/toolTaxonomy';
import {
  getManagedMcpToolTitle,
  isScheduledTaskCreation,
  parseNamespacedMcpToolName,
  unwrapAntigravityMcpCall,
} from '@/modules/chat/tools/configs/managedMcpTools';
import { parseToolPayload } from '@/modules/chat/utils/messageTransforms';
import type { TodoItem } from '@/shared/types';

/** A file card's title: the touched file's basename. */
const fileNameTitle = (input: unknown): string => {
  const rawPath = pickFilePath(input) || 'file';
  return rawPath.split('/').pop() || rawPath;
};

export type ToolDisplayConfig = {
  input: {
    type: 'one-line' | 'collapsible' | 'plan' | 'hidden';
    // One-line config
    icon?: string;
    label?: string;
    getValue?: (input: any) => string;
    getSecondary?: (input: any) => string | undefined;
    action?: 'copy' | 'open-file' | 'jump-to-results' | 'none';
    style?: string;
    wrapText?: boolean;
    colorScheme?: {
      primary?: string;
      secondary?: string;
      background?: string;
      border?: string;
      icon?: string;
    };
    // Collapsible config
    title?: string | ((input: any) => string);
    defaultOpen?: boolean;
    contentType?: 'diff' | 'markdown' | 'file-list' | 'todo-list' | 'text' | 'task' | 'question-answer';
    getContentProps?: (input: any, helpers?: any) => any;
    actionButton?: 'file-button' | 'none';
  };
  result?: {
    hidden?: boolean;
    /** Static, or resolved against the call's input when a row only partly suppresses. */
    hideOnSuccess?: boolean | ((input: any) => boolean);
    type?: 'one-line' | 'collapsible' | 'plan' | 'special';
    title?: string | ((result: any) => string);
    defaultOpen?: boolean;
    // Special result handlers
    contentType?: 'markdown' | 'file-list' | 'todo-list' | 'text' | 'success-message' | 'task' | 'question-answer' | 'background-tasks';
    getMessage?: (result: any) => string;
    getContentProps?: (result: any, context?: { toolName: string }) => any;
  };
};

/**
 * Input keys that identify what a call operated on, most specific first. Used
 * to summarize a tool this registry has no entry for.
 */
const DESCRIPTIVE_INPUT_KEYS = [
  'command', 'cmd', 'file_path', 'path', 'filePath', 'pattern', 'query', 'url',
  'prompt', 'content', 'title', 'message', 'reason', 'description', 'name',
  'selector', 'text', 'skill', 'taskId', 'id',
] as const;

/** Builds a one-line summary of an unmapped tool's input. */
function summarizeToolInput(input: unknown): string {
  if (typeof input === 'string') {
    return input.length > 80 ? `${input.slice(0, 80)}…` : input || 'Parameters';
  }
  if (!input || typeof input !== 'object') {
    return 'Parameters';
  }

  const record = input as Record<string, unknown>;
  for (const key of DESCRIPTIVE_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      const single = value.replace(/\s+/g, ' ').trim();
      return single.length > 80 ? `${single.slice(0, 80)}…` : single;
    }
  }

  const keys = Object.keys(record);
  return keys.length > 0 ? keys.slice(0, 3).join(', ') : 'Parameters';
}

/**
 * Turns a namespaced MCP tool id into something readable.
 *
 * Providers name MCP tools `mcp__<server>__<tool>`, which is accurate and
 * unreadable. The row leads with the action; the server that hosts it is
 * context, shown in the hover title rather than the line itself.
 *
 * Used by chat's ToolRenderer and the tool-group header to label rows.
 */
/**
 * Headers for the surfaces every provider is normalized onto.
 *
 * The canonical tool names are Claude's, so a Codex plan update would otherwise
 * announce itself as `TodoWrite`. Naming the surface instead of the tool keeps
 * the two providers reading as one product.
 */
const UNIFIED_TOOL_LABELS: Record<string, string> = {
  TodoWrite: 'Checklist',
  TodoRead: 'Checklist',
  AskUserQuestion: 'Question',
};

export function formatToolDisplayName(
  toolName: string,
  translate?: (key: string, options?: Record<string, unknown>) => string,
): string {
  // An engine alias (agy `write_file`, opencode `edit`) renders through its
  // canonical config, so its header names that card too.
  const canonical = canonicalToolName(toolName);
  const unifiedLabel = UNIFIED_TOOL_LABELS[canonical];
  if (unifiedLabel) {
    return unifiedLabel;
  }
  if (canonical !== toolName) {
    return canonical;
  }

  const managedTitle = getManagedMcpToolTitle(toolName, translate);
  if (managedTitle) {
    return managedTitle;
  }

  const mcpParsed = parseNamespacedMcpToolName(toolName);
  if (!mcpParsed) {
    return toolName;
  }
  return mcpParsed.tool;
}

/**
 * Returns the REPL prompt an MCP tool's row should lead its code preview
 * with, or null when the tool is not an obvious script runner. Matched
 * against the full namespaced id so either the server (`node_repl`) or the
 * tool (`js`) part can opt in; python wins over shell over js because names
 * like `mcp__py_tools__exec` must not fall through to the js rule.
 */
const MCP_EXEC_HINTS: Array<[RegExp, string]> = [
  [/python/i, '>>>'],
  [/(?:^|_)sh(?:$|_)|shell|bash|zsh|exec|command/i, '$'],
  [/\bjs\b|javascript|node|repl/i, '>'],
];

export function getMcpExecHint(toolName: string): string | null {
  if (!toolName.startsWith('mcp__')) {
    return null;
  }
  for (const [pattern, hint] of MCP_EXEC_HINTS) {
    if (pattern.test(toolName)) {
      return hint;
    }
  }
  return null;
}

function sortJsonKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
}

function containsJsonNumber(value: unknown): boolean {
  if (typeof value === 'number') {
    return true;
  }
  return value !== null && typeof value === 'object' && Object.values(value).some(containsJsonNumber);
}

// Defense-in-depth fallback for legacy/cached MCP text block wrappers; live and
// history paths are normalized on the server by `server/shared/mcp-tool-result.ts`.
function readWrappedMcpText(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { content, structured_content, structuredContent, ...otherFields } = value as Record<string, unknown>;
  const structured = structuredContent ?? structured_content;
  if (Object.values(otherFields).some((field) => field != null) || !Array.isArray(content) || content.length === 0) {
    return undefined;
  }
  if (!content.every((block: any) => block?.type === 'text' && typeof block.text === 'string'
    && Object.keys(block).every((key) => key === 'type' || key === 'text' || block[key] == null))) {
    return undefined;
  }

  const text = content.map((block: any) => block.text).join('\n');
  if (structured != null) {
    if (text.trim() === JSON.stringify(structured)) {
      return text || undefined;
    }
    try {
      const parsedText: unknown = JSON.parse(text);
      // JSON.parse can round distinct integers and decimals to the same Number.
      if (containsJsonNumber(parsedText) || containsJsonNumber(structured)) {
        return undefined;
      }
      if (JSON.stringify(parsedText, sortJsonKeys) !== JSON.stringify(structured, sortJsonKeys)) {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }
  return text || undefined;
}

/**
 * Flattens a tool result into displayable text, unwrapping the MCP content
 * array shape (`[{type: "text", text: "..."}]`) that MCP servers return and
 * stringifying anything else structured. For `mcp__*` tools the Codex SDK's
 * object wrapper (`{content: [...], structured_content}`) is unwrapped too,
 * but only when nothing would be lost in doing so; otherwise the raw output
 * stays.
 */
export function extractToolResultText(toolResult: any, toolName?: string): string {
  let content = toolResult?.content || '';

  if (typeof content === 'string') {
    try {
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        const textParts = parsed
          .filter((p: any) => p.type === 'text' && p.text)
          .map((p: any) => p.text);
        if (textParts.length > 0) {
          content = textParts.join('\n');
        }
      } else if (toolName?.startsWith('mcp__') || toolName === 'call_mcp_tool') {
        content = readWrappedMcpText(parsed) ?? content;
      }
    } catch {
      // Not JSON or not MCP format, use as-is
    }
  } else if (Array.isArray(content)) {
    const textParts = content
      .filter((p: any) => p.type === 'text' && p.text)
      .map((p: any) => p.text);
    if (textParts.length > 0) {
      content = textParts.join('\n');
    } else {
      content = JSON.stringify(content, null, 2);
    }
  } else if (typeof content === 'object' && content !== null) {
    content = JSON.stringify(content, null, 2);
  }

  return String(content);
}

// Keep the title in sync with the checklist, including the step in flight.
function checklistTitle(todos: TodoItem[]): string {
  if (todos.length === 0) {
    return 'Updating checklist';
  }

  const done = todos.filter((todo) => todo?.status === 'completed').length;
  const failed = todos.filter((todo) => todo?.status === 'failed').length;
  const skipped = todos.filter((todo) => todo?.status === 'skipped').length;
  const extras = [
    failed > 0 ? `${failed} failed` : '',
    skipped > 0 ? `${skipped} skipped` : '',
  ].filter(Boolean);
  const suffix = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
  const active = todos.find((todo) => todo?.status === 'in_progress');
  if (active) {
    return `${String(active.activeForm || active.content)} — ${done}/${todos.length}${suffix}`;
  }
  return done === todos.length
    ? `Done — ${done}/${todos.length}`
    : `${done}/${todos.length} done${suffix}`;
}

/** agy can encode the steps array as a JSON string inside the tool arguments. */
function readAgySteps(input: unknown): TodoItem[] | null {
  const args = parseToolPayload(input);
  if (!args || typeof args !== 'object' || !('steps' in args)) {
    return null;
  }

  const steps = parseToolPayload(args.steps);
  if (!Array.isArray(steps)) {
    return null;
  }

  const todos: TodoItem[] = [];
  for (const step of steps) {
    const { title, status } = step ?? {};
    if (
      typeof title !== 'string' || !title.trim()
      || (
        status !== 'pending'
        && status !== 'in_progress'
        && status !== 'done'
        && status !== 'completed'
        && status !== 'failed'
        && status !== 'skipped'
      )
    ) {
      // A partial list would report misleading totals. Preserve the raw input.
      return null;
    }
    todos.push({ content: title, status: status === 'done' ? 'completed' : status });
  }
  return todos;
}

export const TOOL_CONFIGS: Record<string, ToolDisplayConfig> = {
  // ============================================================================
  // COMMAND TOOLS
  // ============================================================================

  Bash: {
    input: {
      type: 'one-line',
      icon: 'terminal',
      getValue: (input) => pickCommandField(input),
      getSecondary: (input) => input.description || input.toolAction || input.toolSummary,
      action: 'copy',
      style: 'terminal',
      wrapText: true,
      colorScheme: {
        primary: 'text-green-400 font-mono',
        secondary: 'text-gray-400',
        background: '',
        border: 'border-green-500 dark:border-green-400',
        icon: 'text-green-500 dark:text-green-400'
      }
    },
    result: {
      hideOnSuccess: true,
      type: 'special'
    }
  },

  // Claude exposes a separate PowerShell tool on Windows. It is the same
  // interaction as Bash, so it gets the same command row rather than falling
  // through to the generic parameter dump.
  PowerShell: {
    input: {
      type: 'one-line',
      icon: 'terminal',
      getValue: (input) => input.command,
      getSecondary: (input) => input.description,
      action: 'copy',
      style: 'terminal',
      wrapText: true,
      colorScheme: {
        primary: 'text-green-400 font-mono',
        secondary: 'text-gray-400',
        background: '',
        border: 'border-green-500 dark:border-green-400',
        icon: 'text-green-500 dark:text-green-400'
      }
    },
    result: {
      hideOnSuccess: true,
      type: 'special'
    }
  },

  // ============================================================================
  // WEB TOOLS
  // ============================================================================

  WebSearch: {
    input: {
      type: 'one-line',
      label: 'Search',
      getValue: (input) => input.query || '',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-sky-400 dark:border-sky-500',
        icon: 'text-sky-500 dark:text-sky-400'
      }
    },
    result: {
      type: 'collapsible',
      title: 'Search results',
      defaultOpen: false,
      contentType: 'text',
      getContentProps: (result) => ({ content: String(result?.content || ''), format: 'plain' })
    }
  },

  WebFetch: {
    input: {
      type: 'one-line',
      label: 'Fetch',
      getValue: (input) => input.url || '',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-sky-400 dark:border-sky-500',
        icon: 'text-sky-500 dark:text-sky-400'
      }
    },
    result: {
      type: 'collapsible',
      title: 'Fetched page',
      defaultOpen: false,
      contentType: 'text',
      getContentProps: (result) => ({ content: String(result?.content || ''), format: 'plain' })
    }
  },

  // ============================================================================
  // FILE OPERATION TOOLS
  // ============================================================================

  Read: {
    input: {
      type: 'one-line',
      label: 'Read',
      getValue: (input) => pickFilePath(input),
      action: 'open-file',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        background: '',
        border: 'border-gray-300 dark:border-gray-600',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      hidden: true
    }
  },

  Edit: {
    input: {
      type: 'collapsible',
      label: 'Edit',
      title: (input) => fileNameTitle(input),
      defaultOpen: false,
      contentType: 'diff',
      actionButton: 'none',
      getContentProps: (input) => ({
        ...pickEditSides(input),
        filePath: pickFilePath(input) || undefined,
        badge: 'Edit',
        badgeColor: 'gray'
      })
    },
    result: {
      hideOnSuccess: true
    }
  },

  Write: {
    input: {
      type: 'collapsible',
      label: 'Write',
      title: (input) => fileNameTitle(input),
      defaultOpen: false,
      contentType: 'diff',
      actionButton: 'none',
      getContentProps: (input) => ({
        oldContent: '',
        newContent: pickWriteContent(input),
        filePath: pickFilePath(input) || undefined,
        badge: 'New',
        badgeColor: 'green'
      })
    },
    result: {
      hideOnSuccess: true
    }
  },

  ApplyPatch: {
    input: {
      type: 'collapsible',
      title: (input) => {
        const filename = input.file_path?.split('/').pop() || input.file_path || 'file';
        return `${filename}`;
      },
      defaultOpen: false,
      contentType: 'diff',
      actionButton: 'none',
      getContentProps: (input) => ({
        oldContent: input.old_string,
        newContent: input.new_string,
        filePath: input.file_path,
        badge: 'Patch',
        badgeColor: 'gray'
      })
    },
    result: {
      hideOnSuccess: true
    }
  },

  // ============================================================================
  // SEARCH TOOLS
  // ============================================================================

  Grep: {
    input: {
      type: 'one-line',
      label: 'Grep',
      getValue: (input) => input.pattern,
      getSecondary: (input) => input.path ? `in ${input.path}` : undefined,
      action: 'jump-to-results',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        secondary: 'text-gray-500 dark:text-gray-400',
        background: '',
        border: 'border-gray-400 dark:border-gray-500',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      type: 'collapsible',
      defaultOpen: false,
      title: (result) => {
        const toolData = result.toolUseResult || {};
        const count = toolData.numFiles || toolData.filenames?.length || 0;
        return `Found ${count} ${count === 1 ? 'file' : 'files'}`;
      },
      contentType: 'file-list',
      getContentProps: (result) => {
        const toolData = result.toolUseResult || {};
        return {
          files: toolData.filenames || []
        };
      }
    }
  },

  Glob: {
    input: {
      type: 'one-line',
      label: 'Glob',
      getValue: (input) => input.pattern || input.Pattern || '',
      getSecondary: (input) => input.path ? `in ${input.path}` : input.SearchDirectory ? `in ${input.SearchDirectory}` : undefined,
      action: 'jump-to-results',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        secondary: 'text-gray-500 dark:text-gray-400',
        background: '',
        border: 'border-gray-400 dark:border-gray-500',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  // opencode's grep shares Grep's row, but its output is plain text rather than
  // Claude's `toolUseResult` file list, which the Grep result card would read
  // as "Found 0 files".
  grep: {
    input: {
      type: 'one-line',
      label: 'Grep',
      getValue: (input) => input.pattern || '',
      getSecondary: (input) => input.path ? `in ${input.path}` : undefined,
      action: 'jump-to-results',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        secondary: 'text-gray-500 dark:text-gray-400',
        background: '',
        border: 'border-gray-400 dark:border-gray-500',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  find_by_name: {
    input: {
      type: 'one-line',
      label: 'Glob',
      getValue: (input) => input.Pattern || input.pattern || '',
      getSecondary: (input) => input.SearchDirectory ? `in ${input.SearchDirectory}` : input.path ? `in ${input.path}` : undefined,
      action: 'jump-to-results',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        secondary: 'text-gray-500 dark:text-gray-400',
        background: '',
        border: 'border-gray-400 dark:border-gray-500',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  grep_search: {
    input: {
      type: 'one-line',
      label: 'Grep',
      getValue: (input) => input.Query || input.pattern || '',
      getSecondary: (input) => input.SearchPath ? `in ${input.SearchPath}` : input.path ? `in ${input.path}` : undefined,
      action: 'jump-to-results',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        secondary: 'text-gray-500 dark:text-gray-400',
        background: '',
        border: 'border-gray-400 dark:border-gray-500',
        icon: 'text-gray-500 dark:text-gray-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  list_dir: {
    input: {
      type: 'one-line',
      label: 'LS',
      getValue: (input) => input.DirectoryPath || input.path || '',
      action: 'open-file',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        background: '',
        border: 'border-blue-400 dark:border-blue-500',
        icon: 'text-blue-500 dark:text-blue-400'
      }
    },
    result: {
      hidden: true
    }
  },

  search_web: {
    input: {
      type: 'one-line',
      label: 'WebSearch',
      getValue: (input) => input.query || '',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-cyan-400 dark:border-cyan-500',
        icon: 'text-cyan-500 dark:text-cyan-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  read_url_content: {
    input: {
      type: 'one-line',
      label: 'WebFetch',
      getValue: (input) => input.Url || input.url || '',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-cyan-400 dark:border-cyan-500',
        icon: 'text-cyan-500 dark:text-cyan-400'
      }
    },
    result: {
      hidden: true
    }
  },

  manage_subagents: {
    input: {
      type: 'one-line',
      label: 'Subagent',
      getValue: (input) => `${input.Action || ''} ${input.ConversationIds?.join(', ') || ''}`.trim() || 'manage',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-purple-500 dark:border-purple-400',
        icon: 'text-purple-500 dark:text-purple-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  send_message: {
    input: {
      type: 'one-line',
      label: 'Message',
      getValue: (input) => input.toolSummary || input.toolAction || (input.Message ? String(input.Message).slice(0, 50) : 'send message'),
      getSecondary: (input) => input.Recipient ? `to ${String(input.Recipient).split('/').pop()}` : undefined,
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-purple-400 dark:border-purple-500',
        icon: 'text-purple-500 dark:text-purple-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  manage_task: {
    input: {
      type: 'one-line',
      label: 'Task',
      getValue: (input) => `${input.Action || ''} ${input.TaskId || ''}`.trim() || 'task',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-violet-400 dark:border-violet-500',
        icon: 'text-violet-500 dark:text-violet-400'
      }
    },
    result: {
      // `list` answers carry the full profile of every background command the
      // engine reported as running — showing them turns the bare "Task / list"
      // row into a readable card. status/kill receipts stay suppressed.
      hideOnSuccess: (input) => readManageTaskAction(input) !== 'list',
      type: 'collapsible',
      title: 'Task list',
      contentType: 'background-tasks',
      getContentProps: (result) => ({
        content: extractToolResultText(result),
      })
    }
  },

  schedule: {
    input: {
      type: 'one-line',
      label: 'Schedule',
      getValue: (input) => input.Prompt || (input.DurationSeconds ? `${input.DurationSeconds}s timer` : 'schedule'),
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-amber-400 dark:border-amber-500',
        icon: 'text-amber-500 dark:text-amber-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  call_mcp_tool: {
    input: {
      type: 'collapsible',
      label: 'MCP',
      title: (input) => {
        const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
        const explicitSummary = typeof record?.toolAction === 'string' && record.toolAction.trim()
          ? record.toolAction.trim()
          : typeof record?.toolSummary === 'string' && record.toolSummary.trim()
            ? record.toolSummary.trim()
            : '';
        if (explicitSummary) {
          return explicitSummary;
        }
        const unwrapped = unwrapAntigravityMcpCall('call_mcp_tool', input);
        if (unwrapped) {
          if (unwrapped.args !== undefined) {
            const argsSummary = summarizeToolInput(unwrapped.args);
            if (argsSummary !== 'Parameters') {
              return argsSummary;
            }
          }
          const qualified = [unwrapped.server, unwrapped.tool].filter(Boolean).join('/');
          if (qualified) {
            return qualified;
          }
        }
        return summarizeToolInput(input);
      },
      defaultOpen: false,
      contentType: 'text',
      getContentProps: (input) => {
        const unwrapped = unwrapAntigravityMcpCall('call_mcp_tool', input);
        const payload = unwrapped && unwrapped.args !== undefined ? unwrapped.args : (input ?? {});
        return {
          content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
          format: 'code',
        };
      },
    },
    result: {
      type: 'collapsible',
      title: 'Output',
      contentType: 'text',
      getContentProps: (result, context) => ({
        content: extractToolResultText(result, context?.toolName),
        format: 'plain',
      }),
    },
  },

  // ============================================================================
  // TODO TOOLS
  // ============================================================================

  // Every provider's running checklist normalizes onto this tool — Claude's
  // TodoWrite and its incremental Task tracker, Codex's update_plan and
  // todo_list — so one renderer covers all of them.
  TodoWrite: {
    input: {
      type: 'collapsible',
      title: (input) => checklistTitle(Array.isArray(input?.todos) ? input.todos : []),
      defaultOpen: true,
      contentType: 'todo-list',
      getContentProps: (input) => ({
        todos: input.todos
      })
    },
    // The checklist itself already shows the new state, so a separate
    // acknowledgement row would only repeat it. Failures still surface.
    result: {
      hideOnSuccess: true
    }
  },

  update_steps: {
    input: {
      type: 'collapsible',
      title: (input) => {
        const todos = readAgySteps(input);
        return todos ? checklistTitle(todos) : summarizeToolInput(input);
      },
      defaultOpen: true,
      contentType: 'todo-list',
      getContentProps: (input) => {
        const todos = readAgySteps(input);
        return todos
          ? { todos }
          : TOOL_CONFIGS.Default.input.getContentProps?.(input);
      },
    },
    result: {
      hideOnSuccess: (input) => readAgySteps(input) !== null,
    },
  },

  TodoRead: {
    input: {
      type: 'one-line',
      label: 'TodoRead',
      getValue: () => 'reading list',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-500 dark:text-gray-400',
        border: 'border-violet-400 dark:border-violet-500'
      }
    },
    result: {
      type: 'collapsible',
      contentType: 'todo-list',
      getContentProps: (result) => {
        try {
          const content = String(result.content || '');
          let todos = null;
          if (content.startsWith('[')) {
            todos = JSON.parse(content);
          }
          return { todos, isResult: true };
        } catch (e) {
          console.warn('Failed to parse todo list content:', e);
          return { todos: [], isResult: true };
        }
      }
    }
  },

  // ============================================================================
  // TASK TOOLS (TaskCreate, TaskUpdate, TaskList, TaskGet)
  // ============================================================================

  TaskCreate: {
    input: {
      type: 'one-line',
      label: 'Task',
      getValue: (input) => input.subject || 'Creating task',
      getSecondary: (input) => input.status || undefined,
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-violet-400 dark:border-violet-500',
        icon: 'text-violet-500 dark:text-violet-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  TaskUpdate: {
    input: {
      type: 'one-line',
      label: 'Task',
      getValue: (input) => {
        const parts = [];
        if (input.taskId) parts.push(`#${input.taskId}`);
        if (input.status) parts.push(input.status);
        if (input.subject) parts.push(`"${input.subject}"`);
        return parts.join(' → ') || 'updating';
      },
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-violet-400 dark:border-violet-500',
        icon: 'text-violet-500 dark:text-violet-400'
      }
    },
    result: {
      hideOnSuccess: true
    }
  },

  TaskList: {
    input: {
      type: 'one-line',
      label: 'Tasks',
      getValue: () => 'listing tasks',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-500 dark:text-gray-400',
        border: 'border-violet-400 dark:border-violet-500',
        icon: 'text-violet-500 dark:text-violet-400'
      }
    },
    result: {
      type: 'collapsible',
      defaultOpen: true,
      title: 'Task list',
      contentType: 'task',
      getContentProps: (result) => ({
        content: String(result?.content || '')
      })
    }
  },

  TaskGet: {
    input: {
      type: 'one-line',
      label: 'Task',
      getValue: (input) => input.taskId ? `#${input.taskId}` : 'fetching',
      action: 'none',
      colorScheme: {
        primary: 'text-gray-700 dark:text-gray-300',
        border: 'border-violet-400 dark:border-violet-500',
        icon: 'text-violet-500 dark:text-violet-400'
      }
    },
    result: {
      type: 'collapsible',
      defaultOpen: true,
      title: 'Task details',
      contentType: 'task',
      getContentProps: (result) => ({
        content: String(result?.content || '')
      })
    }
  },

  // ============================================================================
  // SUBAGENT TASK TOOL
  // ============================================================================

  // The one subagent card config. Every engine's spawn reaches the client as an
  // `Agent` row (see shared/protocol/subagent.ts); a row that actually spawned
  // an agent is rendered by SubagentPanel, and this config supplies the name
  // and preview used by tool grouping.
  Agent: {
    input: {
      type: 'collapsible',
      title: (input) => {
        const subagentType = input.subagent_type || 'Agent';
        const description = input.description || 'Running task';
        return `Subagent / ${subagentType}: ${description}`;
      },
      defaultOpen: false,
      contentType: 'markdown',
      getContentProps: (input) => {
        // If only prompt exists (and required fields), show just the prompt
        // Otherwise show all available fields
        const hasOnlyPrompt = input.prompt &&
          !input.model &&
          !input.resume;

        if (hasOnlyPrompt) {
          return {
            content: input.prompt || ''
          };
        }

        // Format multiple fields
        const parts = [];

        if (input.model) {
          parts.push(`**Model:** ${input.model}`);
        }

        if (input.prompt) {
          parts.push(`**Prompt:**\n${input.prompt}`);
        }

        if (input.resume) {
          parts.push(`**Resuming from:** ${input.resume}`);
        }

        return {
          content: parts.join('\n\n')
        };
      },
      colorScheme: {
        border: 'border-purple-500 dark:border-purple-400',
        icon: 'text-purple-500 dark:text-purple-400'
      }
    },
    result: {
      type: 'collapsible',
      title: 'Subagent result',
      defaultOpen: false,
      contentType: 'markdown',
      getContentProps: (result) => {
        // Handle agent results which may have complex structure
        if (result && result.content) {
          let content = result.content;
          // If content is a JSON string, try to parse it (agent results may arrive serialized)
          if (typeof content === 'string') {
            try {
              const parsed = JSON.parse(content);
              if (Array.isArray(parsed)) {
                content = parsed;
              }
            } catch {
              // Not JSON — use as-is
              return { content };
            }
          }
          // If content is an array (typical for agent responses with multiple text blocks)
          if (Array.isArray(content)) {
            const textContent = content
              .filter((item: any) => item.type === 'text')
              .map((item: any) => item.text)
              .join('\n\n');
            return { content: textContent || 'No response text' };
          }
          return { content: String(content) };
        }
        // Fallback to string representation
        return { content: String(result || 'No response') };
      }
    }
  },

  // ============================================================================
  // INTERACTIVE TOOLS
  // ============================================================================

  // Both providers normalize the ask-the-user round trip onto this tool —
  // Claude's AskUserQuestion and Codex's request_user_input — and the backend
  // folds the chosen answers into the input, so the question and the answer
  // render as one card instead of a question card and an opaque result blob.
  AskUserQuestion: {
    input: {
      type: 'collapsible',
      // A single answered question puts the choice straight in the header;
      // that is the part the user came back to read.
      title: (input: any) => {
        const questions = Array.isArray(input?.questions) ? input.questions : [];
        const answers = input?.answers || {};
        if (questions.length === 1) {
          const header = questions[0]?.header || 'Question';
          const answer = answers[questions[0]?.question];
          return answer ? `${header} — ${answer}` : header;
        }

        const answered = questions.filter((question: any) => answers[question?.question]).length;
        return answered > 0
          ? `${questions.length} questions — ${answered} answered`
          : `${questions.length} questions`;
      },
      defaultOpen: true,
      contentType: 'question-answer',
      getContentProps: (input: any) => ({
        questions: input.questions || [],
        answers: input.answers || {}
      }),
    },
    // The result only restates the selection the input now carries.
    result: {
      hideOnSuccess: true
    }
  },

  // ============================================================================
  // PLAN TOOLS
  // ============================================================================

  exit_plan_mode: {
    input: {
      type: 'plan',
      title: 'Implementation plan',
      defaultOpen: true,
      contentType: 'markdown',
      getContentProps: (input) => ({
        content: input.plan?.replace(/\\n/g, '\n') || input.plan
      })
    },
    result: {
      hidden: true
    }
  },

  // Also register as ExitPlanMode (the actual tool name used by Claude)
  ExitPlanMode: {
    input: {
      type: 'plan',
      title: 'Implementation plan',
      defaultOpen: true,
      contentType: 'markdown',
      getContentProps: (input) => ({
        content: input.plan?.replace(/\\n/g, '\n') || input.plan
      })
    },
    result: {
      hidden: true
    }
  },

  // An `exec` row only survives translation when nothing in the script was
  // recognized, so show the script as code instead of pretending it is a
  // command that ran.
  exec: {
    input: {
      type: 'collapsible',
      title: 'Sandbox script',
      defaultOpen: false,
      contentType: 'text',
      getContentProps: (input) => ({
        content: typeof input === 'string' ? input : JSON.stringify(input, null, 2),
        format: 'code'
      })
    },
    result: {
      type: 'collapsible',
      title: 'Output',
      contentType: 'text',
      getContentProps: (result) => ({ content: String(result?.content || ''), format: 'plain' })
    }
  },

  // ============================================================================
  // DEFAULT FALLBACK
  // ============================================================================

  Default: {
    input: {
      type: 'collapsible',
      // A tool with no config still deserves a line that says what it did.
      // Every row reading "Parameters" is what made unmapped provider tools
      // unreadable in the transcript.
      title: (input) => summarizeToolInput(input),
      defaultOpen: false,
      contentType: 'text',
      getContentProps: (input) => ({
        content: typeof input === 'string' ? input : JSON.stringify(input, null, 2),
        format: 'code'
      })
    },
    result: {
      type: 'collapsible',
      title: 'Output',
      contentType: 'text',
      getContentProps: (result, context) => ({
        content: extractToolResultText(result, context?.toolName),
        format: 'plain'
      })
    }
  }
};

/**
 * Configuration for a tool: its own entry when its input shape needs one,
 * else its canonical name's (so an engine alias such as agy `edit_file`
 * renders as the shared Edit card), else the generic default.
 */
export function getToolConfig(toolName: string): ToolDisplayConfig {
  return TOOL_CONFIGS[toolName] || TOOL_CONFIGS[canonicalToolName(toolName)] || TOOL_CONFIGS.Default;
}

/**
 * Reads agy `manage_task`'s Action off a call's input. The input reaches this
 * both as the parsed args object and as the JSON string the timeline rows
 * serialize it into, and the engine's own args may still carry quoting.
 */
function readManageTaskAction(input: unknown): string {
  let value = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      // A bare string stays as-is.
    }
  }
  const action = value && typeof value === 'object'
    ? (value as Record<string, unknown>).Action
    : value;
  return typeof action === 'string' ? action.trim().replace(/^["']|["']$/g, '').toLowerCase() : '';
}

/**
 * Check if a tool result should be hidden
 */
export function shouldHideToolResult(toolName: string, toolResult: any, toolInput?: unknown): boolean {
  // The task receipt includes the result or failure reason inline.
  if (toolInput && isScheduledTaskCreation(toolName, toolInput)) return true;
  const config = getToolConfig(toolName);

  if (!config.result) return false;

  // Hidden/success-only configs suppress noisy successful output, but errors
  // still need to be visible so failed tool calls are diagnosable.
  if (toolResult?.isError) return false;

  // Always hidden
  if (config.result.hidden) return true;

  // Hide on success only — input-aware configs decide per call.
  const hideOnSuccess = config.result.hideOnSuccess;
  if (hideOnSuccess && toolResult) {
    if (typeof hideOnSuccess === 'function') return hideOnSuccess(toolInput);
    return true;
  }

  return false;
}

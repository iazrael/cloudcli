/**
 * Antigravity Subagent Adapter
 *
 * One `invoke_subagent` call can create several agents, each with its own
 * conversation (`conversation_id`) and transcript. The client draws one
 * subagent card per `Agent` row and a card holds one agent, so a call that
 * created N agents becomes N rows, each named `<call id>:<conversation id>`.
 *
 * Live, the engine names the agents on a dedicated `subagent` step once the
 * call is DONE. In history, the call sits on a planner entry (with the agents'
 * roles and prompts), and the conversation ids appear in the receipt text of
 * the following step. Both paths build rows and ids here, so a refresh redraws
 * exactly the cards the stream drew.
 *
 * @module antigravity-subagent
 */

import fs from 'node:fs';

import type { AnyRecord, NormalizedMessage, SubagentInfo } from '@/shared/types.js';
import {
  SUBAGENT_TOOL_NAME,
  createNormalizedMessage,
  parseProviderJson,
  readObjectRecord,
  readOptionalString,
  sanitizeLeafDirectoryName,
} from '@/shared/utils.js';

import { BackgroundWorkRegistry } from '../../shared/background-work/background-work-registry.js';

import { getAntigravityTranscriptCandidates } from './antigravity-data-root.js';

const PROVIDER = 'antigravity';

/** The engine tool that creates agents. */
export const ANTIGRAVITY_SPAWN_TOOL = 'invoke_subagent';

/**
 * Agents the session still waits on, keyed by app session id and conversation
 * id. The runtime fills it from the live `subagent` step, retires each agent
 * when its report arrives, and clears leftovers when the turn or process ends;
 * the history reader consults it
 * to tell an agent whose process is alive from one that was cut off.
 *
 * Process-wide by design: the agents are children of this server's `agy`
 * process, so an agent nobody here tracks cannot be running.
 */
export const antigravityBackgroundWork = new BackgroundWorkRegistry();

let unindexedToolCounter = 0;

/**
 * The id both transports must give one tool call.
 *
 * Live reports a tool at its own step index; the transcript declares it on the
 * planner entry one step earlier, with its position in that entry's
 * `tool_calls`. `declaringStepIndex` is that planner step and is offset here,
 * while the live side passes the execution step it already has. An index the
 * engine did not supply falls back to a per-process value, which cannot pair —
 * that is the honest outcome, better than two rows sharing a made-up id.
 *
 * Consumers: the sessions provider (tool rows) and this module (agent rows).
 */
export function buildAntigravityToolId(stepIndex: number | undefined, positionInEntry: number | null): string {
  if (stepIndex === undefined) {
    // A counter, not the clock: two calls read in the same millisecond must
    // not share an id.
    unindexedToolCounter += 1;
    return `tool_unindexed_${unindexedToolCounter}_${Date.now()}`;
  }
  return positionInEntry === null
    ? `tool_${stepIndex}`
    : `tool_${stepIndex + 1 + positionInEntry}`;
}

/**
 * The row id both transports must produce for one tool call.
 *
 * Antigravity reports a call twice — live at its own step, and in history on
 * the planner entry one step earlier — so the step number alone names two
 * different rows. `buildAntigravityToolId` already reconciles that into one
 * call identity; deriving the row id from it is what lets the client see the
 * live card and the persisted card as the same row instead of rendering both.
 *
 * Consumers: the sessions provider (tool rows), the runtime (live agent report
 * results), and this module (agent rows).
 */
export function buildAntigravityToolRowId(sessionId: string | null, toolId: string): string {
  return `msg_${sessionId ?? ''}_${toolId}`;
}

/** The call id of one agent a call created: the call id plus the agent's conversation id. */
export function buildAntigravityAgentToolId(callToolId: string, conversationId: string): string {
  return `${callToolId}:${conversationId}`;
}

/** What the card needs to know about one agent a call created. */
export type AntigravityAgentSpec = {
  role?: string;
  prompt?: string;
};

const MAX_CARD_DESCRIPTION_LENGTH = 100;

/**
 * The card input for one agent: its role is the card's type, and the first line
 * of its prompt is the one-line description (the role again would print "Role /
 * Role" in the header). An agent with no prompt falls back to its role.
 */
export function toAgentCardInput(spec: AntigravityAgentSpec): AnyRecord {
  const role = spec.role ?? 'Subagent';
  const firstLine = (spec.prompt ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  const description = firstLine.length > MAX_CARD_DESCRIPTION_LENGTH
    ? `${firstLine.slice(0, MAX_CARD_DESCRIPTION_LENGTH - 1)}…`
    : firstLine;
  return { subagent_type: role, description: description || role, prompt: spec.prompt ?? '' };
}

/** One `Agent` row for an agent a call created. */
export function createAntigravityAgentRow(input: {
  sessionId: string | null;
  toolId: string;
  spec: AntigravityAgentSpec;
  timestamp?: string;
  sequence?: number;
}): NormalizedMessage {
  return createNormalizedMessage({
    id: buildAntigravityToolRowId(input.sessionId, input.toolId),
    kind: 'tool_use',
    toolName: SUBAGENT_TOOL_NAME,
    toolInput: toAgentCardInput(input.spec),
    toolId: input.toolId,
    sessionId: input.sessionId,
    provider: PROVIDER,
    timestamp: input.timestamp,
    sequence: input.sequence,
  });
}

/** One agent the live `subagent` step names, with the identity its card and task go by. */
export type AntigravityLiveSubagent = AntigravityAgentSpec & {
  conversationId: string;
  /** The id of the agent's `Agent` row; `task_status` events are keyed by it. */
  toolUseId: string;
};

/**
 * The agents a live `subagent` step created.
 *
 * Only the step's DONE update carries each agent's `conversation_id`; an
 * ACTIVE update (or one with no ids) names nobody. A backgrounded
 * run_command needs no card: its `tool` step stays ACTIVE until the command
 * exits and renders as a running tool row.
 *
 * Consumers: the sessions provider (rows) and the runtime (tracking).
 */
export function extractAntigravitySubagents(step: AnyRecord): AntigravityLiveSubagent[] {
  if (readOptionalString(step?.step_type) !== 'subagent' || readOptionalString(step.state) !== 'DONE') {
    return [];
  }
  const subagents = readObjectRecord(step.subagent_info)?.subagents;
  if (!Array.isArray(subagents)) {
    return [];
  }
  const stepIndex = typeof step.step_index === 'number' ? step.step_index : undefined;
  const callToolId = buildAntigravityToolId(stepIndex, null);
  return subagents.flatMap((entry) => {
    const subagent = readObjectRecord(entry);
    const conversationId = readOptionalString(subagent?.conversation_id);
    if (!conversationId) {
      return [];
    }
    return [{
      conversationId,
      toolUseId: buildAntigravityAgentToolId(callToolId, conversationId),
      role: readOptionalString(subagent?.role),
      prompt: readOptionalString(subagent?.initial_prompt),
    }];
  });
}

/**
 * The agent specs a persisted `invoke_subagent` call declares, in the order
 * the engine created them. agy persists either one flat spec or a Subagents
 * array; the sessions provider uses both to recreate the live cards.
 */
export function readInvokedAgentSpecs(args: unknown): AntigravityAgentSpec[] {
  const record = readObjectRecord(args);
  if (!record) return [];
  if (!('Subagents' in record)) {
    const role = readOptionalString(record.Role);
    const prompt = readOptionalString(record.Prompt);
    return role || prompt ? [{ role, prompt }] : [];
  }
  if (!Array.isArray(record.Subagents)) return [];
  return record.Subagents.map((entry) => {
    const spec = readObjectRecord(entry);
    return { role: readOptionalString(spec?.Role), prompt: readOptionalString(spec?.Prompt) };
  });
}

/** Singular and batch receipt headers: what `readSpawnReceipts` and the sessions provider recognize a spawn receipt by. */
export const SPAWN_RECEIPT_PATTERN = /(?:^|\r?\n)Created the following subagents?:/;

/**
 * The conversation ids the live run tracks for one call, in creation order,
 * for a history read taken before the call's receipt was written. `sessionKeys`
 * are the ids the runtime may have registered the session under.
 */
export function readTrackedAgentIds(callToolId: string, sessionKeys: string[]): string[] {
  const prefix = `${callToolId}:`;
  return antigravityBackgroundWork.list()
    .filter((entry) => sessionKeys.includes(entry.sessionId))
    .flatMap((entry) => entry.tasks)
    .filter((task) => task.toolUseId.startsWith(prefix))
    .map((task) => task.taskId);
}

const CONVERSATION_ID_PATTERN = /"conversationId"\s*:\s*"([^"]+)"/g;

/**
 * The conversation ids in the receipt text a finished `invoke_subagent` call
 * leaves ("Created the following subagents: {...} {...}"), in creation order.
 */
export function parseCreatedSubagentIds(receipt: string): string[] {
  return Array.from(receipt.matchAll(CONVERSATION_ID_PATTERN), (match) => match[1]);
}

/**
 * The conversation ids each spawn receipt in a transcript names, one entry per
 * receipt row, in transcript order.
 *
 * agy writes a receipt as a plain engine row ("Created At: …\nCompleted At:
 * …\nCreated the following subagent: {…}"), never inside a `<SYSTEM_MESSAGE>`
 * block, and leaves one row per agent. Parallel calls can therefore only be
 * told apart by this order.
 *
 * Consumer: the ACP runtime, which deals the rows to the spawn calls it saw.
 */
export function readSpawnReceipts(entries: Iterable<AnyRecord>): string[][] {
  const receipts: string[][] = [];
  for (const entry of entries) {
    if (entry.source === 'USER_EXPLICIT' || entry.type === 'USER_INPUT') continue;
    const content = readOptionalString(entry.content);
    if (!content || !SPAWN_RECEIPT_PATTERN.test(content)) continue;
    const conversationIds = parseCreatedSubagentIds(content);
    if (conversationIds.length > 0) receipts.push(conversationIds);
  }
  return receipts;
}

const AGENT_REPORT_PATTERN = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+priority=\S+\s+content=([\s\S]*?)(?:\n<\/SYSTEM_MESSAGE>|$)/gi;

/**
 * The reports agents sent their parent, by the sending agent's conversation
 * id. An agent's report is its answer, and its arrival is the engine's only
 * record that the agent finished.
 */
export function readAgentReports(contents: Iterable<string>): Map<string, string> {
  const reports = new Map<string, string>();
  for (const content of contents) {
    for (const match of content.matchAll(AGENT_REPORT_PATTERN)) {
      reports.set(match[1].toLowerCase(), match[2].trim());
    }
  }
  return reports;
}

/** Rows of a transcript that are bookkeeping, never the agent's own last word. */
const NON_OUTCOME_ROW_TYPES = new Set(['CHECKPOINT', 'SYSTEM_MESSAGE', 'EPHEMERAL_MESSAGE', 'CONVERSATION_HISTORY']);

/** How much of a transcript's tail is read to judge how it ended. */
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

/** The agent's own last row, in step order: bookkeeping rows are passed over. */
function lastAgentRow(rows: AnyRecord[]): AnyRecord | undefined {
  const ordered = rows
    .map((row, position) => ({ row, position }))
    .sort((a, b) => {
      const left = typeof a.row.step_index === 'number' ? a.row.step_index : Number.MAX_SAFE_INTEGER;
      const right = typeof b.row.step_index === 'number' ? b.row.step_index : Number.MAX_SAFE_INTEGER;
      return left - right || a.position - b.position;
    })
    .map((entry) => entry.row);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const type = readOptionalString(ordered[index].type);
    if (!(type && NON_OUTCOME_ROW_TYPES.has(type))) return ordered[index];
  }
  return undefined;
}

/** Whether a planner row asks for tools, i.e. whether their results are still to follow. */
const asksForTools = (row: AnyRecord): boolean => Array.isArray(row.tool_calls) && row.tool_calls.length > 0;

/** A planner reply that completed: the agent's own words, with or without tool calls. */
const isPlannerReply = (row: AnyRecord): boolean =>
  readOptionalString(row.type) === 'PLANNER_RESPONSE' && readOptionalString(row.status) === 'DONE';

/**
 * How an agent ended, from the last meaningful row of its own transcript:
 * an engine error is `failed`; a planner reply that asks for no further tool
 * is `completed`; anything else (a tool still running or just returned, no
 * transcript at all) leaves the agent unfinished, which reads `stopped`.
 */
function judgeAgentTranscriptRows(rows: AnyRecord[]): SubagentInfo['status'] {
  const row = lastAgentRow(rows);
  if (!row) return 'stopped';
  if (readOptionalString(row.type) === 'ERROR_MESSAGE') {
    return 'failed';
  }
  return isPlannerReply(row) && !asksForTools(row) ? 'completed' : 'stopped';
}

/**
 * The path of an agent's own transcript in the brain directory, or null when
 * its id is unusable or no transcript exists yet.
 */
function findAgentTranscript(conversationId: string): string | null {
  let safeId: string;
  try {
    safeId = sanitizeLeafDirectoryName(conversationId, 'antigravity session id');
  } catch {
    return null;
  }
  return getAntigravityTranscriptCandidates(safeId).find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * The rows in the tail of an agent's own transcript in the brain directory,
 * read by conversation id; null when the id is unusable, no transcript exists
 * or it cannot be read. Synchronous: the live settle runs inside the stdout
 * handler and must finish before the turn's `complete`.
 */
function readAgentTranscriptTail(conversationId: string): AnyRecord[] | null {
  const transcriptPath = findAgentTranscript(conversationId);
  if (!transcriptPath) {
    return null;
  }
  let text: string;
  try {
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const descriptor = fs.openSync(transcriptPath, 'r');
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(descriptor, buffer, 0, buffer.length, start);
      text = buffer.toString('utf8');
    } finally {
      fs.closeSync(descriptor);
    }
    if (start > 0) {
      // The cut can land mid-line; the first fragment is not a row.
      text = text.slice(text.indexOf('\n') + 1);
    }
  } catch (error) {
    console.error(`[AntigravitySubagent] Could not read the transcript of agent ${conversationId}:`, error);
    return null;
  }
  const rows: AnyRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = readObjectRecord(parseProviderJson(line));
      if (row) rows.push(row);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return rows;
}

/**
 * The size and modification time of an agent's transcript: the cheap signal
 * that the agent wrote another row. Null while no transcript exists yet;
 * throws when the transcript cannot be examined, so a read failure is never
 * mistaken for silence.
 *
 * Consumer: the ACP runtime's check that an agent is still at work.
 */
export function readAgentTranscriptStamp(conversationId: string): string | null {
  const transcript = findAgentTranscript(conversationId);
  if (!transcript) return null;
  const { size, mtimeMs } = fs.statSync(transcript);
  return `${size}:${mtimeMs}`;
}

/**
 * The one judgement of how an agent ended, shared by the live settle at the
 * turn result and the history reader, so a card reads the same either way.
 *
 * `report` is the answer the agent sent its parent, when the parent's
 * transcript holds one; it is proof of completion on its own.
 */
export function judgeAntigravityAgent(conversationId: string, report?: string): SubagentInfo['status'] {
  if (report !== undefined) {
    return 'completed';
  }
  const rows = readAgentTranscriptTail(conversationId);
  return rows ? judgeAgentTranscriptRows(rows) : 'stopped';
}

/**
 * Whether an agent's transcript ends inside a step: a tool call still waiting
 * for its result, or a tool the agent moved to the background. agy writes no
 * "in progress" row for a foreground command, so the call itself is the
 * marker, and its result can land minutes later (a build, a test suite).
 * Between steps an agent writes its next row within seconds.
 *
 * Consumer: the ACP runtime's check that an agent the engine stopped waiting
 * for has really stopped.
 */
export function isAgentMidStep(conversationId: string): boolean {
  const rows = readAgentTranscriptTail(conversationId);
  const row = rows ? lastAgentRow(rows) : undefined;
  if (!row) return false;
  if (readOptionalString(row.status) === 'RUNNING') return true;
  return isPlannerReply(row) && asksForTools(row);
}

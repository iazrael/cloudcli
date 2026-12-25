import type { ProviderModelsDefinition } from '@/shared/types.js';
import { errorMessage, resolveModelEffort } from '@/shared/utils.js';

import { parseOpenCodeModelRef, type OpenCodeApiClient } from './opencode-api.client.js';
import { ensureOpenCodeClient } from './opencode-runtime.provider.js';

/** Names the temporary session, so the engine does not spend a model call on naming it. */
const EPHEMERAL_SESSION_TITLE = 'CloudCLI background prompt';

/**
 * Answers one prompt with no tools and without leaving a session behind.
 *
 * The answer comes from `POST /api/session/:id/generate`, which stores nothing.
 * It needs a session to take the project and the model from, so an empty one
 * is created for the call and deleted afterwards. The engine's sessionless
 * `generate/text` is not used: it does not know the providers and models of the
 * user's configuration (measured on 2.6.7).
 *
 * `onSessionCreated` reports the temporary session's id as soon as it exists,
 * so the caller can keep it out of the session list.
 *
 * Consumer: `ephemeral-structured-prompt.service.ts` (background Bot memory
 * consolidation, follow-up planning and titles).
 */
export async function runOpenCodeEphemeralPrompt(
  input: {
    directory: string;
    prompt: string;
    model?: string | null;
    effort?: string | null;
    signal: AbortSignal;
    onSessionCreated: (providerSessionId: string) => void;
  },
  deps: {
    getModels: () => Promise<ProviderModelsDefinition>;
    client?: OpenCodeApiClient;
  },
): Promise<string> {
  const client = deps.client ?? await ensureOpenCodeClient();
  const requestedModel = input.model?.trim();
  let model: ReturnType<typeof parseOpenCodeModelRef> = null;
  if (requestedModel) {
    // The caller picks a cheap effort without knowing the model; one the model
    // does not offer would fail the request.
    const models = input.effort ? await deps.getModels().catch(() => {
      console.warn('[OpenCode] Model effort lookup failed.');
      return null;
    }) : null;
    model = parseOpenCodeModelRef(requestedModel, resolveModelEffort(requestedModel, input.effort, models));
  }

  input.signal.throwIfAborted();
  const { id } = await client.createSession({
    directory: input.directory,
    title: EPHEMERAL_SESSION_TITLE,
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    ...(model ? { model } : {}),
  });
  input.onSessionCreated(id);
  try {
    return await client.generateText(id, input.prompt, input.signal);
  } finally {
    await client.deleteSession(id).catch((error: unknown) => {
      console.warn('[OpenCode] failed to delete a temporary session:', errorMessage(error));
    });
  }
}

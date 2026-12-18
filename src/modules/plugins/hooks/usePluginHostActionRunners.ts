import { useCallback, useRef } from 'react';

import { usePluginProjectActions, usePluginSessionActions } from '@/modules/plugins/usePluginProjectActions';

/**
 * Stable host-side runners for the archive/delete calls a plugin module makes
 * through its host API (`archiveProject`/`deleteProject`/`archiveSession`/
 * `deleteSession`). Both host surfaces (the plugin tab and the tool renderer)
 * hand these to plugin modules; they read the live host surface through refs,
 * so their identities never change while still following host mounting, and
 * before a host surface exists they fail with the plugin-facing fallbacks.
 */
export function usePluginHostActionRunners() {
  const projectActions = usePluginProjectActions();
  const projectActionsRef = useRef(projectActions);
  projectActionsRef.current = projectActions;
  const sessionActions = usePluginSessionActions();
  const sessionActionsRef = useRef(sessionActions);
  sessionActionsRef.current = sessionActions;

  const runProjectAction = useCallback(async (projectPath: string, action: 'archive' | 'delete') => {
    const run = projectActionsRef.current;
    return run ? run(projectPath, action) : { ok: false as const, error: 'Project actions are not available here' };
  }, []);

  const runSessionAction = useCallback(async (sessionId: string, action: 'archive' | 'delete') => {
    const run = sessionActionsRef.current;
    return run ? run(sessionId, action) : { ok: false as const, error: 'Session actions are not available here' };
  }, []);

  return { runProjectAction, runSessionAction };
}

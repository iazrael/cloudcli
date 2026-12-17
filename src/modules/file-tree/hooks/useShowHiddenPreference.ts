import { useCallback, useState } from 'react';

import type { Project } from '@/shared/types';

const SHOW_HIDDEN_STORAGE_KEY = 'cloudcli-file-tree-show-hidden';

// Read the browser-local set of project ids whose hidden-files view is on.
// Missing, invalid or hostile storage reads as the empty set: the toggle only
// remembers "enabled" projects, disabled stays the default.
function readEnabledProjectIds(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SHOW_HIDDEN_STORAGE_KEY) ?? 'null');
    return Array.isArray(saved)
      ? new Set(saved.filter((id): id is string => typeof id === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
}

function writeEnabledProjectIds(enabledProjectIds: Set<string>): void {
  try {
    localStorage.setItem(SHOW_HIDDEN_STORAGE_KEY, JSON.stringify([...enabledProjectIds]));
  } catch {
    // Keep runtime state even when persistence fails.
  }
}

type UseShowHiddenPreferenceResult = {
  showHidden: boolean;
  setShowHidden: (enabled: boolean) => void;
};

/**
 * Used by FileTree to remember the hidden-files toggle per project in
 * localStorage: each project keeps its own choice across reloads, and a
 * project switch restores that project's stored choice.
 */
export function useShowHiddenPreference(selectedProject: Project | null): UseShowHiddenPreferenceResult {
  // Initialized from storage rather than synced in an effect, so the first
  // paint of a remembered project already shows hidden files.
  const [enabledProjectIds, setEnabledProjectIds] = useState<Set<string>>(readEnabledProjectIds);
  const projectId = selectedProject?.projectId ?? null;
  const showHidden = projectId !== null && enabledProjectIds.has(projectId);

  const setShowHidden = useCallback((enabled: boolean) => {
    if (!projectId) return;
    setEnabledProjectIds((previous) => {
      const next = new Set(previous);
      if (enabled) next.add(projectId);
      else next.delete(projectId);
      writeEnabledProjectIds(next);
      return next;
    });
  }, [projectId]);

  return { showHidden, setShowHidden };
}

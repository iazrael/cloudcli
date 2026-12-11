import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useTheme } from '@/shared/context/ThemeContext';
import type { ApprovalNoteStatus, Plugin } from '@/shared/types';
import {
  loadPermissionCardModule,
  type PluginPermissionStatusContext,
  type PluginPermissionStatusHandle,
} from '@/modules/plugins/permission-cards/loadPermissionCardModule';

type PluginPermissionStatusSlotProps = {
  plugin: Plugin;
  provider: string;
  sessionId: string | null;
  noteStatuses: ApprovalNoteStatus[];
  onDismissNoteStatus: (noteId: string) => void;
  onInsertIntoComposer?: (text: string) => void;
};

/**
 * Mounts an enabled `permission-card` plugin's optional `renderPermissionStatus`
 * companion surface so delivery progress and post-commit failure recovery stay
 * visible after the pending approval card retracts.
 */
export default function PluginPermissionStatusSlot({
  plugin,
  provider,
  sessionId,
  noteStatuses,
  onDismissNoteStatus,
  onInsertIntoComposer,
}: PluginPermissionStatusSlotProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PluginPermissionStatusHandle | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'absent'>('loading');
  const { isDarkMode } = useTheme();
  const { i18n } = useTranslation();

  const context: PluginPermissionStatusContext = {
    provider,
    sessionId,
    theme: isDarkMode ? 'dark' : 'light',
    locale: i18n.language || 'en',
    noteStatuses,
  };
  const contextRef = useRef(context);
  contextRef.current = context;
  const dismissRef = useRef(onDismissNoteStatus);
  dismissRef.current = onDismissNoteStatus;
  const insertRef = useRef(onInsertIntoComposer);
  insertRef.current = onInsertIntoComposer;

  const releaseHandle = () => {
    const handle = handleRef.current;
    handleRef.current = null;
    try { handle?.destroy?.(); } catch { /* ignore */ }
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    let active = true;
    setState('loading');
    const mountNode = document.createElement('div');
    container.appendChild(mountNode);

    (async () => {
      try {
        const mod = await loadPermissionCardModule(plugin.name, plugin.entry);
        if (!active) return;
        if (typeof mod.renderPermissionStatus !== 'function') {
          setState('absent');
          return;
        }
        const handle = await mod.renderPermissionStatus(mountNode, contextRef.current, {
          dismissNoteStatus: (noteId) => dismissRef.current(noteId),
          insertIntoComposer: (text) => insertRef.current?.(text),
        });
        if (!active) {
          try { handle?.destroy?.(); } catch { /* ignore */ }
          return;
        }
        handleRef.current = handle ?? null;
        setState('ready');
      } catch (error) {
        console.error(`[Plugin:${plugin.name}] renderPermissionStatus failed:`, error);
        if (active) setState('absent');
      }
    })();

    return () => {
      active = false;
      releaseHandle();
      mountNode.remove();
    };
  }, [plugin.name, plugin.entry, plugin.version]);

  const contextKey = JSON.stringify([provider, sessionId, isDarkMode, i18n.language, noteStatuses]);
  useEffect(() => {
    if (state !== 'ready') return;
    try {
      handleRef.current?.update?.(contextRef.current);
    } catch (error) {
      console.error(`[Plugin:${plugin.name}] renderPermissionStatus update failed:`, error);
      releaseHandle();
      setState('absent');
    }
  }, [contextKey, state, plugin.name]);

  if (state === 'absent') return null;

  return (
    <div
      ref={containerRef}
      hidden={state !== 'ready'}
      data-plugin-permission-status={plugin.name}
    />
  );
}

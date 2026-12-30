import { memo, useEffect } from 'react';
import { useParams } from 'react-router-dom';

import { PaletteOpsProvider } from '@/modules/command-palette';
import { ProjectsStateProvider } from '@/modules/project-workspace/context/ProjectsStateContext';
import {
  SessionProtectionProvider,
  useSessionProtectionActions,
} from '@/shared/context/SessionProtectionContext';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import { WorkspaceTaskSourcesProvider } from '@/shared/context/WorkspaceTaskSourcesContext';
import { useDeviceSettings } from '@/shared/hooks/useDeviceSettings';
import { useLastSessionRestore } from '@/shared/hooks/useLastSessionRestore';
import { useStandaloneReplaceNavigate } from '@/shared/hooks/useStandaloneReplaceNavigate';
import { useVisualViewportKeyboardOffset } from '@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset';
import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';
import { markStartupMilestone } from '@/shared/diagnostics/startupDiagnostics';

const MemoizedProjectWorkspaceRouteContent = memo(ProjectWorkspaceRouteContent);

/** This module's only public export: rendered by App for the "/" and "/session/:sessionId" routes. */
export default function ProjectWorkspaceRoute() {
  return (
    <SessionProtectionProvider>
      <WorkspaceTaskSourcesProvider>
        <PaletteOpsProvider>
          <MemoizedProjectWorkspaceRouteContent />
        </PaletteOpsProvider>
      </WorkspaceTaskSourcesProvider>
    </SessionProtectionProvider>
  );
}

function ProjectWorkspaceRouteContent() {
  const navigate = useStandaloneReplaceNavigate();
  const { sessionId } = useParams<{ sessionId?: string }>();
  const { isMobile } = useDeviceSettings({ trackPWA: false });
  const { ws, sendMessage, subscribe } = useWebSocket();
  const { isSessionProcessing } = useSessionProtectionActions();

  useVisualViewportKeyboardOffset();
  // Fork feature (d87c7c3): a PWA cold start lands on `/` — reopen the last
  // viewed session when the stored id still resolves.
  useLastSessionRestore({ sessionId });
  useEffect(() => {
    markStartupMilestone('workspace_committed');
  }, []);

  return (
    <ProjectsStateProvider
      sessionId={sessionId}
      navigate={navigate}
      subscribe={subscribe}
      isMobile={isMobile}
      isSessionProcessing={isSessionProcessing}
    >
      <ProjectWorkspaceShell
        isMobile={isMobile}
        ws={ws}
        sendMessage={sendMessage}
        navigate={navigate}
      />
    </ProjectsStateProvider>
  );
}

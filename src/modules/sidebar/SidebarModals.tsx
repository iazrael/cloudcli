import { lazy, Suspense, useMemo } from 'react';
import ReactDOM from 'react-dom';
import { AlertTriangle, EyeOff, Trash2 } from 'lucide-react';
import type { TFunction } from 'i18next';

import { Button } from '@/shared/ui';
import { VersionUpgradeModal } from '@/modules/version-upgrade';
import type { PendingSidebarDeletion, Project, ReleaseInfo, SystemUpdateController } from '@/shared/types';
import { normalizeProjectForSettings } from '@/modules/sidebar/utils/sidebarProjectFormatting';
import { ProjectDeleteBotsWarning } from '@/modules/bots';
import { ProjectCreationWizard } from '@/modules/project-creation-wizard';

type SidebarModalsProps = {
  projects: Project[];
  showSettings: boolean;
  settingsInitialTab: string;
  onCloseSettings: () => void;
  showNewProject: boolean;
  onCloseNewProject: () => void;
  onProjectCreated: () => void;
  pendingDeletion: PendingSidebarDeletion | null;
  onCancelDeletion: () => void;
  onConfirmDeleteProject: (deleteData?: boolean) => void;
  /** Deletes the pending session permanently; archiving has its own menu item. */
  onConfirmDeleteSession: () => void;
  /** Archives the pending session right away (soft delete). */
  onArchiveSession: (sessionId: string) => void;
  /** Archives or permanently deletes every session of the pending bulk selection. */
  onConfirmDeleteSessions: (hardDelete?: boolean) => void;
  showVersionModal: boolean;
  onCloseVersionModal: () => void;
  releaseInfo: ReleaseInfo | null;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  selfUpdate: SystemUpdateController;
  t: TFunction;
};

// Settings imports plugins, which reach this sidebar via the workspace.
const Settings = lazy(() => import('@/modules/settings').then(module => ({ default: module.Settings })));

/** Rendered by Sidebar to host its settings, new-project, delete-confirmation and version modals in one place. */
export default function SidebarModals({
  projects,
  showSettings,
  settingsInitialTab,
  onCloseSettings,
  showNewProject,
  onCloseNewProject,
  onProjectCreated,
  pendingDeletion,
  onCancelDeletion,
  onConfirmDeleteProject,
  onConfirmDeleteSession,
  onConfirmDeleteSessions,
  showVersionModal,
  onCloseVersionModal,
  releaseInfo,
  currentVersion,
  latestVersion,
  updateAvailable,
  selfUpdate,
  t,
}: SidebarModalsProps) {
  // Settings expects project identity/path fields to be present for dropdown labels and local-scope MCP config.
  const settingsProjects = useMemo(
    () => projects.map(normalizeProjectForSettings),
    [projects],
  );

  return (
    <>
      {showNewProject &&
        ReactDOM.createPortal(
          <ProjectCreationWizard
            onClose={onCloseNewProject}
            onProjectCreated={onProjectCreated}
          />,
          document.body,
        )}

      {showSettings &&
        ReactDOM.createPortal(
          <Suspense fallback={null}>
            <Settings
              isOpen={showSettings}
              onClose={onCloseSettings}
              projects={settingsProjects}
              initialTab={settingsInitialTab}
            />
          </Suspense>,
          document.body,
        )}

      {pendingDeletion?.kind === 'project' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
              <div className="p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-orange-100 dark:bg-orange-900/30">
                    <AlertTriangle className="h-6 w-6 text-orange-600 dark:text-orange-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="mb-2 text-lg font-semibold text-foreground">
                      {t('deleteConfirmation.deleteProject')}
                    </h3>
                    <p className="mb-1 text-sm text-muted-foreground">
                      {t('deleteConfirmation.confirmDelete')}{' '}
                      <span className="font-medium text-foreground">
                        {pendingDeletion.project.displayName || pendingDeletion.project.projectId}
                      </span>
                      ?
                    </p>
                    {pendingDeletion.sessionCount > 0 && (
                      <p className="mt-2 text-sm text-muted-foreground">
                        {t('deleteConfirmation.sessionCount', { count: pendingDeletion.sessionCount })}
                      </p>
                    )}
                    {pendingDeletion.isArchived && (
                      <p className="mt-3 text-xs text-muted-foreground">
                        {t('deleteConfirmation.archivedProjectNotice', 'This project is archived. Deleting permanently removes the project and all of its sessions, including chat history. This cannot be undone.')}
                      </p>
                    )}
                    <ProjectDeleteBotsWarning
                      projectPath={pendingDeletion.project.fullPath}
                      isArchived={pendingDeletion.isArchived}
                    />
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-2 border-t border-border bg-muted/30 p-4">
                {!pendingDeletion.isArchived && (
                  <Button
                    variant="outline"
                    className="w-full justify-start"
                    onClick={() => onConfirmDeleteProject(false)}
                  >
                    <EyeOff className="mr-2 h-4 w-4" />
                    {t('deleteConfirmation.archiveProject', 'Archive project')}
                  </Button>
                )}
                <Button
                  variant="destructive"
                  className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
                  onClick={() => onConfirmDeleteProject(true)}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {pendingDeletion.isArchived
                    ? t('deleteConfirmation.deleteProjectPermanently', 'Delete permanently')
                    : t('deleteConfirmation.deleteAllData')}
                </Button>
                <Button variant="ghost" className="w-full" onClick={onCancelDeletion}>
                  {t('actions.cancel')}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {pendingDeletion?.kind === 'session' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
              <div className="p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/30">
                    <AlertTriangle className="h-6 w-6 text-red-600 dark:text-red-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="mb-2 text-lg font-semibold text-foreground">
                      {t('deleteConfirmation.deleteSession')}
                    </h3>
                    <p className="mb-1 text-sm text-muted-foreground">
                      {t('deleteConfirmation.confirmDeleteSession', 'Permanently delete')}{' '}
                      <span className="font-medium text-foreground">
                        {pendingDeletion.sessionTitle || t('sessions.unnamed')}
                      </span>
                      ?
                    </p>
                    <p className="mt-3 text-xs text-muted-foreground">
                      {t('deleteConfirmation.deleteSessionNotice', 'The session and its history will be removed. This cannot be undone.')}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-2 border-t border-border bg-muted/30 p-4">
                <Button
                  variant="destructive"
                  className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
                  onClick={() => onConfirmDeleteSession()}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {t('deleteConfirmation.deleteSessionPermanently', 'Delete permanently')}
                </Button>
                <Button variant="ghost" className="w-full" onClick={onCancelDeletion}>
                  {t('actions.cancel')}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {pendingDeletion?.kind === 'sessions' &&
        ReactDOM.createPortal(
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
            <div className="w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
              <div className="p-6">
                <div className="flex items-start gap-4">
                  <div className="flex h-12 w-12 flex-shrink-0 items-center justify-center rounded-full bg-red-100 dark:bg-red-900/30">
                    <AlertTriangle className="h-6 w-6 text-red-600 dark:text-red-400" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="mb-2 text-lg font-semibold text-foreground">
                      {t('deleteConfirmation.deleteSessions', { count: pendingDeletion.sessionIds.length })}
                    </h3>
                    <p className="mb-1 text-sm text-muted-foreground">
                      {t('deleteConfirmation.confirmDeleteSessions')}{' '}
                      <span className="font-medium text-foreground">
                        {t('deleteConfirmation.selectedSessions', { count: pendingDeletion.sessionIds.length })}
                      </span>
                      ?
                    </p>
                    <p className="mt-3 text-xs text-muted-foreground">
                      {t('deleteConfirmation.archiveSessionsNotice', { count: pendingDeletion.sessionIds.length })}
                    </p>
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-2 border-t border-border bg-muted/30 p-4">
                <Button
                  variant="outline"
                  className="w-full justify-start"
                  onClick={() => onConfirmDeleteSessions(false)}
                >
                  <EyeOff className="mr-2 h-4 w-4" />
                  {t('deleteConfirmation.archiveSessions', { count: pendingDeletion.sessionIds.length })}
                </Button>
                <Button
                  variant="destructive"
                  className="w-full justify-start bg-red-600 text-white hover:bg-red-700"
                  onClick={() => onConfirmDeleteSessions(true)}
                >
                  <Trash2 className="mr-2 h-4 w-4" />
                  {t('deleteConfirmation.deleteSessionPermanently', 'Delete permanently')}
                </Button>
                <Button variant="ghost" className="w-full" onClick={onCancelDeletion}>
                  {t('actions.cancel')}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* Portal like every other modal here: on mobile the sidebar lives in the transformed
          drawer, whose box would otherwise hijack the dialog's `fixed inset-0` positioning. */}
      {ReactDOM.createPortal(
        <VersionUpgradeModal
          isOpen={showVersionModal}
          onClose={onCloseVersionModal}
          releaseInfo={releaseInfo}
          currentVersion={currentVersion}
          latestVersion={latestVersion}
          updateAvailable={updateAvailable}
          selfUpdate={selfUpdate}
        />,
        document.body,
      )}
    </>
  );
}

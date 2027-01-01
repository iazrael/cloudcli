import { ChevronDown, Folder, FolderOpen, Plus } from 'lucide-react';
import type { TFunction } from 'i18next';

import { ActionMenu } from '@/shared/ui';
import type { Project, RecentConversationListItem } from '@/shared/types';

// Keep the quick-switch menu bounded; remaining projects stay reachable via "All projects".
const MAX_OTHER_PROJECTS = 10;

type SidebarNewConversationProps = {
  /** Every project in the same order the Projects tab lists them: starred first, then the chosen sort. */
  projects: Project[];
  /** Currently open project, if any (may be absent from `projects` when viewing an archived session). */
  selectedProject: Project | null;
  /** Loaded recent conversations, newest first, used to rank projects by recent activity. */
  recentConversations: RecentConversationListItem[];
  /** Whether the recent conversations request has settled at least once (data or error). */
  hasLoadedRecentConversations: boolean;
  onNewSession: (project: Project) => void;
  /** Opens the Projects tab for projects beyond the menu cap. */
  onShowAllProjects: () => void;
  t: TFunction;
};

/**
 * Orders candidate projects by likelihood for a new chat: open project first,
 * then projects from recent conversations newest first, then the remaining list.
 */
function orderProjectsForNewSession(
  projects: Project[],
  selectedProject: Project | null,
  recentConversations: RecentConversationListItem[],
): Project[] {
  const byId = new Map(projects.map((project) => [project.projectId, project]));
  if (selectedProject && !byId.has(selectedProject.projectId)) {
    byId.set(selectedProject.projectId, selectedProject);
  }
  const ordered = new Map<string, Project>();
  const candidateIds = [
    selectedProject?.projectId,
    ...recentConversations.map((conversation) => conversation.projectId),
    ...projects.map((project) => project.projectId),
  ];
  for (const projectId of candidateIds) {
    const project = projectId ? byId.get(projectId) : undefined;
    if (project && !ordered.has(project.projectId)) {
      ordered.set(project.projectId, project);
    }
  }
  return [...ordered.values()];
}

/**
 * Used by SidebarContent at the top of the Conversations tab so users can start
 * a session without switching to Projects first.
 */
export default function SidebarNewConversation({
  projects,
  selectedProject,
  recentConversations,
  hasLoadedRecentConversations,
  onNewSession,
  onShowAllProjects,
  t,
}: SidebarNewConversationProps) {
  const [target, ...others] = orderProjectsForNewSession(projects, selectedProject, recentConversations);
  if (!target) {
    return null;
  }
  // Wait for recent conversations when no project is open so the default target
  // does not jump right after the list resolves.
  if (!selectedProject && !hasLoadedRecentConversations) {
    return null;
  }

  const chooseProjectLabel = t('recent.newSessionChooseProject', 'New Session in another project');

  return (
    <div className="flex items-center gap-1 px-1 pt-1 pb-2" data-testid="conversations-new-session">
      <button
        type="button"
        onClick={() => onNewSession(target)}
        title={t('recent.newSessionIn', { project: target.displayName, defaultValue: 'New Session in {{project}}' })}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border/70 bg-background px-3 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-accent/60 focus:outline-none focus-visible:ring-1 focus-visible:ring-primary"
      >
        <Plus className="h-4 w-4 flex-shrink-0 text-muted-foreground" />
        <span className="flex-shrink-0">{t('recent.newSession', 'New Session')}</span>
        <span className="min-w-0 truncate font-normal text-muted-foreground">{target.displayName}</span>
      </button>
      {others.length > 0 && (
        <ActionMenu
          label={chooseProjectLabel}
          ariaLabel={chooseProjectLabel}
          icon={ChevronDown}
          iconOnly
          portal
          variant="ghost"
          size="sm"
          className="flex-none"
          triggerClassName="h-9 rounded-lg px-2 text-muted-foreground hover:text-foreground"
          items={[
            ...others.slice(0, MAX_OTHER_PROJECTS).map((project) => ({
              key: project.projectId,
              label: project.displayName,
              icon: Folder,
              onSelect: () => onNewSession(project),
            })),
            ...(others.length > MAX_OTHER_PROJECTS
              ? [{
                key: 'all-projects',
                label: t('recent.newSessionAllProjects', 'All projects'),
                icon: FolderOpen,
                showDividerBefore: true,
                onSelect: onShowAllProjects,
              }]
              : []),
          ]}
        />
      )}
    </div>
  );
}

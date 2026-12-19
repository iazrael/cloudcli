// worktreesRoutes: used by the server entrypoint to mount the complete Worktrees HTTP API at `/api/worktrees`.
// worktreeServices: used by the execution module to create, list, merge, and remove linked Git worktrees.
export { worktreeServices, worktreesRoutes } from './worktrees.module.js';

// getProjectWorktreeRoots: used by File Tree to resolve dynamic worktree read-only roots for a project.
// runGitCommand: used by the execution module to inspect branch anchors, HEAD SHAs, and diff summaries.
export { getProjectWorktreeRoots, runGitCommand, listWorktreePorcelainEntries } from './services/worktree-git.service.js';

// resolveWorktreeHome: used by the session worktree placement policy to reunify engine sessions
// that an engine rebound into one of the repository's worktrees.
export { resolveWorktreeHome } from './services/worktree-home-resolver.service.js';
